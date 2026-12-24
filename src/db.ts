import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA secure_delete = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pw TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  invite TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS members (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (org_id, user_id)
);

-- Wiki. Ein Eintrag gehoert ENTWEDER einem Konto (owner_id) ODER einem anonymen
-- Schluessel (key_hash). Nirgends wird gespeichert, welche Schluessel zusammengehoeren.
CREATE TABLE IF NOT EXISTS entries (
  n INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK (scope IN ('user','org','public')),
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  key_hash TEXT,
  org_id TEXT REFERENCES orgs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  updated TEXT NOT NULL,
  CHECK (owner_id IS NULL OR key_hash IS NULL),
  CHECK ((scope = 'org') = (org_id IS NOT NULL)),
  CHECK (key_hash IS NULL OR scope = 'public')
);
CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(title, body, tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
  INSERT INTO entries_fts(rowid, title, body) VALUES (new.n, new.title, new.body); END;
CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
  DELETE FROM entries_fts WHERE rowid = old.n; END;
CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE OF title, body ON entries BEGIN
  UPDATE entries_fts SET title = new.title, body = new.body WHERE rowid = new.n; END;

-- Automatisch recherchierte Eintraege: oeffentlich, ohne Konto und ohne Schluessel.
-- Wer die Recherche ausgeloest hat, wird bewusst nirgends gespeichert.
CREATE TABLE IF NOT EXISTS research (
  entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
  checked TEXT NOT NULL,
  valid_days INTEGER NOT NULL,
  sources TEXT NOT NULL
);

-- Oeffentliches Organisationsprofil: ein oeffentlicher Eintrag, den alle Mitglieder pflegen.
CREATE TABLE IF NOT EXISTS org_profiles (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL UNIQUE REFERENCES entries(id) ON DELETE CASCADE
);
CREATE TRIGGER IF NOT EXISTS org_profiles_ad AFTER DELETE ON org_profiles BEGIN
  DELETE FROM entries WHERE id = old.entry_id; END;

-- Meldungen enthalten nie, wer gemeldet hat. excerpt haelt fest, was zum Zeitpunkt der Meldung dort stand.
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('entry','seek','match','model')),
  ref_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  title TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  day TEXT NOT NULL
);
-- Galerie der 3D-Modelle, immer anonym. Das Vorschaubild rendert der Server selbst, hochladen kann man keine Bilder.
CREATE TABLE IF NOT EXISTS models (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  scene TEXT NOT NULL,
  image TEXT NOT NULL,
  day TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_videos (
  model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  format TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (model_id, format)
);
-- Titel entfernter Rechercheartikel, damit die Automatik sie nicht gleich wieder anlegt.
CREATE TABLE IF NOT EXISTS removed_research (title TEXT PRIMARY KEY COLLATE NOCASE);

-- Veranstaltungen von Organisationen; sichtbar erst nach Freigabe durch die Moderation.
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  day TEXT NOT NULL,
  time TEXT NOT NULL,
  place TEXT NOT NULL,
  url TEXT,
  approved INTEGER NOT NULL DEFAULT 0
);

