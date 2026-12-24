import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomBytes } from "node:crypto";
import { startMock } from "./mock.ts";

let base = "", server: Server, mock: Awaited<ReturnType<typeof startMock>>, db: ReturnType<typeof import("../src/db.ts").openDb>;
before(async () => {
  mock = await startMock();
  const { createApp } = await import("../src/server.ts");
  const a = createApp(":memory:");
  db = a.db;
  await new Promise<void>((ok) => { server = a.app.listen(0, "127.0.0.1", () => ok()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(() => { server.closeAllConnections(); server.close(); mock.server.closeAllConnections(); mock.server.close(); });

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return { status: r.status, text: t, body: t.startsWith("{") || t.startsWith("[") ? JSON.parse(t) : null };
}
async function user(name: string) {
  const r = await call("POST", "/register", {}, { name, password: "sehr-geheim-123" });
  assert.equal(r.status, 201);
  return (m: string, p: string, b?: unknown) => call(m, p, { authorization: `Bearer ${r.body.token}` }, b);
}
type User = Awaited<ReturnType<typeof user>>;
const key = () => randomBytes(32).toString("hex");
const anon = (k: string, m: string, p: string, b?: unknown) => call(m, "/anon" + p, { "x-anon-key": k }, b);
const ticket = async (u: User) => (await u("POST", "/tickets")).body.ticket as string;
async function chat(u: User, content: string, extra = {}) {
  const r = await u("POST", "/chat", { messages: [{ role: "user", content }], ...extra });
  return r.text.trim().split("\n\n").map((b) => { const [e, d] = b.split("\n"); return { event: e.slice(7), data: JSON.parse(d.slice(6)) }; });
}

test("Sichtbarkeit: privat, Organisation, öffentlich", async () => {
  const [a, b, c] = [await user("anna"), await user("bernd"), await user("clara")];
  const org = (await a("POST", "/orgs", { name: "Verein" })).body[0];
  await b("POST", "/orgs/join", { invite: org.invite });
  const mk = async (scope: string) => (await a("POST", "/entries", { title: `Quarkkuchen ${scope}`, body: "Rezept", scope, org_id: org.id })).body.id;
  const [priv, orgE, pub] = [await mk("user"), await mk("org"), await mk("public")];
  const sees = async (u: User) => (await Promise.all([priv, orgE, pub].map((i) => u("GET", `/entries/${i}`)))).map((r) => r.status);
  assert.deepEqual(await sees(a), [200, 200, 200]);
  assert.deepEqual(await sees(b), [404, 200, 200]);
  assert.deepEqual(await sees(c), [404, 404, 200]);
  assert.equal((await c("GET", "/entries?q=quarkkuchen")).body.length, 1);
  assert.equal((await b("GET", "/entries?q=quarkkuchen")).body.length, 2);
  const put = (u: User, id: string, scope: string) => u("PUT", `/entries/${id}`, { title: "Neu", body: "x", scope, org_id: org.id });
  assert.equal((await put(b, orgE, "org")).status, 204);
  assert.equal((await put(b, orgE, "public")).status, 403);
  assert.equal((await put(c, pub, "public")).status, 403);
  assert.equal((await c("POST", "/entries", { title: "x", body: "x", scope: "org", org_id: org.id })).status, 403);
  // Claude sieht über seine Werkzeuge dieselben Grenzen.
  await chat(c, "Kennst du Quarkkuchen?");
  const seen = JSON.stringify(mock.requests.at(-1)!.messages);
  assert.match(seen, /Quarkkuchen public|Neu/); assert.doesNotMatch(seen, /Quarkkuchen user/);
});

test("Anonyme Beiträge lassen sich keinem Konto zuordnen und nur mit ihrem Schlüssel löschen", async () => {
  const a = await user("dora");
  const [k1, k2] = [key(), key()];
  const t = await ticket(a);
  const e1 = await anon(k1, "POST", "/entries", { ticket: t, title: "Tipp 1", body: "anonym" });
  assert.equal(e1.status, 201);
  assert.equal((await anon(k2, "POST", "/entries", { ticket: t, title: "x", body: "x" })).status, 403, "Ticket nur einmal");
  assert.equal((await anon(k2, "POST", "/entries", { ticket: "publish.9999999999999.a.b", title: "x", body: "x" })).status, 403);
  await anon(k2, "POST", "/entries", { ticket: await ticket(a), title: "Tipp 2", body: "anonym" });
  const rows = db.prepare("SELECT owner_id, key_hash FROM entries WHERE title LIKE 'Tipp%'").all();
  assert.ok(rows.every((r) => r.owner_id === null)); assert.notEqual(rows[0].key_hash, rows[1].key_hash);
  assert.ok(!JSON.stringify(rows).includes(k1), "Schlüssel nur als Hash");
  assert.equal((await a("GET", `/entries/${e1.body.id}`)).body.author, "anonym");
  assert.equal((await call("POST", "/anon/entries", { authorization: "Bearer x", "x-anon-key": k1 }, {})).status, 400);
  assert.equal((await anon(k2, "DELETE", `/entries/${e1.body.id}`)).status, 404);
  assert.equal((await anon(k1, "DELETE", `/entries/${e1.body.id}`)).status, 204);
});

test("Kontakt: Thema angesprochen, beide zustimmen, Match, Unterhaltung", async () => {
  const [seeker, guest] = [await user("emil"), await user("frida")];
  const sk = key(), gk = key();
  await anon(sk, "POST", "/seeks", { ticket: await ticket(seeker), topic: "Hobbyimkerei", description: "Austausch gesucht", alias: "Biene" });

  assert.ok(!(await chat(guest, "Wie beginne ich mit Imkerei?")).some((e) => e.event === "contact"), "ohne Einwilligung kein Vorschlag");
  assert.ok(!mock.requests.at(-1)!.tools!.some((t) => t.name === "find_contact_seekers"));
  const hit = (await chat(guest, "Wie beginne ich mit Imkerei?", { contacts: true })).find((e) => e.event === "contact")!.data;
  assert.equal(hit.topic, "Hobbyimkerei");

  const m = await anon(gk, "POST", "/matches", { seek_id: hit.seek_id, ticket: hit.ticket, alias: "Wabe" });
  const list = async (k: string) => (await anon(k, "GET", "/matches")).body[0];
  assert.deepEqual(await list(sk), { id: m.body.id, topic: "Hobbyimkerei", role: "seeker", matched: false, mine: null, other: null });
  const path = `/matches/${m.body.id}`;
  await anon(gk, "POST", `${path}/decision`, { ok: false });
  assert.deepEqual((await list(sk)).other, null, "Ablehnung bleibt verborgen");
  await anon(gk, "POST", `${path}/decision`, { ok: true });
  assert.equal((await anon(gk, "POST", `${path}/messages`, { body: "Hallo" })).status, 403);
  await anon(sk, "POST", `${path}/decision`, { ok: true });
  assert.equal((await list(sk)).other, "Wabe"); assert.equal((await list(gk)).other, "Biene");
  assert.equal((await anon(gk, "POST", `${path}/messages`, { body: "Hallo" })).status, 201);
  const got = (await anon(sk, "GET", `${path}/messages`)).body;
  assert.equal(got[0].body, "Hallo"); assert.equal(got[0].mine, false);
  assert.equal((await anon(key(), "GET", `${path}/messages`)).status, 404);
  await anon(sk, "DELETE", path);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get()!.n, 0);
});

test("Chat: Profil nur bei Freigabe, Vorschlag speichert nichts", async () => {
  const u = await user("gustav");
  const ev = await chat(u, "Merke dir bitte diese Anleitung", { profile: ["Ich bin Lehrer"] });
  assert.ok(ev.some((e) => e.event === "proposal" && e.data.kind === "entry")); assert.equal(ev.at(-1)!.event, "done");
  assert.match(mock.requests.at(-1)!.system, /Lehrer/);
  assert.equal((await u("GET", "/entries?scope=user")).body.length, 0);
  await chat(u, "Hallo zusammen"); assert.doesNotMatch(mock.requests.at(-1)!.system, /Lehrer/);
  assert.equal((await u("POST", "/chat", { messages: [{ role: "system", content: "x" }] })).status, 400);
  assert.match((await u("POST", "/anonymize", { title: "Tipp", body: "Ich wohne in Dresden" })).body.body, /einer Stadt/);
});

test("Webrecherche: einmal recherchieren, dann wiederverwenden, nach Ablauf nur prüfen", async () => {
  const [a, b] = [await user("jonas"), await user("karla")];
  const researches = () => mock.requests.filter((r) => r.tools?.some((t) => t.name === "web_search"));
  const ask = "Ich bin Jonas aus Pirna, welcher 3D-Drucker passt zu mir?";
  await chat(a, ask, { profile: ["Rollstuhlfahrer"] });
  assert.equal(researches().length, 0, "ausgeschaltet: keine Recherche");

  const pub = (await chat(a, ask, { research: true, profile: ["Rollstuhlfahrer"] })).find((e) => e.event === "published")!.data;
  assert.equal(researches().length, 1);
  assert.doesNotMatch(JSON.stringify(researches()[0]), /Jonas|Pirna|Rollstuhl/, "Recherche kennt weder Chat noch Profil");
  const e = (await b("GET", `/entries/${pub.id}`)).body;
  assert.equal(e.scope, "public"); assert.equal(e.editable, false); assert.equal(e.research.fresh, true);
  assert.deepEqual(e.research.sources.map((s: { url: string }) => s.url), ["https://example.org/drucker"], "unbelegte Quelle entfernt");
  const row = db.prepare("SELECT owner_id, key_hash FROM entries WHERE id = ?").get(pub.id)!;
  assert.deepEqual({ ...row }, { owner_id: null, key_hash: null });

  await chat(b, "Welcher Open-Source 3D-Drucker ist gut?", { research: true });
  assert.equal(researches().length, 1, "aktueller Artikel wird wiederverwendet");

  db.prepare("UPDATE research SET checked = date('now', '-30 days')").run();
  assert.equal((await b("GET", `/entries/${pub.id}`)).body.research.fresh, false);
  const again = (await chat(b, "Welcher Open-Source 3D-Drucker ist gut?", { research: true })).find((x) => x.event === "published")!.data;
  assert.deepEqual(again, { id: pub.id, title: pub.title, updated: true });
  assert.equal(researches().length, 2);
  const now = (await b("GET", `/entries/${pub.id}`)).body;
  assert.equal(now.research.fresh, true); assert.match(now.body, /geprüft/);

  const before = db.prepare("SELECT count(*) AS n FROM entries").get()!.n;
  const none = await chat(a, "Wer ist diese Privatperson?", { research: true });
  assert.ok(!none.some((x) => x.event === "published")); assert.equal(none.at(-1)!.event, "done");
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get()!.n, before);
});

test("Öffentliches Organisationsprofil", async () => {
  const [a, b, c] = [await user("lena"), await user("moritz"), await user("nora")];
  const org = (await a("POST", "/orgs", { name: "Reparaturcafe" })).body[0];
  assert.equal(org.profile_id, null, "ohne Profil: Oberfläche empfiehlt eines");
  await b("POST", "/orgs/join", { invite: org.invite });
  const put = (u: User, body: string) => u("PUT", `/orgs/${org.id}/profile`, { body });
  assert.equal((await put(c, "fremd")).status, 403);
  const id = (await put(a, "Wir reparieren Toaster")).body[0].profile_id;
  assert.equal((await put(b, "Wir reparieren Radios")).body[0].profile_id, id, "Mitglied bearbeitet dasselbe Profil");
  const e = (await c("GET", "/entries?q=radios")).body[0];
  assert.equal(e.id, id); assert.equal(e.author, "Reparaturcafe (Selbstauskunft)"); assert.equal(e.editable, false);
  await a("DELETE", "/me");
  assert.equal((await c("GET", `/entries/${id}`)).status, 200, "bleibt, solange es Mitglieder gibt");
  assert.equal((await c("DELETE", `/orgs/${org.id}/profile`)).status, 403);
  await b("DELETE", `/orgs/${org.id}/membership`);
  assert.equal((await c("GET", `/entries/${id}`)).status, 404, "verschwindet mit der Organisation");
});

test("Suche: Teilwörter, kurze Begriffe und Sonderzeichen", async () => {
  const u = await user("hanna");
  await u("POST", "/entries", { title: "Einsatz von KI im Verein", body: "Notizen", scope: "user" });
  assert.equal((await u("GET", "/entries?q=KI")).body.length, 1);
  assert.equal((await u("GET", `/entries?q=${encodeURIComponent('insat" OR * (')}`)).body.length, 1);
});

test("Konto löschen und Anmeldung", async () => {
  const u = await user("ida");
  await u("POST", "/entries", { title: "Geheim", body: "x", scope: "user" });
  assert.equal((await call("POST", "/login", {}, { name: "ida", password: "falsch" })).status, 401);
  assert.equal((await call("POST", "/login", {}, { name: "Ida", password: "sehr-geheim-123" })).status, 200);
  assert.equal((await u("DELETE", "/me")).status, 204);
  assert.equal((await u("GET", "/me")).status, 401);
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries WHERE title = 'Geheim'").get()!.n, 0);
});
