import express, { type Request, type Response, type NextFunction } from "express";
import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ENTRY_COLS, EVENTS, VISIBLE, getEntry, openDb, searchEntries, upcomingEvents, type Entry, type Seek } from "./db.ts";
import { APPS, AppError, COMMUNITIES, findApp } from "./apps.ts";
import { rateDialog, rateSuggestion, report as evaluation, setLevel } from "./evaluation.ts";
import { TAKER_GROUPS, addListing, purgeListings, recommendTakers } from "./reuse.ts";
import { FORMATS, Scene, SceneError, previewScene, renderStl, renderVideo, videoAvailable } from "./video.ts";
import { PUBLIC_KEY, SEALED, openReported } from "./e2e.ts";
import { COUNTRIES, borderTitle, judgeTension, linkBorders, tensions } from "./peace.ts";
import { anonymize, assessTensions, chat, claudeError, translate } from "./claude.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const kdf = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;
const today = () => new Date().toISOString().slice(0, 10);
const DAY = 86_400_000;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const text = (max: number) => z.string().trim().min(1).max(max);
const Credentials = z.object({ name: z.string().trim().regex(/^[\p{L}\p{N}_.-]{3,30}$/u), password: z.string().min(10).max(200) });
const EntryIn = z.object({
  title: text(200), body: text(50_000),
  scope: z.enum(["user", "org", "public"]), org_id: z.string().nullish(),
});
const Alias = text(40);
const Region = z.string().regex(/^\d{2}$/);
const Surplus = z.object({ region: Region, day: z.iso.date(), portions: z.int().min(1).max(10_000), cooling: z.boolean() });
const Country = z.enum(COUNTRIES);
const AppId = z.enum(COMMUNITIES.map((a) => a.id));