-- Kontaktgesuche und Treffer kennen ausschliesslich anonyme Schluessel.
CREATE TABLE IF NOT EXISTS seeks (
  n INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL,
  alias TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS seeks_fts USING fts5(title, body, tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS seeks_ai AFTER INSERT ON seeks BEGIN
  INSERT INTO seeks_fts(rowid, title, body) VALUES (new.n, new.title, new.body); END;
CREATE TRIGGER IF NOT EXISTS seeks_ad AFTER DELETE ON seeks BEGIN
  DELETE FROM seeks_fts WHERE rowid = old.n; END;

-- Kennzeichnet Gesuche aus Gemeinschafts-Apps.
CREATE TABLE IF NOT EXISTS dialog_seeks (seek_id TEXT PRIMARY KEY REFERENCES seeks(id) ON DELETE CASCADE);

-- Einschaetzung der Spannungen zwischen Laendern (a < b); approved = 0 ist ein Entwurf fuer die Moderation.
CREATE TABLE IF NOT EXISTS tensions (
  a TEXT NOT NULL, b TEXT NOT NULL, approved INTEGER NOT NULL,
  level INTEGER NOT NULL, summary TEXT NOT NULL, sources TEXT NOT NULL, day TEXT NOT NULL,
  PRIMARY KEY (a, b, approved)
);
CREATE TABLE IF NOT EXISTS tension_runs (day TEXT PRIMARY KEY);

-- Angebote und Gesuche der App "Weitergeben"; region = erste zwei Ziffern der Postleitzahl.
CREATE TABLE IF NOT EXISTS listings (
  seek_id TEXT PRIMARY KEY REFERENCES seeks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('offer','want')),
  region TEXT NOT NULL,
  until TEXT NOT NULL,
  -- Freiwillige Selbstauskunft "bin gerade darauf angewiesen": wirkt nur auf die Reihenfolge, wird niemandem angezeigt.
  urgent INTEGER NOT NULL DEFAULT 0
);
-- Organisationen, die uebriges Essen annehmen; sichtbar erst nach Freigabe.
CREATE TABLE IF NOT EXISTS food_takers (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  region TEXT NOT NULL,
  grp INTEGER NOT NULL,
  days TEXT NOT NULL,
  cooling INTEGER NOT NULL,
  portions INTEGER NOT NULL,
  contact TEXT NOT NULL,
  note TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  seek_id TEXT NOT NULL REFERENCES seeks(id) ON DELETE CASCADE,
  guest_hash TEXT NOT NULL,
  guest_alias TEXT NOT NULL,
  seeker_ok INTEGER,
  guest_ok INTEGER
);
CREATE INDEX IF NOT EXISTS matches_guest ON matches(guest_hash);
CREATE INDEX IF NOT EXISTS matches_seek ON matches(seek_id);
CREATE INDEX IF NOT EXISTS seeks_key ON seeks(key_hash);
CREATE TABLE IF NOT EXISTS messages (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  from_seeker INTEGER NOT NULL,
  body TEXT NOT NULL,
  sent INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_match ON messages(match_id, n);
-- Auswertung: nur Summen je Monat, ohne Bezug zu Konto, Schluessel oder Veranstaltung.
CREATE TABLE IF NOT EXISTS metrics (month TEXT NOT NULL, app TEXT NOT NULL, metric TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (month, app, metric));
CREATE TABLE IF NOT EXISTS app_state (app TEXT PRIMARY KEY, level INTEGER NOT NULL, locked INTEGER NOT NULL, yes INTEGER NOT NULL, n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS adjustments (n INTEGER PRIMARY KEY, app TEXT NOT NULL, day TEXT NOT NULL, level INTEGER NOT NULL, reason TEXT NOT NULL);
-- Merkt nur, DASS eine Seite bewertet hat, nicht wie. Verschwindet mit dem Kontakt.
CREATE TABLE IF NOT EXISTS match_rated (match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE, seeker INTEGER NOT NULL, PRIMARY KEY (match_id, seeker));
CREATE TABLE IF NOT EXISTS used_tickets (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
`;

export type Entry = {
  id: string; scope: "user" | "org" | "public"; owner_id: string | null; key_hash: string | null;
  org_id: string | null; title: string; body: string; updated: string; author: string | null;
  /** Nur bei Rechercheartikeln gesetzt; fresh: 1 = noch innerhalb der Haltbarkeit. */
  checked: string | null; sources: string | null; fresh: 0 | 1 | null;
  /** Name der Organisation, wenn der Eintrag ihr oeffentliches Profil ist. */
  profile_of: string | null;
};
export type Seek = { id: string; key_hash: string; alias: string; title: string; body: string };

export function openDb(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  // SQLite kann eine CHECK-Bedingung nicht ändern, deshalb wird die Tabelle älterer Datenbanken neu angelegt.
  if (!String(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'reports'").get()!.sql).includes("'model'"))
    db.exec("BEGIN; ALTER TABLE reports RENAME TO reports_old; " + SCHEMA.match(/CREATE TABLE IF NOT EXISTS reports \([\s\S]*?\n\);/)![0] + " INSERT INTO reports SELECT * FROM reports_old; DROP TABLE reports_old; COMMIT");
  for (const c of ["home", "wish"])
    if (!db.prepare("SELECT 1 FROM pragma_table_info('dialog_seeks') WHERE name = ?").get(c))
      db.exec(`ALTER TABLE dialog_seeks ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  // Öffentliche Schlüssel für die Ende-zu-Ende-Verschlüsselung.
  for (const c of ["seeker_pub", "guest_pub"])
    if (!db.prepare("SELECT 1 FROM pragma_table_info('matches') WHERE name = ?").get(c)) db.exec(`ALTER TABLE matches ADD COLUMN ${c} TEXT`);
  // Beim Abgleich ist ein Eintrag oft selbst der Gast eines Treffers. Der muss mit ihm verschwinden, egal wer ihn löscht.
  db.exec(`CREATE TRIGGER IF NOT EXISTS seeks_guest_del AFTER DELETE ON seeks BEGIN
    DELETE FROM matches WHERE guest_hash = old.key_hash; END`);
  // Aeltere Datenbanken kannten nur die erste Gemeinschafts-App.
  for (const t of ["events", "dialog_seeks"])
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = 'app'`).get())
      db.exec(`ALTER TABLE ${t} ADD COLUMN app TEXT NOT NULL DEFAULT 'begegnung'`);
  return db;
}

/** Einzige Stelle, die festlegt, welche Eintraege ein Konto sehen darf. Parameter: userId, userId. */
export const VISIBLE = `(e.scope = 'public'
  OR (e.scope = 'user' AND e.owner_id = ?)
  OR (e.scope = 'org' AND e.org_id IN (SELECT org_id FROM members WHERE user_id = ?)))`;
export const ENTRY_COLS = `e.id, e.scope, e.owner_id, e.key_hash, e.org_id, e.title, e.body, e.updated,
  (SELECT name FROM users u WHERE u.id = e.owner_id) AS author,
  (SELECT checked FROM research r WHERE r.entry_id = e.id) AS checked,
  (SELECT sources FROM research r WHERE r.entry_id = e.id) AS sources,
  (SELECT date(checked, '+' || valid_days || ' days') > date('now') FROM research r WHERE r.entry_id = e.id) AS fresh,
  (SELECT o.name FROM org_profiles p JOIN orgs o ON o.id = p.org_id WHERE p.entry_id = e.id) AS profile_of`;

const termsOf = (text: string) => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 20);
/** FTS-Anfrage, die jeden Begriff ab drei Zeichen als Alternative sucht. */
export const matchQuery = (text: string) => termsOf(text).filter((t) => t.length >= 3).map((t) => `"${t}"`).join(" OR ");

/**
 * Teilwortsuche (Trigramme), damit "Imker" auch "Hobbyimkerei" findet.
 * Begriffe unter drei Zeichen (KI, 3D) kann der Trigramm-Index nicht; sie laufen als Ganzwortsuche.
 */
function search<T>(db: DatabaseSync, table: "entries" | "seeks", cols: string, text: string,
  where: string, params: string[], limit: number): T[] {
  const terms = termsOf(text), query = matchQuery(text);
  const out: T[] = [];
  if (query) {
    out.push(...db.prepare(
      `SELECT ${cols} FROM ${table}_fts f JOIN ${table} e ON e.n = f.rowid
       WHERE ${table}_fts MATCH ? AND ${where} ORDER BY f.rank LIMIT ?`,
    ).all(query, ...params, limit) as T[]);
  }
  for (const t of terms.filter((t) => t.length < 3)) {
    if (out.length >= limit) break;
    const seen = new Set(out.map((r) => (r as { id: string }).id));
    const rows = db.prepare(
      `SELECT ${cols} FROM ${table} e
       WHERE (' ' || e.title || ' ' || e.body || ' ') LIKE ? AND ${where} LIMIT ?`,
    ).all(`% ${t} %`, ...params, limit) as T[];
    out.push(...rows.filter((r) => !seen.has((r as { id: string }).id)));
  }
  return out.slice(0, limit);
}

export const searchEntries = (db: DatabaseSync, userId: string, q: string, limit = 50) =>
  search<Entry>(db, "entries", ENTRY_COLS, q, VISIBLE, [userId, userId], limit);
/** Dialog-Gesuche sieht nur, wer die jeweilige App (apps) selbst installiert hat. */
export const searchSeeks = (db: DatabaseSync, q: string, apps: string[], limit = 8) =>
  search<Seek>(db, "seeks", "e.id, e.key_hash, e.alias, e.title, e.body", q,
    `e.id NOT IN (SELECT seek_id FROM dialog_seeks WHERE app NOT IN (${apps.map(() => "?").join(",")}))
      AND e.id NOT IN (SELECT seek_id FROM listings)`, apps, limit);

export type Event = {
  id: string; app: string; org_id: string; org: string; profile_id: string | null; title: string; body: string;
  day: string; time: string; place: string; url: string | null; approved: 0 | 1;
};
export const EVENTS = `SELECT v.*, o.name AS org, (SELECT entry_id FROM org_profiles p WHERE p.org_id = v.org_id) AS profile_id
  FROM events v JOIN orgs o ON o.id = v.org_id WHERE v.day >= date('now')`;
export const upcomingEvents = (db: DatabaseSync, apps: string[], limit = 200) =>
  db.prepare(`${EVENTS} AND v.approved = 1 AND v.app IN (${apps.map(() => "?").join(",")}) ORDER BY v.day, v.time LIMIT ?`).all(...apps, limit) as Event[];
export const getEntry = (db: DatabaseSync, userId: string, id: string) =>
  db.prepare(`SELECT ${ENTRY_COLS} FROM entries e WHERE e.id = ? AND ${VISIBLE}`)
    .get(id, userId, userId) as Entry | undefined;
