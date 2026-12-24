import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { matchQuery } from "./db.ts";

/** Weitergeben statt wegwerfen: anonymer Abgleich von Angeboten und Gesuchen sowie Abnehmer für übriges Essen. */

export type Listing = { kind: "offer" | "want"; title: string; keywords: string; region: string; until: string; alias: string; urgent: boolean };
const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
/** Ein Titelwort der einen Seite muss bei der anderen vorkommen; gemeinsame Allerweltsbegriffe reichen nicht. */
export function fits(a: { title: string; keywords: string }, b: { title: string; keywords: string }) {
  const hit = (x: typeof a, y: typeof a) => { const t = `${y.title} ${y.keywords}`.toLowerCase(); return words(x.title).some((w) => t.includes(w)); };
  return hit(a, b) || hit(b, a);
}

export function purgeListings(db: DatabaseSync) {
  db.prepare("DELETE FROM seeks WHERE id IN (SELECT seek_id FROM listings WHERE until < date('now'))").run();
}
/** Legt den Eintrag an und verbindet ihn sofort mit passenden Gegenstücken, bei Essen mit mehr, weil es für viele reicht. */
export function addListing(db: DatabaseSync, keyHash: string, l: Listing) {
  purgeListings(db);
  const id = randomUUID();
  const q = matchQuery(`${l.title} ${l.keywords}`);
  const candidates = !q ? [] : db.prepare(`SELECT s.id, s.title, s.body AS keywords FROM seeks_fts f
      JOIN seeks s ON s.n = f.rowid JOIN listings l ON l.seek_id = s.id
      WHERE seeks_fts MATCH ? AND l.kind <> ? AND l.region = ? AND s.key_hash <> ? ORDER BY l.urgent DESC, f.rank LIMIT 200`)
    .all(q, l.kind, l.region, keyHash) as { id: string; title: string; keywords: string }[];
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO seeks (id, key_hash, alias, title, body) VALUES (?, ?, ?, ?, ?)").run(id, keyHash, l.alias, l.title, l.keywords);
    db.prepare("INSERT INTO listings VALUES (?, ?, ?, ?, ?)").run(id, l.kind, l.region, l.until, Number(l.urgent));
    for (const c of candidates.filter((c) => fits(l, c)).slice(0, /übriges essen/i.test(l.title) ? 20 : 5))
      db.prepare("INSERT INTO matches (id, seek_id, guest_hash, guest_alias) VALUES (?, ?, ?, ?)").run(randomUUID(), c.id, keyHash, l.alias);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return id;
}

/** Reihenfolge = Priorität: Zuerst Stellen, die Menschen in Not versorgen. Offen einsehbar, keine versteckte Bewertung. */
export const TAKER_GROUPS = ["Versorgt Menschen in Not", "Rettet Lebensmittel für alle", "Gemeinschaft oder Verein"];
export const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
export type Surplus = { region: string; day: string; portions: number; cooling: boolean };
type Taker = { org: string; profile_id: string | null; grp: number; days: string; cooling: number; portions: number; contact: string; note: string };

/** Vergleicht nur Organisationen. Privatpersonen finden Essen über den anonymen Abgleich (addListing). */
export function recommendTakers(db: DatabaseSync, s: Surplus) {
  const wd = String(new Date(`${s.day}T12:00:00Z`).getUTCDay());
  const rows = db.prepare(`SELECT o.name AS org, (SELECT entry_id FROM org_profiles p WHERE p.org_id = o.id) AS profile_id, t.*
    FROM food_takers t JOIN orgs o ON o.id = t.org_id WHERE t.approved = 1 AND t.region = ?`).all(s.region) as Taker[];
  return rows.filter((t) => t.days.includes(wd) && (!s.cooling || t.cooling))
    .sort((a, b) => a.grp - b.grp || Number(b.portions >= s.portions) - Number(a.portions >= s.portions) || b.portions - a.portions)
    .slice(0, 5).map((t) => ({
      org: t.org, profile_id: t.profile_id, contact: t.contact, note: t.note,
      reasons: [TAKER_GROUPS[t.grp], `nimmt ${WEEKDAYS[Number(wd)]} an`, t.portions >= s.portions ? `Platz für alle ${s.portions} Portionen` : `nimmt bis zu ${t.portions} Portionen`, ...(t.cooling ? ["kann kühlen"] : [])],
    }));
}
