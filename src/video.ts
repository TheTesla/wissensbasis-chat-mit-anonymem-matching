import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { constants, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** 3D-Videos mit xyzcadrs. Szenen bestehen nur aus Formeln (renderer/src/expr.rs), nie aus Programmcode. */

const Formula = z.string().min(1).max(4000);
export const Scene = z.object({
  lets: z.array(z.object({ name: z.string().max(30), expr: Formula })).max(40).default([])
    .describe("Benannte Zwischenwerte in Berechnungsreihenfolge; dürfen x, y, z, t und frühere Namen verwenden"),
  material: Formula.describe("Materialnummer am Punkt x, y, z (mm) zur Zeit t (Sekunden): 0 = Luft, 1 bis 255 = Material"),
  extent: z.number().min(1).max(500).describe("Halbe Kantenlänge des Bauraums in mm. Knapp um das Modell wählen: Das Raster hat 120 Würfel je Kante"),
  duration: z.number().min(0.2).max(12).describe("Länge in Sekunden"),
  camera: z.object({ distance: Formula, azimuth: Formula, elevation: Formula })
    .describe("Formeln in t: Abstand zum Ursprung in mm (etwa 3-mal extent), Winkel in Grad (azimuth 0 blickt von +x, elevation 90 von oben)"),
  colors: z.array(z.object({ material: z.int().min(1).max(255), rgb: z.string().regex(/^#[0-9a-fA-F]{6}$/) })).max(50).default([]),
});
export type Scene = z.infer<typeof Scene>;
export const FORMATS = { mp4: "video/mp4", webm: "video/webm" };

/** Fehler in der Szene selbst; der Text hilft beim Korrigieren. */
export class SceneError extends Error {}

const program = () => process.env.VIDEO_RENDERER || fileURLToPath(new URL("../renderer/target/release/wissensnetz-renderer", import.meta.url));
let ffmpeg: boolean | undefined;
export const videoAvailable = () => existsSync(program()) && (ffmpeg ??= spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0);

// Ein Video lastet alle Kerne aus, deshalb läuft immer nur eines; die übrigen warten.
let last: Promise<unknown> = Promise.resolve(), waiting = 0;
function queue<T>(job: () => Promise<T>): Promise<T> {
  if (waiting >= 5) throw new Error("Gerade werden viele Videos gerendert. Bitte in ein paar Minuten erneut versuchen.");
  waiting++;
  const run = last.then(job).finally(() => { waiting--; });
  last = run.catch(() => {});
  return run;
}

function render(args: string[], scene: Scene, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    // Eigene Prozessgruppe, damit beim Abbruch auch ffmpeg endet. Zugangsdaten aus der Umgebung bekommt der Prozess nicht.
    const p = spawn(program(), args, { detached: true, env: { PATH: process.env.PATH }, stdio: ["pipe", "pipe", "pipe"] });
    let err = "", out = "";
    const kill = () => { try { process.kill(-p.pid!, "SIGKILL"); } catch { /* schon beendet */ } };
    const timer = setTimeout(kill, 150_000);
    const end = () => { clearTimeout(timer); signal.removeEventListener("abort", kill); };
    signal.addEventListener("abort", kill);
    try { setPriority(p.pid!, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* dann eben mit normaler Priorität */ }
    p.stderr.on("data", (d) => { if (err.length < 2000) err += d; });
    p.stdout.on("data", (d) => { out = (out + d).slice(-2000); });
    p.stdin.on("error", () => {});
    p.on("error", (e) => { end(); reject(e); });
    p.on("close", (code) => {
      end();
      if (code === 0) resolve(out);
      else reject(code === 2 ? new SceneError(err.trim().slice(0, 500)) : new Error("Das Rendern wurde abgebrochen."));
    });
    p.stdin.end(JSON.stringify(scene));
  });
}
const inTemp = async <T>(job: (dir: string) => Promise<T>) => {
  const dir = await mkdtemp(join(tmpdir(), "wissensnetz-video-"));
  try { return await job(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

/** Zwei kleine Bilder (bei 25 % und 75 % der Zeit) als PNG in Base64. */
export const previewScene = (scene: Scene, signal: AbortSignal) => queue(() => inTemp(async (dir) => {
  await render(["preview", dir], scene, signal);
  return Promise.all(["0.png", "1.png"].map((f) => readFile(join(dir, f), "base64")));
}));
/** Das fertige Video. Auf dem Server bleibt nichts davon liegen. */
export const renderVideo = (scene: Scene, format: keyof typeof FORMATS, signal: AbortSignal) => queue(() => inTemp(async (dir) => {
  const file = join(dir, `video.${format}`);
  await render(["video", file], scene, signal);
  return readFile(file);
}));
const PrintInfo = z.object({ watertight: z.boolean(), volume: z.number(), size: z.array(z.number()).length(3), triangles: z.int() });
/** Der Körper zu einem Zeitpunkt als STL-Datei für den 3D-Druck, mit Maßen in mm und Volumen in mm³. */
export const renderStl = (scene: Scene, at: number, signal: AbortSignal) => queue(() => inTemp(async (dir) => {
  const file = join(dir, "modell.stl");
  const info = PrintInfo.parse(JSON.parse((await render(["stl", file, String(at)], scene, signal)).trim().split("\n").at(-1)!));
  return { info, file: await readFile(file) };
}));