export function createApp(dbPath: string) {
  const db = openDb(dbPath);
  const app = express();
  const moderators = (process.env.MODERATORS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const Reason = z.object({ reason: text(500) });
  const report = (kind: "entry" | "seek" | "match" | "model", ref: string, reason: string, title: string, excerpt: string) =>
    db.prepare("INSERT INTO reports VALUES (?, ?, ?, ?, ?, ?, ?)").run(randomUUID(), kind, ref, reason, title, excerpt.slice(0, 20_000), today());
  const researchLimit = Number(process.env.RESEARCH_DAILY_LIMIT || 20);
  const dailyLimit = Number(process.env.DAILY_LIMIT || 100);
  // Bewusst nur im Speicher: Weder Tickets noch Zähler sollen später Konten und Schlüssel verknüpfen lassen.
  const ticketSecret = randomBytes(32);
  const counters = new Map<string, { n: number; reset: number }>();

  function limit(key: string, max: number, windowMs: number) {
    const now = Date.now();
    if (counters.size > 10_000) for (const [k, c] of counters) if (c.reset < now) counters.delete(k);
    let c = counters.get(key);
    if (!c || c.reset < now) counters.set(key, (c = { n: 0, reset: now + windowMs }));
    if (++c.n > max) throw new HttpError(429, "Zu viele Versuche. Bitte später erneut versuchen.");
  }

  // Einmal-Tickets: Ein angemeldeter Nutzer holt eines und löst es OHNE Anmeldung ein.
  // Es belegt "darf anonym schreiben", enthält aber keine Nutzerkennung.
  function issueTicket(purpose: string) {
    const payload = `${purpose}.${Date.now() + DAY}.${randomBytes(12).toString("hex")}`;
    return `${payload}.${createHmac("sha256", ticketSecret).update(payload).digest("hex")}`;
  }
  function redeemTicket(ticket: unknown, purpose: string) {
    const [p, exp, nonce, mac] = String(ticket).split(".");
    const want = createHmac("sha256", ticketSecret).update(`${p}.${exp}.${nonce}`).digest();
    const got = Buffer.from(mac ?? "", "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want) || p !== purpose || Number(exp) < Date.now())
      throw new HttpError(403, "Ticket ungültig oder abgelaufen.");
    db.prepare("DELETE FROM used_tickets WHERE expires < ?").run(Date.now());
    if (!db.prepare("INSERT OR IGNORE INTO used_tickets VALUES (?, ?)").run(nonce, Number(exp)).changes)
      throw new HttpError(403, "Ticket wurde bereits verwendet.");
  }

  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    // Keine externen Bilder/Verbindungen: sonst könnten fremde Wiki-Inhalte Daten abfließen lassen.
    res.set({
      "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    });
    next();
  });
  app.use(express.static(root + "public"));
  app.get("/apps/:id/callback", (_q, r) => r.sendFile(root + "public/index.html"));
  app.get("/vendor/marked.js", (_q, r) => r.sendFile(root + "node_modules/marked/lib/marked.esm.js"));
  app.get("/vendor/purify.js", (_q, r) => r.sendFile(root + "node_modules/dompurify/dist/purify.es.mjs"));
  app.use("/api", express.json({ limit: "2mb" }), (_q, r, next) => { r.set("Cache-Control", "no-store"); next(); });

  // ---------- Konto ----------
  const newSession = (userId: string) => {
    const token = randomBytes(32).toString("hex");
    db.prepare("DELETE FROM sessions WHERE expires < ?").run(Date.now());
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(sha(token), userId, Date.now() + 30 * DAY);
    return token;
  };
  app.post("/api/register", async (req, res) => {
    limit(`reg:${req.ip}`, Number(process.env.REGISTER_LIMIT || 20), DAY);
    const { name, password } = Credentials.parse(req.body);
    const salt = randomBytes(16).toString("hex");
    const pw = `${salt}:${(await kdf(password, salt, 64)).toString("hex")}`;
    const id = randomUUID();
    if (!db.prepare("INSERT OR IGNORE INTO users VALUES (?, ?, ?)").run(id, name, pw).changes)
      throw new HttpError(409, "Dieser Name ist vergeben.");
    res.status(201).json({ token: newSession(id) });
  });
  app.post("/api/login", async (req, res) => {
    const { name, password } = z.object({ name: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    limit(`login:${req.ip}:${name.toLowerCase()}`, 10, 15 * 60_000);
    const u = db.prepare("SELECT id, pw FROM users WHERE name = ?").get(name.trim()) as { id: string; pw: string } | undefined;
    const [salt, hash] = (u?.pw ?? `x:${"0".repeat(128)}`).split(":");
    const ok = timingSafeEqual(await kdf(password, salt, 64), Buffer.from(hash, "hex"));
    if (!u || !ok) throw new HttpError(401, "Name oder Passwort stimmt nicht.");
    res.json({ token: newSession(u.id) });
  });

  // ---------- Anonymer Bereich: nur Schlüssel, nie ein Konto ----------
  const anon = express.Router();
  app.use("/api/anon", anon);
  anon.use((req, res, next) => {
    if (req.get("authorization")) throw new HttpError(400, "Anonyme Aufrufe dürfen keine Anmeldung enthalten.");
    const key = req.get("x-anon-key") ?? "";
    if (!/^[0-9a-f]{64}$/.test(key)) throw new HttpError(401, "Anonymer Schlüssel fehlt.");
    res.locals.key = sha(key);
    next();
  });
  anon.post("/entries", (req, res) => {
    const b = z.object({ title: text(200), body: text(50_000) }).parse(req.body);
    redeemTicket(req.body.ticket, "publish");
    const id = randomUUID();
    db.prepare("INSERT INTO entries (id, scope, key_hash, title, body, updated) VALUES (?, 'public', ?, ?, ?, ?)")
      .run(id, res.locals.key, b.title, b.body, today());
    res.status(201).json({ id });
  });
  anon.delete("/entries/:id", (req, res) => {
    if (!db.prepare("DELETE FROM entries WHERE id = ? AND key_hash = ?").run(req.params.id, res.locals.key).changes)
      throw new HttpError(404, "Nicht gefunden.");
    res.status(204).end();
  });
  const needsRenderer = () => { if (!videoAvailable()) throw new HttpError(409, "Der Betreiber hat das Rendern nicht eingerichtet."); };
  const renderError = (e: unknown) => new HttpError(e instanceof SceneError ? 400 : 503, (e as Error).message);
  anon.post("/models", async (req, res) => {
    const b = z.object({ title: text(80), description: z.string().trim().max(1000), scene: Scene, free: z.literal(true) }).parse(req.body);
    needsRenderer();
    redeemTicket(req.body.ticket, "publish");
    let image: string;
    try { [image] = await previewScene(b.scene, AbortSignal.timeout(300_000)); } catch (e) { throw renderError(e); }
    const id = randomUUID();
    db.prepare("INSERT INTO models (id, key_hash, title, description, scene, image, day) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, res.locals.key, b.title, b.description, JSON.stringify(b.scene), image, today());
    res.status(201).json({ id });
  });
  anon.delete("/models/:id", (req, res) => {
    if (!db.prepare("DELETE FROM models WHERE id = ? AND key_hash = ?").run(req.params.id, res.locals.key).changes) throw new HttpError(404, "Nicht gefunden.");
    res.status(204).end();
  });
  anon.post("/seeks", (req, res) => {
    const b = z.object({ topic: text(120), description: text(1000), alias: Alias }).parse(req.body);
    redeemTicket(req.body.ticket, "publish");
    const id = randomUUID();
    db.prepare("INSERT INTO seeks (id, key_hash, alias, title, body) VALUES (?, ?, ?, ?, ?)")
      .run(id, res.locals.key, b.alias, b.topic, b.description);
    res.status(201).json({ id });
  });
  anon.post("/dialogs", (req, res) => {
    const b = z.object({ app: AppId, topics: z.array(z.string()).min(1).max(20), alias: Alias, home: Country.optional(), wish: Country.or(z.literal("")).default("") }).parse(req.body);
    const community = COMMUNITIES.find((a) => a.id === b.app)!;
    if (!b.topics.every((t) => community.topics.includes(t))) throw new HttpError(400, "Bitte nur Themen aus der Auswahl verwenden.");
    const home = community.borders ? b.home : "", wish = community.borders ? b.wish : "";
    if (home === undefined || (home && home === wish)) throw new HttpError(400, "Bitte dein Land und ein anderes Land wählen.");
    redeemTicket(req.body.ticket, "publish");
    const id = randomUUID(), topics = community.topics.filter((t) => b.topics.includes(t)).join(", ");
    db.prepare("INSERT INTO seeks (id, key_hash, alias, title, body) VALUES (?, ?, ?, ?, ?)")
      .run(id, res.locals.key, b.alias, home ? borderTitle(home, wish, topics) : `${community.name}: ${topics}`, community.seek.body);
    db.prepare("INSERT INTO dialog_seeks (seek_id, app, home, wish) VALUES (?, ?, ?, ?)").run(id, b.app, home, wish);
    if (home) linkBorders(db, { app: b.app, keyHash: res.locals.key, alias: b.alias, home, wish });
    res.status(201).json({ id });
  });
  anon.post("/listings", (req, res) => {
    const b = z.object({ kind: z.enum(["offer", "want"]), title: text(100), keywords: z.string().max(200), region: Region, until: z.iso.date(), alias: Alias, urgent: z.boolean().default(false) }).parse(req.body);
    if (b.until < today()) throw new HttpError(400, "Das Datum liegt in der Vergangenheit.");
    redeemTicket(req.body.ticket, "publish");
    // Höchstens 90 Tage, damit nichts Vergessenes liegen bleibt.
    const max = new Date(Date.now() + 90 * DAY).toISOString().slice(0, 10);
    res.status(201).json({ id: addListing(db, res.locals.key, { ...b, until: b.until < max ? b.until : max }) });
  });
  anon.delete("/seeks/:id", (req, res) => {
    if (!db.prepare("DELETE FROM seeks WHERE id = ? AND key_hash = ?").run(req.params.id, res.locals.key).changes)
      throw new HttpError(404, "Nicht gefunden.");
    res.status(204).end();
  });

  type Match = {
    id: string; guest_hash: string; guest_alias: string; seeker_ok: number | null; guest_ok: number | null;
    seeker_pub: string | null; guest_pub: string | null; key_hash: string; alias: string; topic: string; dialog: 0 | 1; listing: "offer" | "want" | null; counterpart: string | null;
  };
  const MATCH = `SELECT m.*, s.key_hash, s.alias, s.title AS topic,
    EXISTS (SELECT 1 FROM dialog_seeks d WHERE d.seek_id = s.id) AS dialog,
    (SELECT l.kind FROM listings l WHERE l.seek_id = s.id) AS listing,
    (SELECT g.title FROM seeks g WHERE g.key_hash = m.guest_hash) AS counterpart FROM matches m JOIN seeks s ON s.id = m.seek_id`;
  const view = (m: Match, key: string) => {
    const seeker = m.key_hash === key;
    const matched = m.seeker_ok === 1 && m.guest_ok === 1;
    return {
      id: m.id, topic: seeker && m.counterpart ? m.counterpart : m.topic,
      // Aus Sicht des Betrachters: Bietet die andere Seite etwas an oder sucht sie es?
      listing: m.listing && ((m.listing === "offer") !== seeker ? "offer" : "want"),
      dialog: Boolean(m.dialog), role: seeker ? "seeker" : "guest", matched,
      mine: seeker ? m.seeker_ok : m.guest_ok,
      // Die Entscheidung der Gegenseite (auch ein Nein) wird nie preisgegeben, der Alias erst beim Match.
      other: matched ? (seeker ? m.guest_alias : m.alias) : null,
      pub: seeker ? m.seeker_pub : m.guest_pub, peer: matched ? (seeker ? m.guest_pub : m.seeker_pub) : null,
    };
  };
  const ownMatch = (id: string, key: string) => {
    const m = db.prepare(`${MATCH} WHERE m.id = ? AND (s.key_hash = ? OR m.guest_hash = ?)`).get(id, key, key) as Match | undefined;
    if (!m) throw new HttpError(404, "Nicht gefunden.");
    return m;
  };
  // Thema wurde angesprochen: Treffer anlegen. Die suchende Person sieht ihn sofort, aber ohne Angaben zur anderen.
  anon.post("/matches", (req, res) => {
    const { seek_id, alias } = z.object({ seek_id: z.uuid(), alias: Alias }).parse(req.body);
    const seek = db.prepare("SELECT key_hash FROM seeks WHERE id = ?").get(seek_id) as Pick<Seek, "key_hash"> | undefined;
    if (!seek) throw new HttpError(404, "Das Gesuch gibt es nicht mehr.");
    redeemTicket(req.body.ticket, `contact:${seek_id}`);
    const id = randomUUID();
    db.prepare("INSERT INTO matches (id, seek_id, guest_hash, guest_alias) VALUES (?, ?, ?, ?)").run(id, seek_id, res.locals.key, alias);
    res.status(201).json({ id });
  });
  anon.get("/matches", (_req, res) => {
    purgeListings(db);
    const k = res.locals.key;
    const rows = db.prepare(`${MATCH} WHERE s.key_hash = ? OR m.guest_hash = ?`).all(k, k) as Match[];
    res.json(rows.map((m) => view(m, k)));
  });
  anon.post("/matches/:id/decision", (req, res) => {
    const b = z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), pub: z.string().regex(PUBLIC_KEY) }), z.object({ ok: z.literal(false) })]).parse(req.body);
    const m = ownMatch(req.params.id, res.locals.key);
    const side = m.key_hash === res.locals.key ? "seeker" : "guest", matched = m.seeker_ok === 1 && m.guest_ok === 1;
    db.prepare(`UPDATE matches SET ${side}_ok = ? WHERE id = ?`).run(Number(b.ok), m.id);
    // Nach dem Match steht der Schlüssel fest, sonst würden vorhandene Nachrichten unlesbar.
    if (b.ok) db.prepare(`UPDATE matches SET ${side}_pub = ${matched ? `coalesce(${side}_pub, ?)` : "?"} WHERE id = ?`).run(b.pub, m.id);
    res.json(view(ownMatch(m.id, res.locals.key), res.locals.key));
  });
  anon.delete("/matches/:id", (req, res) => {
    db.prepare("DELETE FROM matches WHERE id = ?").run(ownMatch(req.params.id, res.locals.key).id);
    res.status(204).end();
  });
  const openMatch = (id: string, key: string) => {
    const m = ownMatch(id, key);
    if (m.seeker_ok !== 1 || m.guest_ok !== 1) throw new HttpError(403, "Noch haben nicht beide zugestimmt.");
    return m;
  };
  anon.get("/matches/:id/messages", (req, res) => {
    const m = openMatch(req.params.id, res.locals.key);
    const seeker = m.key_hash === res.locals.key;
    const rows = db.prepare("SELECT n, from_seeker, body, sent FROM messages WHERE match_id = ? AND n > ? ORDER BY n LIMIT 500")
      .all(m.id, Number(req.query.after) || 0) as { n: number; from_seeker: number; body: string; sent: number }[];
    res.json(rows.map((r) => ({ n: r.n, mine: Boolean(r.from_seeker) === seeker, body: r.body, sent: r.sent })));
  });
  anon.post("/matches/:id/translate", async (req, res) => {
    const b = z.object({ text: text(4000), lang: z.string().regex(/^[a-z]{2,3}$/) }).parse(req.body);
    openMatch(req.params.id, res.locals.key);
    limit(`translate:${res.locals.key}`, 100, DAY);
    try { res.json({ text: await translate(b.text, b.lang) }); }
    catch (e) { logClaude(e); throw new HttpError(502, claudeError(e)); }
  });
  anon.post("/matches/:id/messages", (req, res) => {
    const { body } = z.object({ body: z.string().regex(SEALED, "Nachrichten werden nur verschlüsselt angenommen. Bitte die Seite neu laden.") }).parse(req.body);
    const m = openMatch(req.params.id, res.locals.key);
    limit(`msg:${res.locals.key}`, 60, 60_000);
    db.prepare("INSERT INTO messages (match_id, from_seeker, body, sent) VALUES (?, ?, ?, ?)")
      .run(m.id, Number(m.key_hash === res.locals.key), body, Date.now());
    res.status(201).end();
  });

  anon.post("/matches/:id/rating", (req, res) => {
    const { rating } = z.object({ rating: z.enum(["good", "mixed", "bad"]) }).parse(req.body);
    const m = openMatch(req.params.id, res.locals.key);
    const dialog = db.prepare("SELECT d.app FROM matches m JOIN dialog_seeks d ON d.seek_id = m.seek_id WHERE m.id = ?").get(m.id);
    if (!dialog) throw new HttpError(400, "Bewerten lassen sich nur Dialog-Kontakte.");
    if (!db.prepare("INSERT OR IGNORE INTO match_rated VALUES (?, ?)").run(m.id, Number(m.key_hash === res.locals.key)).changes)
      throw new HttpError(409, "Du hast diesen Austausch schon bewertet.");
    rateDialog(db, dialog.app as string, rating);
    res.status(201).end();
  });
  // Meldet einen Kontakt-Chat. Lesbar wird nur, wozu die meldende Person die Nachrichtenschlüssel mitschickt; gespeichert werden sie nicht.
  anon.post("/matches/:id/report", (req, res) => {
    const { reason, keys } = Reason.extend({ keys: z.array(z.object({ n: z.int(), key: z.string().regex(/^[\w-]{43}$/) })).max(50).default([]) }).parse(req.body);
    limit(`report:${res.locals.key}`, 5, DAY);
    const m = ownMatch(req.params.id, res.locals.key);
    const reporter = m.key_hash === res.locals.key ? 1 : 0;
    const get = db.prepare("SELECT from_seeker, body FROM messages WHERE match_id = ? AND n = ?");
    const log = keys.sort((x, y) => x.n - y.n).flatMap(({ n, key }) => {
      const r = get.get(m.id, n);
      return r ? [`${r.from_seeker === reporter ? "Meldende Person" : "Gemeldete Person"}: ${openReported(r.body as string, key) ?? "[nicht lesbar]"}`] : [];
    });
    report("match", m.id, reason, m.topic, log.join("\n") || "Ohne Chatverlauf gemeldet.");
    res.status(201).end();
  });

  // ---------- Ab hier nur mit Konto ----------
  app.use("/api", (req, res, next) => {
    const token = req.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const s = db.prepare("SELECT user_id FROM sessions WHERE token_hash = ? AND expires > ?").get(sha(token), Date.now());
    if (!s) throw new HttpError(401, "Bitte anmelden.");
    res.locals.user = s.user_id;
    res.locals.session = sha(token);
    next();
  });
  const orgsOf = (user: string) =>
    db.prepare("SELECT o.id, o.name, o.invite, (SELECT entry_id FROM org_profiles p WHERE p.org_id = o.id) AS profile_id FROM orgs o JOIN members m ON m.org_id = o.id WHERE m.user_id = ? ORDER BY o.name").all(user);
  const requireMember = (user: string, org: string | null | undefined) => {
    if (!org || !db.prepare("SELECT 1 FROM members WHERE org_id = ? AND user_id = ?").get(org, user))
      throw new HttpError(403, "Du gehörst nicht zu dieser Organisation.");
  };
  const dropEmptyOrgs = () => db.exec("DELETE FROM orgs WHERE id NOT IN (SELECT org_id FROM members)");
  const spend = (user: string) => {
    const r = db.prepare("INSERT INTO usage VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1 RETURNING n").get(user, today());
    if (Number(r!.n) > dailyLimit) throw new HttpError(429, "Dein Tageskontingent ist aufgebraucht.");
  };

  const isModerator = (user: string) =>
    moderators.includes(String(db.prepare("SELECT name FROM users WHERE id = ?").get(user)?.name).toLowerCase());
  app.get("/api/me", (_req, res) => {
    const u = db.prepare("SELECT id, name FROM users WHERE id = ?").get(res.locals.user);
    res.json({ ...u, orgs: orgsOf(res.locals.user), moderator: isModerator(res.locals.user) });
  });
  app.post("/api/logout", (_req, res) => {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(res.locals.session);
    res.status(204).end();
  });
  app.delete("/api/me", (_req, res) => {
    // Organisationswissen bleibt ohne Autor erhalten; alles andere wird gelöscht.
    db.prepare("DELETE FROM entries WHERE owner_id = ? AND scope <> 'org'").run(res.locals.user);
    db.prepare("DELETE FROM users WHERE id = ?").run(res.locals.user);
    dropEmptyOrgs();
    res.status(204).end();
  });
  app.post("/api/orgs", (req, res) => {
    const { name } = z.object({ name: text(80) }).parse(req.body);
    limit(`org:${res.locals.user}`, 10, DAY);
    const id = randomUUID();
    db.prepare("INSERT INTO orgs VALUES (?, ?, ?)").run(id, name, randomBytes(12).toString("base64url"));
    db.prepare("INSERT INTO members VALUES (?, ?)").run(id, res.locals.user);
    res.status(201).json(orgsOf(res.locals.user));
  });
  app.post("/api/orgs/join", (req, res) => {
    const { invite } = z.object({ invite: text(100) }).parse(req.body);
    const o = db.prepare("SELECT id FROM orgs WHERE invite = ?").get(invite);
    if (!o) throw new HttpError(404, "Einladungscode unbekannt.");
    db.prepare("INSERT OR IGNORE INTO members VALUES (?, ?)").run(o.id, res.locals.user);
    res.json(orgsOf(res.locals.user));
  });
  app.delete("/api/orgs/:id/membership", (req, res) => {
    db.prepare("DELETE FROM members WHERE org_id = ? AND user_id = ?").run(req.params.id, res.locals.user);
    dropEmptyOrgs();
    res.json(orgsOf(res.locals.user));
  });

  app.put("/api/orgs/:id/profile", (req, res) => {
    const { body } = z.object({ body: text(20_000) }).parse(req.body);
    const org = req.params.id;
    requireMember(res.locals.user, org);
    // Kein owner_id: Das Profil gehört der Organisation und nennt nicht, wer es geschrieben hat.
    const p = db.prepare("SELECT entry_id FROM org_profiles WHERE org_id = ?").get(org);
    if (p) db.prepare("UPDATE entries SET body = ?, updated = ? WHERE id = ?").run(body, today(), p.entry_id);
    else {
      const id = randomUUID();
      db.prepare("INSERT INTO entries (id, scope, title, body, updated) SELECT ?, 'public', name, ?, ? FROM orgs WHERE id = ?").run(id, body, today(), org);
      db.prepare("INSERT INTO org_profiles VALUES (?, ?)").run(org, id);
    }
    res.json(orgsOf(res.locals.user));
  });
  app.delete("/api/orgs/:id/profile", (req, res) => {
    requireMember(res.locals.user, req.params.id);
    db.prepare("DELETE FROM org_profiles WHERE org_id = ?").run(req.params.id);
    res.json(orgsOf(res.locals.user));
  });

  // ---------- Wiki ----------
  const show = (e: Entry, user: string) => ({
    id: e.id, scope: e.scope, org_id: e.org_id, title: e.title, body: e.body, updated: e.updated,
    author: e.profile_of ? `${e.profile_of} (Selbstauskunft)` : e.checked ? "Webrecherche durch Claude" : e.key_hash ? "anonym" : e.author ?? "ehemaliges Mitglied",
    owned: e.owner_id === user, editable: e.owner_id === user || e.scope === "org",
    research: e.checked ? { checked: e.checked, fresh: Boolean(e.fresh), sources: JSON.parse(e.sources!) } : null,
  });
  const visible = (user: string, id: string) => {
    const e = getEntry(db, user, id);
    if (!e) throw new HttpError(404, "Eintrag nicht gefunden.");
    return e;
  };
  app.get("/api/entries", (req, res) => {
    const u = res.locals.user;
    const q = String(req.query.q ?? "").trim();
    const rows = q ? searchEntries(db, u, q)
      : db.prepare(`SELECT ${ENTRY_COLS} FROM entries e WHERE ${VISIBLE} ORDER BY e.updated DESC, e.title LIMIT 200`).all(u, u) as Entry[];
    res.json(rows.filter((e) => !req.query.scope || e.scope === req.query.scope)
      .map((e) => ({ ...show(e, u), body: e.body.slice(0, 200) })));
  });
  app.get("/api/entries/:id", (req, res) => { res.json(show(visible(res.locals.user, req.params.id), res.locals.user)); });
  app.post("/api/entries", (req, res) => {
    const b = EntryIn.parse(req.body);
    if (b.scope === "org") requireMember(res.locals.user, b.org_id);
    const id = randomUUID();
    db.prepare("INSERT INTO entries (id, scope, owner_id, org_id, title, body, updated) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, b.scope, res.locals.user, b.scope === "org" ? b.org_id! : null, b.title, b.body, today());
    res.status(201).json({ id });
  });
  app.put("/api/entries/:id", (req, res) => {
    const b = EntryIn.parse(req.body);
    const u = res.locals.user;
    const e = visible(u, req.params.id);
    const org = b.scope === "org" ? b.org_id ?? null : null;
    if (!show(e, u).editable) throw new HttpError(403, "Diesen Eintrag darfst du nicht ändern.");
    if (e.owner_id !== u && (b.scope !== e.scope || org !== e.org_id))
      throw new HttpError(403, "Die Sichtbarkeit ändert nur, wer den Eintrag angelegt hat.");
    if (org || b.scope === "org") requireMember(u, org);
    db.prepare("UPDATE entries SET scope = ?, org_id = ?, title = ?, body = ?, updated = ? WHERE id = ?")
      .run(b.scope, org, b.title, b.body, today(), e.id);
    res.status(204).end();
  });
  app.delete("/api/entries/:id", (req, res) => {
    const e = visible(res.locals.user, req.params.id);
    if (e.owner_id !== res.locals.user) throw new HttpError(403, "Löschen darf nur, wer den Eintrag angelegt hat.");
    db.prepare("DELETE FROM entries WHERE id = ?").run(e.id);
    res.status(204).end();
  });

  // ---------- Melden und Moderation ----------
  app.post("/api/entries/:id/report", (req, res) => {
    const { reason } = Reason.parse(req.body);
    const e = visible(res.locals.user, req.params.id);
    if (e.scope !== "public") throw new HttpError(400, "Melden lassen sich nur öffentliche Einträge.");
    limit(`report:${res.locals.user}`, 20, DAY);
    report("entry", e.id, reason, e.title, e.body);
    res.status(201).end();
  });
  app.post("/api/seeks/:id/report", (req, res) => {
    const { reason } = Reason.parse(req.body);
    const s = db.prepare("SELECT id, title, body FROM seeks WHERE id = ?").get(req.params.id) as Seek | undefined;
    if (!s) throw new HttpError(404, "Das Gesuch gibt es nicht mehr.");
    limit(`report:${res.locals.user}`, 20, DAY);
    report("seek", s.id, reason, s.title, s.body);
    res.status(201).end();
  });
  app.use("/api/moderation", (_req, res, next) => {
    if (!isModerator(res.locals.user)) throw new HttpError(403, "Nur für die Moderation.");
    next();
  });
  app.get("/api/moderation/reports", (_req, res) => { res.json(db.prepare("SELECT * FROM reports ORDER BY day, id").all()); });
  app.post("/api/moderation/reports/:id", (req, res) => {
    const { remove } = z.object({ remove: z.boolean() }).parse(req.body);
    const r = db.prepare("SELECT kind, ref_id FROM reports WHERE id = ?").get(req.params.id) as { kind: "entry" | "seek" | "match" | "model"; ref_id: string } | undefined;
    if (!r) throw new HttpError(404, "Die Meldung ist schon erledigt.");
    if (remove) {
      if (r.kind === "entry") db.prepare("INSERT OR IGNORE INTO removed_research SELECT title FROM entries WHERE id = ? AND id IN (SELECT entry_id FROM research)").run(r.ref_id);
      // Nur weiterhin öffentliche Einträge: Private gehen die Moderation nichts an.
      db.prepare({ entry: "DELETE FROM entries WHERE id = ? AND scope = 'public'", seek: "DELETE FROM seeks WHERE id = ?", match: "DELETE FROM matches WHERE id = ?", model: "DELETE FROM models WHERE id = ?" }[r.kind]).run(r.ref_id);
    }
    db.prepare("DELETE FROM reports WHERE kind = ? AND ref_id = ?").run(r.kind, r.ref_id);
    res.status(204).end();
  });

  // ---------- Gemeinschafts-Apps ----------
  app.get("/api/events", (req, res) => {
    const id = AppId.parse(req.query.app);
    const mine = db.prepare(`${EVENTS} AND v.app = ? AND v.org_id IN (SELECT org_id FROM members WHERE user_id = ?) ORDER BY v.day, v.time`).all(id, res.locals.user);
    res.json({ events: upcomingEvents(db, [id]), mine });
  });
  app.post("/api/orgs/:id/events", (req, res) => {
    const b = z.object({
      app: AppId, title: text(150), body: text(3000), day: z.iso.date(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), place: text(200),
      url: z.url({ protocol: /^https?$/ }).max(500).nullish(),
    }).parse(req.body);
    requireMember(res.locals.user, req.params.id);
    if (b.day < today()) throw new HttpError(400, "Das Datum liegt in der Vergangenheit.");
    if (!db.prepare("SELECT 1 FROM org_profiles WHERE org_id = ?").get(req.params.id))
      throw new HttpError(400, "Legt zuerst ein öffentliches Organisationsprofil an, damit klar ist, wer einlädt.");
    limit(`event:${req.params.id}`, 20, DAY);
    db.prepare("DELETE FROM events WHERE day < date('now', '-1 day')").run();
    db.prepare("INSERT INTO events (id, app, org_id, title, body, day, time, place, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), b.app, req.params.id, b.title, b.body, b.day, b.time, b.place, b.url ?? null);
    res.status(201).end();
  });
  app.delete("/api/events/:id", (req, res) => {
    const e = db.prepare("SELECT org_id FROM events WHERE id = ?").get(req.params.id);
    if (!e) throw new HttpError(404, "Die Veranstaltung gibt es nicht mehr.");
    if (!isModerator(res.locals.user)) requireMember(res.locals.user, e.org_id as string);
    db.prepare("DELETE FROM events WHERE id = ?").run(req.params.id);
    res.status(204).end();
  });
  app.get("/api/moderation/events", (_req, res) => { res.json(db.prepare(`${EVENTS} AND v.approved = 0 ORDER BY v.day`).all()); });
  app.post("/api/moderation/events/:id", (req, res) => {
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    const sql = approve ? "UPDATE events SET approved = 1 WHERE id = ?" : "DELETE FROM events WHERE id = ? AND approved = 0";
    if (!db.prepare(sql).run(req.params.id).changes) throw new HttpError(404, "Die Veranstaltung gibt es nicht mehr.");
    res.status(204).end();
  });
  app.get("/api/evaluation", (req, res) => { res.json(evaluation(db, AppId.parse(req.query.app))); });
  app.post("/api/evaluation/feedback", (req, res) => {
    const { app, helpful } = z.object({ app: AppId, helpful: z.boolean() }).parse(req.body);
    // Wenige Stimmen je Konto, damit Einzelne die Automatik nicht steuern. Zähler nur im Speicher.
    limit(`feedback:${res.locals.user}`, 3, DAY);
    rateSuggestion(db, app, helpful);
    res.status(201).end();
  });
  app.post("/api/moderation/level", (req, res) => {
    const b = z.object({ app: AppId, level: z.int().min(1).max(3), locked: z.boolean() }).parse(req.body);
    setLevel(db, b.app, b.level, b.locked);
    res.json(evaluation(db, b.app));
  });
  // Offene Dialog-Gesuche mit je einem Ticket, um anonym Interesse zu melden.
  app.get("/api/dialogs", (req, res) => {
    const rows = db.prepare("SELECT s.id, s.title, d.home, d.wish FROM seeks s JOIN dialog_seeks d ON d.seek_id = s.id WHERE d.app = ? ORDER BY random() LIMIT 200").all(AppId.parse(req.query.app));
    res.json({ dialogs: rows.map(({ home, wish, ...s }) => ({ ...s, ...(home && { home, wish }), ticket: issueTicket(`contact:${s.id}`) })) });
  });

  // ---------- Grenzenlos ----------
  const tensionDays = Number(process.env.TENSION_DAYS || 30);
  let assessing = false, retryAfter = 0;
  async function runAssessment() {
    if (assessing) return;
    assessing = true; retryAfter = Date.now() + DAY;
    try { await assessTensions(db); db.prepare("INSERT OR IGNORE INTO tension_runs VALUES (date('now'))").run(); }
    catch (e) { logClaude(e); }
    finally { assessing = false; }
  }
  app.get("/api/tensions", (_req, res) => {
    res.json({ countries: COUNTRIES, tensions: tensions(db, true) });
    // Erneuert sich von selbst, aber nur solange jemand die App nutzt; nach einem Fehler frühestens am nächsten Tag.
    if (tensionDays && Date.now() > retryAfter && !db.prepare("SELECT 1 FROM tension_runs WHERE day > date('now', ?)").get(`-${tensionDays} days`)) void runAssessment();
  });
  app.get("/api/moderation/tensions", (_req, res) => { res.json({ running: assessing, drafts: tensions(db, false) }); });
  app.post("/api/moderation/tensions/assess", (_req, res) => { void runAssessment(); res.status(202).json({ running: true }); });
  app.post("/api/moderation/tensions/:a/:b", (req, res) => {
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    if (!judgeTension(db, req.params.a, req.params.b, approve)) throw new HttpError(404, "Der Entwurf ist nicht mehr vorhanden.");
    res.status(204).end();
  });

  // ---------- Weitergeben ----------
  app.get("/api/orgs/:id/food", (req, res) => {
    requireMember(res.locals.user, req.params.id);
    res.json({ groups: TAKER_GROUPS, taker: db.prepare("SELECT * FROM food_takers WHERE org_id = ?").get(req.params.id) ?? null });
  });
  app.put("/api/orgs/:id/food", (req, res) => {
    const b = z.object({
      region: Region, grp: z.int().min(0).max(TAKER_GROUPS.length - 1), days: z.string().regex(/^[0-6]{1,7}$/), cooling: z.boolean(),
      portions: z.int().min(1).max(10_000), contact: text(200), note: z.string().trim().max(500),
    }).parse(req.body);
    requireMember(res.locals.user, req.params.id);
    if (!db.prepare("SELECT 1 FROM org_profiles WHERE org_id = ?").get(req.params.id))
      throw new HttpError(400, "Legt zuerst ein öffentliches Organisationsprofil an, damit klar ist, wer das Essen annimmt.");
    // Jede Änderung wird neu geprüft, sonst ließe sich nach der Freigabe der Kontakt austauschen.
    db.prepare("INSERT OR REPLACE INTO food_takers VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)")
      .run(req.params.id, b.region, b.grp, b.days, Number(b.cooling), b.portions, b.contact, b.note);
    res.status(204).end();
  });
  app.delete("/api/orgs/:id/food", (req, res) => {
    requireMember(res.locals.user, req.params.id);
    db.prepare("DELETE FROM food_takers WHERE org_id = ?").run(req.params.id);
    res.status(204).end();
  });
  app.post("/api/food/recommend", (req, res) => { res.json(recommendTakers(db, Surplus.parse(req.body))); });
  app.get("/api/moderation/food", (_req, res) => {
    res.json(db.prepare("SELECT t.*, o.name AS org, (SELECT entry_id FROM org_profiles p WHERE p.org_id = o.id) AS profile_id FROM food_takers t JOIN orgs o ON o.id = t.org_id WHERE t.approved = 0").all()
      .map((t) => ({ ...t, group: TAKER_GROUPS[Number(t.grp)] })));
  });
  app.post("/api/moderation/food/:org", (req, res) => {
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    const sql = approve ? "UPDATE food_takers SET approved = 1 WHERE org_id = ?" : "DELETE FROM food_takers WHERE org_id = ?";
    if (!db.prepare(sql).run(req.params.org).changes) throw new HttpError(404, "Der Eintrag ist nicht mehr vorhanden.");
    res.status(204).end();
  });

  // ---------- 3D-Video ----------
  const spendRender = (user: string) => { needsRenderer(); limit(`video:${user}`, Number(process.env.VIDEO_DAILY_LIMIT || 20), DAY); };
  const abortOnClose = (res: Response) => { const abort = new AbortController(); res.on("close", () => abort.abort()); return abort; };
  app.post("/api/video", async (req, res) => {
    const { scene, format } = z.object({ scene: Scene, format: z.enum(Object.keys(FORMATS) as (keyof typeof FORMATS)[]) }).parse(req.body);
    spendRender(res.locals.user);
    const abort = abortOnClose(res);
    try { res.type(FORMATS[format]).send(await renderVideo(scene, format, abort.signal)); }
    catch (e) { if (!abort.signal.aborted) throw renderError(e); }
  });
  app.post("/api/stl", async (req, res) => {
    const { scene, at } = z.object({ scene: Scene, at: z.number().min(0).max(12) }).parse(req.body);
    spendRender(res.locals.user);
    const abort = abortOnClose(res);
    try {
      const { info, file } = await renderStl(scene, at, abort.signal);
      res.set("X-Model-Info", JSON.stringify(info)).type("model/stl").send(file);
    } catch (e) { if (!abort.signal.aborted) throw renderError(e); }
  });

  // ---------- Galerie ----------
  const modelById = (id: string) => {
    const m = db.prepare("SELECT id, title, description, scene, image, day FROM models WHERE id = ?").get(id) as { id: string; title: string; description: string; scene: string; image: string; day: string } | undefined;
    if (!m) throw new HttpError(404, "Dieses Modell gibt es nicht mehr.");
    return { ...m, scene: JSON.parse(m.scene) as Scene };
  };
  app.get("/api/gallery", (req, res) => {
    const { q, before } = z.object({ q: z.string().max(100).default(""), before: z.coerce.number().int().positive().default(Number.MAX_SAFE_INTEGER) }).parse(req.query);
    res.json(db.prepare("SELECT n, id, title, image, day FROM models WHERE n < ? AND instr(lower(title || ' ' || description), lower(?)) > 0 ORDER BY n DESC LIMIT 12").all(before, q.trim()));
  });
  app.get("/api/gallery/:id", (req, res) => { res.json(modelById(req.params.id)); });
  // Jedes Galerie-Video wird nur einmal gerendert, auch wenn mehrere es gleichzeitig zum ersten Mal ansehen.
  const rendering = new Map<string, Promise<Uint8Array>>();
  app.get("/api/gallery/:id/video", async (req, res) => {
    const { format } = z.object({ format: z.enum(Object.keys(FORMATS) as (keyof typeof FORMATS)[]) }).parse(req.query);
    const { id, scene } = modelById(req.params.id), slot = `${id}.${format}`;
    let data = db.prepare("SELECT data FROM model_videos WHERE model_id = ? AND format = ?").get(id, format)?.data as Uint8Array | undefined;
    if (!data) {
      let job = rendering.get(slot);
      if (!job) {
        spendRender(res.locals.user);
        job = renderVideo(scene, format, AbortSignal.timeout(900_000)).then((v) => {
          // Wurde das Modell inzwischen gelöscht, speichert dies nichts mehr.
          db.prepare("INSERT OR IGNORE INTO model_videos SELECT id, ?, ? FROM models WHERE id = ?").run(format, v, id);
          return v;
        }).finally(() => rendering.delete(slot));
        rendering.set(slot, job);
      }
      try { data = await job; } catch (e) { throw renderError(e); }
    }
    res.type(FORMATS[format]).send(Buffer.from(data));
  });
  app.post("/api/gallery/:id/report", (req, res) => {
    const { reason } = Reason.parse(req.body);
    const m = modelById(req.params.id);
    limit(`report:${res.locals.user}`, 20, DAY);
    report("model", m.id, reason, m.title, `${m.description}\n\n${JSON.stringify(m.scene, null, 1)}`);
    res.status(201).end();
  });

  // ---------- Apps ----------
  app.get("/api/apps", (_req, res) => {
    res.json(APPS.map((app) => {
      if (app.kind !== "post") { const { prompt: _p, ...a } = app; return { ...a, ...(app.kind === "video" && { available: videoAvailable() }) }; }
      const { connector, ...a } = app;
      return { ...a, post: { label: a.post.label, maxLength: a.post.maxLength }, connectable: connector.configured() };
    }));
  });
  const connectable = (id: string) => {
    const a = findApp(id);
    if (a?.kind !== "post") throw new HttpError(404, "Diese App gibt es nicht.");
    if (!a.connector.configured()) throw new HttpError(409, `Der Betreiber hat die Verbindung zu ${a.name} nicht eingerichtet.`);
    return a;
  };
  app.post("/api/apps/:id/authorize", (req, res) => {
    const { state } = z.object({ state: z.string().regex(/^[0-9a-f]{64}$/) }).parse(req.body);
    res.json({ url: connectable(req.params.id).connector.authorizeUrl(state) });
  });
  // Das Zugangstoken geht an den Browser und wird hier nicht gespeichert: Es würde das Konto mit einem Klarnamen verknüpfen.
  app.post("/api/apps/:id/connect", async (req, res) => {
    const { code } = z.object({ code: text(2000) }).parse(req.body);
    limit(`connect:${res.locals.user}`, 20, DAY);
    res.json(await connectable(req.params.id).connector.connect(code));
  });
  app.post("/api/apps/:id/publish", async (req, res) => {
    const a = connectable(req.params.id);
    const b = z.object({ token: text(5000), author: z.string().regex(/^urn:li:person:[\w-]+$/), text: text(a.post.maxLength) }).parse(req.body);
    limit(`publish:${res.locals.user}`, 20, DAY);
    res.json(await a.connector.publish(b, b.text));
  });

  // ---------- Claude ----------
  app.post("/api/tickets", (_req, res) => {
    limit(`ticket:${res.locals.user}`, 20, DAY);
    res.json({ ticket: issueTicket("publish") });
  });
  app.post("/api/anonymize", async (req, res) => {
    const b = z.object({ title: z.string().max(200), body: text(50_000) }).parse(req.body);
    spend(res.locals.user);
    try { res.json(await anonymize(b.title, b.body)); }
    catch (e) { logClaude(e); throw new HttpError(502, claudeError(e)); }
  });
  app.post("/api/chat", async (req, res) => {
    const input = z.object({
      messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: text(200_000) })).min(1).max(1000)
        .refine((m) => m[0].role === "user" && m.at(-1)!.role === "user", "Verlauf muss mit einer Nutzernachricht beginnen und enden."),
      profile: z.array(z.string().max(1000)).max(200).default([]),
      contacts: z.boolean().default(false),
      research: z.boolean().default(false),
      apps: z.array(z.string()).max(50).default([]).transform((ids) => APPS.filter((a) => ids.includes(a.id))),
      inventory: z.object({
        region: Region.nullable(),
        items: z.array(z.object({ id: z.string().max(40), name: z.string().max(100), status: z.enum(["behalten", "abzugeben", "gesucht"]) })).max(500),
        plans: z.array(z.object({ id: z.string().max(40), title: z.string().max(100), day: z.iso.date() })).max(50),
      }).default({ region: null, items: [], plans: [] }),
    }).parse(req.body);
    spend(res.locals.user);
    res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const emit = (event: string, data: unknown) => { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    // Recherchen dauern Minuten; Lebenszeichen verhindern, dass Proxys die Verbindung schließen.
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    try {
      await chat(input, {
        db, userId: res.locals.user, emit, signal: abort.signal, contactTicket: (id) => issueTicket(`contact:${id}`),
        // Zähler nur im Speicher: Die Datenbank soll nicht verraten, wer wann recherchiert hat.
        spendResearch: () => limit(`research:${res.locals.user}`, researchLimit, DAY),
      });
      emit("done", {});
    } catch (e) {
      if (!abort.signal.aborted) { logClaude(e); emit("error", { text: claudeError(e) }); }
    } finally { clearInterval(ping); }
    res.end();
  });

  app.use("/api", () => { throw new HttpError(404, "Unbekannter Endpunkt."); });
  app.use((e: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (e instanceof z.ZodError)
      return void res.status(400).json({ error: "Eingabe ungültig: " + e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    if (e.type === "entity.too.large") return void res.status(413).json({ error: "Zu viel Inhalt. Bitte einen neuen Chat beginnen." });
    if (e instanceof AppError) return void res.status(502).json({ error: e.message });
    const status = e instanceof HttpError || (e.status && e.status < 500) ? e.status! : 500;
    if (status === 500) console.error(e);
    res.status(status).json({ error: status === 500 ? "Interner Fehler." : e.message });
  });
  return { app, db };
}

// Nur Fehlertyp und Status protokollieren, keine Gesprächsinhalte.
const logClaude = (e: unknown) => {
  const x = e as { name?: string; constructor?: { name: string }; status?: number; requestID?: string };
  console.error("Claude-Fehler:", x?.constructor?.name, x?.status ?? "", x?.requestID ?? "");
};
