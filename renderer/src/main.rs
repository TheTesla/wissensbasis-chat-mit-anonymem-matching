//! Liest eine Szene als JSON von der Standardeingabe und rendert sie mit xyzcadrs.
//!
//! `wissensnetz-renderer preview DIR`  schreibt DIR/0.png und DIR/1.png
//! `wissensnetz-renderer video DATEI`  schreibt ein Video (mp4 oder webm)
//! `wissensnetz-renderer stl DATEI ZEIT`  schreibt den Körper zur Zeit ZEIT (Sekunden) für den
//! 3D-Druck und seine Kennwerte als JSON auf die Standardausgabe
//!
//! Exit-Code 2: Die Szene ist fehlerhaft, die Meldung ist für den Nutzer bestimmt.

mod expr;

use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering::Relaxed};
use std::time::{Duration, Instant};

use expr::{parse, valid_name, Expr, Slots, MAX_LETS};
use serde::Deserialize;
use xyzcadrs::video::{default_lights, render_video_with};
use xyzcadrs::validate::{read_stl, stats};
use xyzcadrs::{render_frame, Camera, Error, Frame, VideoOptions};

/// Feineres Raster für den Druck; es entsteht nur ein Körper, deshalb darf er mehr Aufwand kosten.
const CELLS_STL: [f64; 4] = [200.0, 193.7, 171.3, 121.9];
const EVALS_STL: u32 = 30_000_000;
const FPS: f64 = 25.0;
/// Rasterwürfel je Kante des Bauraums.
const CELLS: f64 = 120.0;
/// Auswertungen der Formel je Bild und für alle gleichzeitig berechneten Bilder zusammen. Der
/// Speicherbedarf wächst mit ihnen; zerklüftete Formeln belegten ohne Grenze viele Gigabyte.
const EVALS: u32 = 12_000_000;
const EVALS_BATCH: u32 = 30_000_000;
/// Auswertungen für die Suche nach dem Körper je Bild.
const SEARCH: usize = 3_000_000;
const TIME_LIMIT: Duration = Duration::from_secs(100);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scene {
    #[serde(default)]
    lets: Vec<Let>,
    material: String,
    extent: f64,
    duration: f64,
    camera: CameraExpr,
    #[serde(default)]
    colors: Vec<Color>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Let {
    name: String,
    expr: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CameraExpr {
    distance: String,
    azimuth: String,
    elevation: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Color {
    material: u8,
    rgb: String,
}

/// Formeln, die der Reihe nach ausgewertet werden.
struct Program {
    lets: Vec<Expr>,
    out: Vec<Expr>,
}
impl Program {
    fn slots(&self, p: [f64; 3], t: f64) -> Slots {
        let mut s = [0.0; 4 + MAX_LETS];
        s[..4].copy_from_slice(&[p[0], p[1], p[2], t]);
        for (i, e) in self.lets.iter().enumerate() {
            s[4 + i] = e.eval(&s);
        }
        s
    }
}

fn build(scene: &Scene, out: &[(&str, &str)]) -> Result<Program, String> {
    if scene.lets.len() > MAX_LETS {
        return Err(format!("höchstens {MAX_LETS} Zwischenwerte"));
    }
    let (mut names, mut lets) = (Vec::new(), Vec::new());
    for l in &scene.lets {
        if !valid_name(&l.name) || names.contains(&l.name) {
            return Err(format!("Name „{}“ ist ungültig oder schon vergeben", l.name));
        }
        lets.push(parse(&l.expr, &names).map_err(|e| format!("{}: {e}", l.name))?);
        names.push(l.name.clone());
    }
    let out = out.iter().map(|(name, e)| parse(e, &names).map_err(|m| format!("{name}: {m}"))).collect::<Result<_, _>>()?;
    Ok(Program { lets, out })
}

fn rgb(hex: &str) -> Option<[f64; 3]> {
    let hex = hex.strip_prefix('#').filter(|h| h.len() == 6 && h.is_ascii())?;
    let v = u32::from_str_radix(hex, 16).ok()?;
    Some([16, 8, 0].map(|s| f64::from(v >> s & 255) / 255.0))
}

fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    const USAGE: &str = "Aufruf: preview DIR | video DATEI | stl DATEI ZEIT";
    let [mode, target, rest @ ..] = args.as_slice() else { return Err(USAGE.into()) };
    let mut input = String::new();
    std::io::stdin().take(100_000).read_to_string(&mut input).map_err(|e| e.to_string())?;
    let scene: Scene = serde_json::from_str(&input).map_err(|e| format!("Szene ungültig: {e}"))?;
    if !(1.0..=500.0).contains(&scene.extent) {
        return Err("extent muss zwischen 1 und 500 mm liegen".into());
    }
    if !(0.2..=12.0).contains(&scene.duration) {
        return Err("duration muss zwischen 0,2 und 12 Sekunden liegen".into());
    }
    let body = build(&scene, &[("material", &scene.material)])?;
    let c = &scene.camera;
    let view = build(&scene, &[("camera.distance", &c.distance), ("camera.azimuth", &c.azimuth), ("camera.elevation", &c.elevation)])?;

    let mut o = VideoOptions {
        frames: (scene.duration * FPS).round() as usize,
        fps: FPS,
        res: 2.0 * scene.extent / CELLS,
        min_val: -scene.extent,
        max_val: scene.extent,
        eval_limit: SEARCH,
        ..VideoOptions::default()
    };
    for c in &scene.colors {
        let rgb = rgb(&c.rgb).ok_or_else(|| format!("Farbe „{}“ ist nicht im Format #rrggbb", c.rgb))?;
        o.style.colors.push((c.material, rgb));
    }

    let used: Vec<AtomicU32> = (0..o.frames).map(|_| AtomicU32::new(0)).collect();
    let batches: Vec<AtomicU32> = (0..o.frames).map(|_| AtomicU32::new(0)).collect();
    let parallel = AtomicUsize::new(1);
    let (rough, solid) = (AtomicBool::new(false), AtomicBool::new(false));
    // Außerhalb des Bauraums ist Luft. So bleibt jede Oberfläche endlich und geschlossen.
    let limit = scene.extent * 0.98713;
    let field = |p: [f64; 3], f: Frame| {
        if rough.load(Relaxed) || p.iter().any(|v| v.abs() > limit) {
            return 0;
        }
        let n = used[f.index].fetch_add(1, Relaxed);
        // Die Gesamtsumme nur ab und zu fortschreiben, sonst bremsen sich die Threads gegenseitig.
        let sum = if n % 1024 == 0 { batches[f.index / parallel.load(Relaxed)].fetch_add(1024, Relaxed) } else { 0 };
        if n > EVALS || sum > EVALS_BATCH {
            rough.store(true, Relaxed);
            return 0;
        }
        let m = body.out[0].eval(&body.slots(p, f.time)).round() as u8;
        if m != 0 && !solid.load(Relaxed) {
            solid.store(true, Relaxed);
        }
        m
    };
    let camera = |f: Frame| {
        let s = view.slots([0.0; 3], f.time);
        let v: Vec<f64> = view.out.iter().map(|e| e.eval(&s)).collect();
        // Genau senkrecht wäre „oben“ im Bild nicht bestimmt.
        Camera::orbit([0.0; 3], v[0].max(scene.extent * 0.1), v[1], v[2].clamp(-89.0, 89.0))
    };
    for i in 0..o.frames {
        let c = camera(o.frame(i));
        if !c.position.iter().all(|v| v.is_finite() && v.abs() < 1e6) {
            return Err("Die Kamera-Formeln liefern keinen gültigen Wert.".into());
        }
    }
    let lights = |f: Frame| default_lights(&camera(f));

    let explain = |e: Error| match e {
        Error::NoSolidFound { .. } => "Kein Körper gefunden. Liefert material im Bauraum irgendwo einen Wert über 0?".to_string(),
        Error::Cancelled if rough.load(Relaxed) => "Die Formel ist zu zerklüftet. Bitte gröbere Strukturen verwenden.".to_string(),
        Error::Cancelled => "Das Video ist zu aufwendig. Bitte kürzer oder einfacher gestalten.".to_string(),
        e => e.to_string(),
    };
    match mode.as_str() {
        "preview" => {
            (o.style.width, o.style.height) = (512, 288);
            for (i, part) in [0.25, 0.75].into_iter().enumerate() {
                let frame = o.frame((o.frames as f64 * part) as usize);
                let img = render_frame(&field, &camera, &lights, frame, &o).map_err(explain)?;
                img.write_png(format!("{target}/{i}.png")).map_err(|e| e.to_string())?;
            }
            if rough.load(Relaxed) {
                return Err(explain(Error::Cancelled));
            }
            if !solid.load(Relaxed) {
                return Err("Zu den Zeitpunkten der Vorschau (25 % und 75 %) ist kein Körper da.".into());
            }
        }
        "video" => {
            let start = Instant::now();
            // Ein Probebild zeigt, wie viele Bilder zugleich in den Speicher passen.
            let probe = o.frame(o.frames / 2);
            render_frame(&field, &camera, &lights, probe, &o).map_err(explain)?;
            let cost = used[probe.index].swap(0, Relaxed).max(1);
            batches.iter().for_each(|b| b.store(0, Relaxed));
            let cpus = std::thread::available_parallelism().map_or(1, usize::from);
            o.parallel = ((EVALS_BATCH / 5 * 4 / cost) as usize).clamp(1, cpus);
            parallel.store(o.parallel, Relaxed);
            render_video_with(&field, &camera, &lights, target, &o, &mut |_| !rough.load(Relaxed) && start.elapsed() < TIME_LIMIT).map_err(explain)?;
        }
        "stl" => {
            let t: f64 = rest.first().and_then(|a| a.parse().ok()).filter(|t| (0.0..=scene.duration).contains(t)).ok_or("Der Zeitpunkt liegt außerhalb des Videos.")?;
            // Ein Abbruch mitten im Rendern hält den Speicher klein; die Auswertung selbst kann keinen Fehler melden.
            struct TooRough;
            std::panic::set_hook(Box::new(|_| {}));
            // Berührt eine Kante genau das Raster, bleibt manchmal ein winziges Loch. Dann hilft ein leicht anderes Raster.
            let mut best: Option<(xyzcadrs::MeshStats, Vec<u8>)> = None;
            let mut too_rough = false;
            for cells in CELLS_STL {
                let used = AtomicU32::new(0);
                // Materialien verschmelzen: Trennwände im Inneren würden den Druck stören.
                let solid = |p: [f64; 3]| {
                    if used.fetch_add(1, Relaxed) > EVALS_STL {
                        std::panic::panic_any(TooRough);
                    }
                    u8::from(p.iter().all(|v| v.abs() <= limit) && body.out[0].eval(&body.slots(p, t)).round() as u8 != 0)
                };
                let made = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| xyzcadrs::render(&solid, 2.0 * scene.extent / cells, -scene.extent, scene.extent, SEARCH)));
                let mut mesh = match made {
                    Ok(Ok(mesh)) => mesh,
                    Ok(Err(Error::NoSolidFound { .. })) => return Err("Zu diesem Zeitpunkt ist kein Körper da.".into()),
                    Ok(Err(e)) => return Err(e.to_string()),
                    Err(e) if e.is::<TooRough>() => { too_rough = true; continue }
                    Err(_) => return Err("Aus dieser Formel ließ sich kein Körper bilden.".into()),
                };
                mesh.merge_planes(xyzcadrs::DEFAULT_MERGE_TOL).map_err(explain)?;
                xyzcadrs::export::write_stl(target, &mesh.vertices, &mesh.polygons).map_err(|e| e.to_string())?;
                let s = stats(&read_stl(target).map_err(explain)?, 5);
                // Bei sehr feinen Modellen lohnen weitere Versuche nicht, sie dauern zu lange.
                let done = s.triangles > 0 && (s.watertight || s.triangles > 400_000);
                if s.triangles > 0 && (best.is_none() || s.watertight) {
                    best = Some((s, std::fs::read(target).map_err(|e| e.to_string())?));
                }
                if done { break }
            }
            let Some((s, file)) = best else {
                return Err(if too_rough { "Die Formel ist zu zerklüftet. Bitte gröbere Strukturen verwenden." } else { "Aus dieser Formel ließ sich kein Körper bilden." }.into());
            };
            std::fs::write(target, file).map_err(|e| e.to_string())?;
            let size = [0, 1, 2].map(|i| s.bbox[1][i] - s.bbox[0][i]);
            println!("{}", serde_json::json!({ "watertight": s.watertight, "volume": s.volume, "size": size, "triangles": s.triangles }));
        }
        _ => return Err(USAGE.into()),
    }
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(2);
    }
}
