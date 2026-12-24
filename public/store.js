// Alles in dieser Datei bleibt im Browser: Profil, Chatverläufe und der Schlüsselbund.
// Der Schlüsselbund ist der EINZIGE Ort, an dem steht, welche anonymen Schlüssel zusammengehören.
const empty = () => ({ profile: [], convs: [], keyring: [], seenSeeks: [], opened: [], hiddenTips: [], seenEvents: [], rated: [], inventory: [], plans: [], apps: {}, settings: { profile: false, contacts: false, research: true, region: "", home: "", lang: "", autoshare: false, alias: "" } });
let slot = null;
export let data = empty();

export function open(userId) {
  slot = `wissensnetz:${userId}`;
  const saved = JSON.parse(localStorage.getItem(slot) ?? "{}");
  data = { ...empty(), ...saved, settings: { ...empty().settings, ...saved.settings } };
}
export function save() {
  try { localStorage.setItem(slot, JSON.stringify(data)); }
  catch { throw new Error("Der lokale Speicher ist voll. Bitte alte Chats löschen."); }
}
// Chat-Schlüssel stehen getrennt, damit ein zweiter Tab mit altem Stand sie nicht überschreibt.
const allPairs = () => JSON.parse(localStorage.getItem(`${slot}:e2e`) ?? "{}");
const savePairs = (p) => localStorage.setItem(`${slot}:e2e`, JSON.stringify(p));
export const pairOf = (matchId) => allPairs()[matchId];
export function setPair(matchId, pair) { const p = allPairs(); if (pair) p[matchId] = pair; else delete p[matchId]; savePairs(p); }
export function wipe() { localStorage.removeItem(slot); localStorage.removeItem(`${slot}:e2e`); data = empty(); }

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export const newKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));

// App-Zugänge gehören nicht in Sicherungsdateien; nach dem Einlesen verbindet man sich neu.
const ITER = 600_000;
async function derive(pass, salt, iterations) {
  const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function exportBackup(pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await derive(pass, salt, ITER), new TextEncoder().encode(JSON.stringify({ ...data, apps: {}, pairs: allPairs() })));
  return new Blob([salt, iv, ct], { type: "application/octet-stream" });
}
export async function importBackup(file, pass) {
  const buf = new Uint8Array(await file.arrayBuffer());
  let plain;
  try { plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(16, 28) }, await derive(pass, buf.slice(0, 16), ITER), buf.slice(28)); }
  catch { throw new Error("Passwort falsch oder Datei beschädigt."); }
  const old = JSON.parse(new TextDecoder().decode(plain));
  // Zusammenführen statt überschreiben, damit kein vorhandener Schlüssel verloren geht.
  const merge = (a, b, k) => [...a, ...b.filter((x) => !a.some((y) => y[k] === x[k]))];
  data.profile = merge(data.profile, old.profile, "id");
  data.inventory = merge(data.inventory, old.inventory ?? [], "id");
  data.plans = merge(data.plans, old.plans ?? [], "id");
  data.convs = merge(data.convs, old.convs, "id");
  data.keyring = merge(data.keyring, old.keyring, "id");
  data.seenSeeks = [...new Set([...data.seenSeeks, ...old.seenSeeks])];
  data.opened = [...new Set([...data.opened, ...(old.opened ?? [])])];
  savePairs({ ...old.pairs, ...allPairs() });
  save();
}
