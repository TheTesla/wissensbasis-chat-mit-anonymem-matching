import type { DatabaseSync } from "node:sqlite";

/**
 * Auswertung und Selbstanpassung der Gemeinschafts-Apps (siehe apps.ts), je App getrennt.
 *
 * - Gespeichert werden nur Summen je Monat, nie wer geantwortet hat.
 * - Die Automatik verstellt einzig, wie zurückhaltend vorgeschlagen wird, und kann Vorschläge nicht
 *   abschalten. Zweck, Texte und Inhalte ändern nur Menschen.
 * - Es gibt bewusst keine Wertung je Veranstaltung oder Organisation: Organisierte Negativstimmen
 *   könnten sonst gezielt die Angebote einer Minderheit verdrängen.
 */
export const LEVELS: Record<number, { label: string; prompt: string }> = {
  1: { label: "sehr zurückhaltend", prompt: "Schlage nur etwas vor, wenn die Veranstaltung genau das Thema trifft, über das der Nutzer spricht, oder wenn er nach Unternehmungen fragt." },
  2: { label: "ausgewogen", prompt: "Schlage etwas vor, wenn die Veranstaltung klar zu einem Interesse passt, das der Nutzer im Gespräch zeigt." },
  3: { label: "aufgeschlossen", prompt: "Schlage auch dann etwas vor, wenn die Veranstaltung ein Interesse des Nutzers um etwas Verwandtes erweitert." },
};
export const BATCH = 30;
const MIN_SHOWN = 10;

/** 95-%-Wilson-Intervall für den Anteil positiver Antworten. */
export function wilson(yes: number, n: number): [number, number] {
  const z = 1.96, p = yes / n, d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d, half = (z / d) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [mid - half, mid + half];
}

type State = { level: number; locked: number; yes: number; n: number };
export function state(db: DatabaseSync, app: string) {
  db.prepare("INSERT OR IGNORE INTO app_state VALUES (?, 2, 0, 0, 0)").run(app);
  return db.prepare("SELECT level, locked, yes, n FROM app_state WHERE app = ?").get(app) as State;
}
const count = (db: DatabaseSync, app: string, metric: string) =>
  db.prepare("INSERT INTO metrics VALUES (strftime('%Y-%m', 'now'), ?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1").run(app, metric);
const log = (db: DatabaseSync, app: string, level: number, reason: string) =>
  db.prepare("INSERT INTO adjustments (app, day, level, reason) VALUES (?, date('now'), ?, ?)").run(app, level, reason);

export function rateSuggestion(db: DatabaseSync, app: string, helpful: boolean) {
  const s = state(db, app);
  count(db, app, helpful ? "suggestion_yes" : "suggestion_no");
  const yes = s.yes + Number(helpful), n = s.n + 1;
  db.prepare("UPDATE app_state SET yes = ?, n = ? WHERE app = ?").run(yes, n, app);
  // Erst nach einer vollen Runde entscheiden: Ständiges Nachsehen würde Zufall als Ergebnis ausgeben.
  if (n < BATCH) return;
  db.prepare("UPDATE app_state SET yes = 0, n = 0 WHERE app = ?").run(app);
  if (s.locked) return;
  const [low, high] = wilson(yes, n);
  const level = low > 0.5 ? Math.min(3, s.level + 1) : high < 0.5 ? Math.max(1, s.level - 1) : s.level;
  if (level === s.level) return;
  db.prepare("UPDATE app_state SET level = ? WHERE app = ?").run(level, app);
  log(db, app, level, `Automatisch: ${yes} von ${n} Rückmeldungen positiv`);
}
export const rateDialog = (db: DatabaseSync, app: string, rating: "good" | "mixed" | "bad") => count(db, app, `dialog_${rating}`);

export function setLevel(db: DatabaseSync, app: string, level: number, locked: boolean) {
  const s = state(db, app);
  db.prepare("UPDATE app_state SET level = ?, locked = ?, yes = 0, n = 0 WHERE app = ?").run(level, Number(locked), app);
  if (s.level !== level || Boolean(s.locked) !== locked) log(db, app, level, locked ? "Von der Moderation festgelegt" : "Von der Moderation eingestellt, Automatik aktiv");
}

export function report(db: DatabaseSync, app: string) {
  const s = state(db, app);
  const sums = Object.fromEntries(db.prepare("SELECT metric, sum(n) AS n FROM metrics WHERE month >= strftime('%Y-%m', 'now', '-11 months') AND app = ? GROUP BY metric").all(app).map((r) => [r.metric, Number(r.n)]));
  // Kleine Zahlen könnten Einzelne erkennbar machen und sagen ohnehin nichts aus.
  const share = (good: string, ...others: string[]) => {
    const n = [good, ...others].reduce((a, k) => a + (sums[k] ?? 0), 0);
    return n < MIN_SHOWN ? null : { n, positive: Math.round((100 * (sums[good] ?? 0)) / n) };
  };
  return {
    level: s.level, locked: Boolean(s.locked), levels: Object.entries(LEVELS).map(([k, v]) => ({ level: Number(k), label: v.label })),
    suggestions: share("suggestion_yes", "suggestion_no"), dialogs: share("dialog_good", "dialog_mixed", "dialog_bad"),
    log: db.prepare("SELECT day, level, reason FROM adjustments WHERE app = ? ORDER BY n DESC LIMIT 10").all(app),
  };
}
