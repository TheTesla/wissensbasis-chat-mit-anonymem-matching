import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomBytes } from "node:crypto";
import { startMock } from "./mock.ts";

const linkedin: { url: string; headers: Headers; body: string }[] = [];
let base = "", server: Server, mock: Awaited<ReturnType<typeof startMock>>, db: ReturnType<typeof import("../src/db.ts").openDb>;
before(async () => {
  mock = await startMock();
  Object.assign(process.env, { REGISTER_LIMIT: "100", MODERATORS: "Mona", PUBLIC_URL: "https://wissen.example/", LINKEDIN_CLIENT_ID: "cid", LINKEDIN_CLIENT_SECRET: "geheim" });
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.includes("linkedin.com")) return real(url, init);
    linkedin.push({ url: u, headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    if (u.endsWith("/accessToken")) return Response.json({ access_token: "li-token", expires_in: 5000 });
    if (u.endsWith("/userinfo")) return Response.json({ sub: "abc-1", name: "Erika" });
    if (new Headers(init?.headers).get("authorization") !== "Bearer li-token") return new Response("", { status: 401 });
    return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:7" } });
  };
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
// Dieselbe Datei wie im Browser; deutet Fehler im Zusammenspiel mit src/e2e.ts an.
const e2e = await import(new URL("../public/e2e.js", import.meta.url).href);
/** Beide stimmen zu und tauschen öffentliche Schlüssel aus. */
async function agree(id: string, a: string, b: string) {
  const [pa, pb] = [await e2e.newPair(), await e2e.newPair()];
  for (const [k, p] of [[a, pa], [b, pb]]) assert.equal((await anon(k, "POST", `/matches/${id}/decision`, { ok: true, pub: p.pub })).status, 200);
  return { pa, pb, a: await e2e.session(id, pa, pb.pub), b: await e2e.session(id, pb, pa.pub) };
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
  assert.deepEqual(await list(sk), { id: m.body.id, topic: "Hobbyimkerei", listing: null, dialog: false, role: "seeker", matched: false, mine: null, other: null, pub: null, peer: null });
  const path = `/matches/${m.body.id}`;
  await anon(gk, "POST", `${path}/decision`, { ok: false });
  assert.deepEqual((await list(sk)).other, null, "Ablehnung bleibt verborgen");
  assert.equal((await anon(gk, "POST", `${path}/decision`, { ok: true })).status, 400, "Zustimmung nur mit Schlüssel");
  const early = await e2e.newPair(), sealed = await (await e2e.session(m.body.id, early, early.pub)).seal("Hallo");
  await anon(gk, "POST", `${path}/decision`, { ok: true, pub: early.pub });
  assert.equal((await list(sk)).peer, null, "Schlüssel verrät die Zustimmung nicht");
  assert.equal((await anon(gk, "POST", `${path}/messages`, { body: sealed })).status, 403);
  const x = await agree(m.body.id, gk, sk), c = { pa: x.pb, pb: x.pa, a: x.b, b: x.a };
  await anon(gk, "POST", `${path}/decision`, { ok: true, pub: early.pub });
  assert.equal((await list(sk)).peer, c.pb.pub, "nach dem Match unveränderlich"); assert.equal((await list(gk)).peer, c.pa.pub);
  assert.equal((await list(sk)).other, "Wabe"); assert.equal((await list(gk)).other, "Biene");
  assert.equal((await anon(gk, "POST", `${path}/messages`, { body: "Hallo" })).status, 400, "Klartext wird abgelehnt");
  const long = "ß€😀".repeat(1000);
  for (const t of ["Hallo", long]) assert.equal((await anon(gk, "POST", `${path}/messages`, { body: await c.b.seal(t) })).status, 201);
  assert.ok(!JSON.stringify(db.prepare("SELECT body FROM messages").all()).includes("Hallo"));
  const got = (await anon(sk, "GET", `${path}/messages`)).body;
  assert.equal(await c.a.open(got[0].body, got[0].mine), "Hallo"); assert.equal(got[0].mine, false);
  assert.equal(await c.a.open(got[1].body, false), long);
  assert.equal(await c.b.open(got[0].body, true), "Hallo", "eigene Nachrichten bleiben lesbar");
  await assert.rejects(c.a.open(got[0].body, true), "falscher Absender"); await assert.rejects(c.a.open(got[0].body.slice(0, -4) + "AAAA", false), "verändert");
  await assert.rejects((await e2e.session("anderer", c.pa, c.pb.pub)).open(got[0].body, false), "anderer Kontakt");
  assert.equal(await e2e.safetyCode(c.pa.pub, c.pb.pub), await e2e.safetyCode(c.pb.pub, c.pa.pub));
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

test("LinkedIn-App: vorschlagen, entwerfen, nur nach Freigabe veröffentlichen", async () => {
  const u = await user("otto");
  assert.ok(!(await chat(u, "Heute habe ich gelernt zu reparieren")).some((e) => e.event === "proposal"), "nicht installiert: kein Vorschlag");
  const of = async (t: string) => (await chat(u, t, { apps: ["linkedin", "gibtsnicht"] })).find((e) => e.event === "proposal")!.data;
  assert.equal((await of("Heute habe ich gelernt zu reparieren")).kind, "post");
  const draft = await of("Ja, formuliere bitte einen Post");
  assert.equal(draft.kind, "draft"); assert.equal(linkedin.length, 0, "ohne Freigabe kein Kontakt zu LinkedIn");
  assert.ok(!mock.requests.at(-1)!.tools!.some((t) => /publish/.test(t.name)));

  const url = new URL((await u("POST", "/apps/linkedin/authorize", { state: "a".repeat(64) })).body.url);
  assert.equal(url.searchParams.get("redirect_uri"), "https://wissen.example/apps/linkedin/callback");
  const con = (await u("POST", "/apps/linkedin/connect", { code: "c" })).body;
  assert.equal(con.author, "urn:li:person:abc-1");
  const pub = await u("POST", "/apps/linkedin/publish", { token: con.token, author: con.author, text: draft.text + " (a_b)" });
  assert.equal(pub.body.url, "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A7");
  const sent = JSON.parse(linkedin.at(-1)!.body);
  assert.match(sent.commentary, /\{hashtag\|\\#\|OpenSource\} \\\(a\\_b\\\)$/);
  const expired = await u("POST", "/apps/linkedin/publish", { token: "alt", author: con.author, text: "x" });
  assert.equal(expired.status, 502, "kein 401, sonst würde der Nutzer hier abgemeldet"); assert.match(expired.body.error, /neu verbinden/);
  const all = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").all().map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all(), (_k, v) => v instanceof Uint8Array ? "" : v)).join();
  assert.doesNotMatch(all, /li-token|abc-1|Erika/, "Zugang wird nicht gespeichert");
});

test("Melden und Moderation", async () => {
  const [mod, u] = [await user("Mona"), await user("paul")];
  assert.equal((await mod("GET", "/me")).body.moderator, true);
  assert.equal((await u("GET", "/moderation/reports")).status, 403);
  const mk = async (scope: string) => (await mod("POST", "/entries", { title: `Unfug ${scope}`, body: "falsch", scope })).body.id;
  const [pub, priv] = [await mk("public"), await mk("user")];
  assert.equal((await u("POST", `/entries/${pub}/report`, { reason: "stimmt nicht" })).status, 201);
  assert.equal((await u("POST", `/entries/${priv}/report`, { reason: "x" })).status, 404);
  const [r] = (await mod("GET", "/moderation/reports")).body;
  assert.equal(r.reason, "stimmt nicht"); assert.ok(!JSON.stringify(r).includes("paul"));
  await mod("POST", `/moderation/reports/${r.id}`, { remove: true });
  assert.equal((await u("GET", `/entries/${pub}`)).status, 404);
  assert.equal((await mod("GET", "/moderation/reports")).body.length, 0);

  // Entfernte Rechercheartikel kommen nicht automatisch wieder.
  db.exec("DELETE FROM entries WHERE id IN (SELECT entry_id FROM research)");
  const ask = () => chat(u, "Welcher 3D-Drucker ist gut?", { research: true });
  const id = (await ask()).find((e) => e.event === "published")!.data.id;
  await u("POST", `/entries/${id}/report`, { reason: "falsch" });
  await mod("POST", `/moderation/reports/${(await mod("GET", "/moderation/reports")).body[0].id}`, { remove: true });
  assert.ok(!(await ask()).some((e) => e.event === "published"));

  // Kontakt-Chat: Verlauf wird erst durch die Meldung sichtbar.
  const [sk, gk] = [key(), key()];
  const seek = (await anon(sk, "POST", "/seeks", { ticket: await ticket(u), topic: "Segelfliegen", description: "Suche Leute", alias: "S" })).body.id;
  const hit = (await chat(u, "Ich mag Segelfliegen", { contacts: true })).find((e) => e.event === "contact")!.data;
  const m = (await anon(gk, "POST", "/matches", { seek_id: seek, ticket: hit.ticket, alias: "G" })).body.id;
  const c = await agree(m, sk, gk);
  for (const t of ["Beleidigung", "Privates"]) await anon(gk, "POST", `/matches/${m}/messages`, { body: await c.b.seal(t) });
  const [bad, other] = (await anon(sk, "GET", `/matches/${m}/messages`)).body;
  assert.equal((await anon(key(), "POST", `/matches/${m}/report`, { reason: "x" })).status, 404);
  await anon(sk, "POST", `/matches/${m}/report`, { reason: "nur so" });
  const plain = (await mod("GET", "/moderation/reports")).body[0];
  assert.equal(plain.excerpt, "Ohne Chatverlauf gemeldet."); await mod("POST", `/moderation/reports/${plain.id}`, { remove: false });
  const shown = await c.a.reveal(bad.body, false);
  await anon(sk, "POST", `/matches/${m}/report`, { reason: "beleidigt mich", keys: [{ n: bad.n, key: shown }, { n: other.n, key: shown }] });
  const mr = (await mod("GET", "/moderation/reports")).body[0];
  assert.equal(mr.excerpt, "Gemeldete Person: Beleidigung\nGemeldete Person: [nicht lesbar]", "ein Schlüssel öffnet nur seine Nachricht");
  await mod("POST", `/moderation/reports/${mr.id}`, { remove: true });
  assert.equal((await anon(gk, "GET", "/matches")).body.length, 0);
});

test("Begegnung: Veranstaltungen nur nach Freigabe, Dialog ohne Freitext", async () => {
  const [org, u] = [await user("quirin"), await user("rosa")];
  const mod = await (async () => { const r = await call("POST", "/login", {}, { name: "Mona", password: "sehr-geheim-123" }); return (m: string, p: string, b?: unknown) => call(m, p, { authorization: `Bearer ${r.body.token}` }, b); })();
  const o = (await org("POST", "/orgs", { name: "Kulturverein" })).body[0].id;
  const day = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const add = (who: User, extra = {}) => who("POST", `/orgs/${o}/events`, { title: "Klezmerabend", body: "Konzert", app: "begegnung", day, time: "19:30", place: "Dresden", ...extra });
  assert.equal((await add(org)).status, 400, "erst Profil");
  await org("PUT", `/orgs/${o}/profile`, { body: "Wir machen Musik" });
  assert.equal((await add(u)).status, 403);
  assert.equal((await add(org, { url: "javascript:alert(1)" })).status, 400);
  assert.equal((await add(org, { day: "2020-01-01" })).status, 400);
  assert.equal((await add(org)).status, 201);
  const ask = async (apps: string[]) => (await chat(u, "Ich mag Klezmer", { apps })).find((e) => e.event === "proposal")?.data;
  assert.equal((await u("GET", "/events?app=begegnung")).body.events.length, 0);
  assert.equal(await ask(["begegnung"]), undefined, "nicht freigegeben: kein Vorschlag");
  assert.equal((await u("GET", "/moderation/events")).status, 403);
  const id = (await mod("GET", "/moderation/events")).body[0].id;
  await mod("POST", `/moderation/events/${id}`, { approve: true });
  assert.equal(await ask([]), undefined, "App nicht installiert: kein Vorschlag");
  assert.equal((await ask(["begegnung"])).title, "Klezmerabend");
  assert.equal((await u("DELETE", `/events/${id}`)).status, 403);
  assert.equal((await org("DELETE", `/events/${id}`)).status, 204);

  const sk = key(), gk = key();
  assert.equal((await anon(sk, "POST", "/dialogs", { ticket: await ticket(org), app: "begegnung", topics: ["Ich bin …"], alias: "A" })).status, 400);
  assert.equal((await anon(sk, "POST", "/dialogs", { ticket: await ticket(org), app: "begegnung", topics: ["Musik"], alias: "A" })).status, 201);
  const d = (await u("GET", "/dialogs?app=begegnung")).body.dialogs[0];
  assert.deepEqual(Object.keys(d).sort(), ["id", "ticket", "title"]); assert.equal(d.title, "Begegnung & Vielfalt: Musik");
  const seen = async (apps: string[]) => (await chat(u, "Erzähl etwas über Musik", { contacts: true, apps })).some((e) => e.event === "contact");
  assert.equal(await seen([]), false); assert.equal(await seen(["begegnung"]), true);
  assert.equal((await anon(gk, "POST", "/matches", { seek_id: d.id, ticket: d.ticket, alias: "B" })).status, 201);
  assert.equal((await anon(sk, "GET", "/matches")).body[0].other, null);
});

test("Auswertung passt nur die Zurückhaltung an, in Grenzen und nachvollziehbar", async () => {
  const { BATCH, rateSuggestion, wilson } = await import("../src/evaluation.ts");
  const [low, high] = wilson(15, 30); assert.ok(low > 0.33 && low < 0.34 && high > 0.66 && high < 0.67);
  const u = await user("sven");
  const token = (await call("POST", "/login", {}, { name: "Mona", password: "sehr-geheim-123" })).body.token;
  const mod = (m: string, p: string, b?: unknown) => call(m, p, { authorization: `Bearer ${token}` }, b);
  const ev = async () => (await u("GET", "/evaluation?app=begegnung")).body;
  const round = (yes: number) => { for (let i = 0; i < BATCH; i++) rateSuggestion(db, "begegnung", i < yes); };

  for (const helpful of [true, false, true]) assert.equal((await u("POST", "/evaluation/feedback", { app: "begegnung", helpful })).status, 201);
  assert.equal((await u("POST", "/evaluation/feedback", { app: "begegnung", helpful: true })).status, 429, "wenige Stimmen je Konto");
  assert.equal((await ev()).suggestions, null, "kleine Zahlen bleiben verborgen");
  assert.equal((await ev()).level, 2);

  assert.equal((await u("POST", "/moderation/level", { app: "begegnung", level: 1, locked: true })).status, 403);
  await mod("POST", "/moderation/level", { app: "begegnung", level: 2, locked: false });
  round(17); assert.equal((await ev()).level, 2, "unklares Ergebnis ändert nichts");
  round(27); assert.equal((await ev()).level, 3); round(30); assert.equal((await ev()).level, 3, "Obergrenze");
  for (let i = 0; i < 4; i++) round(2);
  const e = await ev();
  assert.equal(e.level, 1, "schaltet Vorschläge nie ganz ab"); assert.match(e.log[0].reason, /2 von 30/); assert.equal(typeof e.suggestions.positive, "number");
  await chat(u, "Hallo", { apps: ["begegnung"] });
  assert.match(mock.requests.at(-1)!.system, /genau das Thema trifft/);
  await mod("POST", "/moderation/level", { app: "begegnung", level: 2, locked: true });
  round(30); assert.equal((await ev()).level, 2, "festgehalten");

  const [sk, gk] = [key(), key()];
  await anon(sk, "POST", "/dialogs", { ticket: await ticket(u), app: "begegnung", topics: ["Sprachen"], alias: "A" });
  const d = (await u("GET", "/dialogs?app=begegnung")).body.dialogs.find((x: { title: string }) => x.title === "Begegnung & Vielfalt: Sprachen");
  const m = (await anon(gk, "POST", "/matches", { seek_id: d.id, ticket: d.ticket, alias: "B" })).body.id;
  const rate = (k: string) => anon(k, "POST", `/matches/${m}/rating`, { rating: "good" });
  assert.equal((await rate(gk)).status, 403, "erst nach dem Match");
  await agree(m, sk, gk);
  assert.equal((await rate(gk)).status, 201); assert.equal((await rate(gk)).status, 409); assert.equal((await rate(sk)).status, 201);
});

test("Queer verbunden: getrennt von anderen Apps, nirgends gespeichert, wer sie nutzt", async () => {
  const u = await user("toni"), sk = key();
  assert.equal((await anon(sk, "POST", "/dialogs", { app: "queer", ticket: await ticket(u), topics: ["Musik"], alias: "A" })).status, 400, "nur eigene Themen");
  assert.equal((await anon(sk, "POST", "/dialogs", { app: "queer", ticket: await ticket(u), topics: ["Coming-out", "Gruppe gründen"], alias: "A" })).status, 201);
  assert.ok(!JSON.stringify((await u("GET", "/dialogs?app=begegnung")).body).includes("Coming-out"));
  assert.equal((await u("GET", "/dialogs?app=queer")).body.dialogs.length, 1);
  const seen = async (apps: string[]) => (await chat(u, "Erzähl etwas über Coming-out", { contacts: true, apps })).some((e) => e.event === "contact");
  assert.equal(await seen(["begegnung"]), false, "ohne die App bleibt das Gesuch unsichtbar"); assert.equal(await seen(["queer"]), true);
  assert.match(mock.requests.at(-1)!.system, /Dränge nie zu einem Coming-out/);
  assert.equal((await u("GET", "/evaluation?app=queer")).body.level, 2, "Auswertung je App getrennt");
  const id = db.prepare("SELECT id FROM users WHERE name = 'toni'").get()!.id as string;
  for (const t of ["seeks", "dialog_seeks", "metrics", "app_state"]) assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all()).includes(id));
});

test("Weitergeben: Angebot und Gesuch finden sich anonym in derselben Region", async () => {
  const u = await user("ulf"), day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const list = async (k: string, kind: string, title: string, extra = {}) =>
    (await anon(k, "POST", "/listings", { ticket: await ticket(u), kind, title, keywords: "", region: "01", until: day(5), alias: "X", ...extra }));
  const [o1, o2, o3, w1, w2] = [key(), key(), key(), key(), key()];
  await list(o1, "offer", "Bohrmaschine", { keywords: "Schlagbohrer Werkzeug" });
  await list(o2, "offer", "Bohrmaschine", { region: "80" });
  await list(o3, "offer", "Hammer", { keywords: "Werkzeug" });
  assert.equal((await list(key(), "offer", "x", { until: "2020-01-01" })).status, 400);
  await list(w1, "want", "Schlagbohrer", { keywords: "Werkzeug" });
  const of = async (k: string) => (await anon(k, "GET", "/matches")).body;
  assert.equal((await of(w1)).length, 1, "andere Region und bloß gleicher Oberbegriff zählen nicht");
  assert.equal((await of(w1))[0].topic, "Bohrmaschine"); assert.equal((await of(w1))[0].listing, "offer");
  assert.equal((await of(o1))[0].topic, "Schlagbohrer"); assert.equal((await of(o1))[0].listing, "want");
  assert.equal((await of(o2)).length, 0);
  const mine = (await anon(w1, "GET", "/matches")).body[0];
  const seekId = db.prepare("SELECT s.id FROM seeks s JOIN matches m ON m.guest_hash = s.key_hash WHERE m.id = ?").get(mine.id)!.id;
  await anon(w1, "DELETE", `/seeks/${seekId}`);
  assert.equal((await of(o1)).length, 0, "Zurückgezogenes verschwindet auch bei der Gegenseite");
  await list(w2, "want", "Hammer"); db.exec("UPDATE listings SET until = '2020-01-01' WHERE seek_id IN (SELECT id FROM seeks WHERE title = 'Hammer')");
  assert.equal((await of(w2)).length, 0, "Abgelaufenes verschwindet");
  assert.ok(!(await chat(u, "Ich habe eine Bohrmaschine", { contacts: true })).some((e) => e.event === "contact"), "keine Vermischung mit Kontaktgesuchen");
  const inventory = { region: "01", items: [{ id: "1", name: "Leiter", status: "behalten" }], plans: [] };
  const item = (await chat(u, "Ich brauche keine Bohrmaschine mehr", { apps: ["weitergeben"], inventory })).find((e) => e.event === "proposal")!.data;
  assert.equal(item.kind, "item"); assert.equal(item.status, "abzugeben"); assert.match(mock.requests.at(-1)!.system, /Leiter/);
  await chat(u, "Ich brauche keine Bohrmaschine mehr", { inventory }); assert.doesNotMatch(mock.requests.at(-1)!.system, /Leiter/, "ohne App geht das Inventar nicht an Claude");
});

test("Übriges Essen: geprüfte Stellen, nachvollziehbar priorisiert", async () => {
  const token = (await call("POST", "/login", {}, { name: "Mona", password: "sehr-geheim-123" })).body.token;
  const mod = (m: string, p: string, b?: unknown) => call(m, p, { authorization: `Bearer ${token}` }, b);
  const u = await user("vera");
  const taker = async (name: string, extra = {}) => {
    const id = (await u("POST", "/orgs", { name })).body.find((o: { name: string }) => o.name === name).id;
    await u("PUT", `/orgs/${id}/profile`, { body: "Wir retten Essen" });
    assert.equal((await u("PUT", `/orgs/${id}/food`, { region: "01", grp: 1, days: "0123456", cooling: true, portions: 100, contact: "info@example.org", note: "", ...extra })).status, 204);
    return id;
  };
  const day = new Date(Date.now() + 7 * 864e5), closed = String((day.getUTCDay() + 1) % 7);
  await taker("Foodsharing"); const tafel = await taker("Tafel", { grp: 0, portions: 30 });
  await taker("Ohne Kühlung", { cooling: false }); await taker("Anderswo", { region: "80" }); await taker("Geschlossen", { days: closed });
  const ask = async (cooling = true) => (await u("POST", "/food/recommend", { region: "01", day: day.toISOString().slice(0, 10), portions: 50, cooling })).body;
  assert.equal((await ask()).length, 0, "erst nach Freigabe");
  assert.equal((await u("GET", "/moderation/food")).status, 403);
  for (const t of (await mod("GET", "/moderation/food")).body) await mod("POST", `/moderation/food/${t.org_id}`, { approve: true });
  const rows = await ask();
  assert.deepEqual(rows.map((r: { org: string }) => r.org), ["Tafel", "Foodsharing"], "Menschen in Not zuerst");
  assert.ok(rows[0].reasons.includes("Versorgt Menschen in Not") && rows[0].reasons.includes("nimmt bis zu 30 Portionen"));
  assert.equal((await ask(false)).length, 3);
  await u("PUT", `/orgs/${tafel}/food`, { region: "01", grp: 0, days: "0123456", cooling: true, portions: 30, contact: "anders@example.org", note: "" });
  assert.ok(!(await ask()).some((r: { org: string }) => r.org === "Tafel"), "Änderung wird neu geprüft");
});

test("Interesse an übrigem Essen: für alle, Angewiesene zuerst, ohne es zu verraten", async () => {
  const u = [await user("willi"), await user("xenia")], until = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
  const add = async (k: string, kind: string, title: string, i: number, urgent = false) =>
    assert.equal((await anon(k, "POST", "/listings", { ticket: await ticket(u[i % 2]), kind, title, keywords: "Lebensmittel", region: "55", until, alias: "X", urgent })).status, 201);
  const keys = Array.from({ length: 22 }, key), org = key();
  for (const [i, k] of keys.entries()) await add(k, "want", "Übriges Essen", i, i === 21);
  await add(org, "offer", "Übriges Essen am Samstag, etwa 40 Portionen", 0);
  const rows = (await anon(org, "GET", "/matches")).body;
  assert.equal(rows.length, 20, "mehr als bei Gegenständen, aber begrenzt");
  assert.ok(!JSON.stringify(rows).includes("urgent"));
  assert.equal((await anon(keys[21], "GET", "/matches")).body.length, 1, "Angewiesene werden zuerst berücksichtigt");
});

test("Menschen statt Fronten: Abgleich über Grenzen, geprüfte Lage, Übersetzung", async () => {
  const token = (await call("POST", "/login", {}, { name: "Mona", password: "sehr-geheim-123" })).body.token;
  const mod = (m: string, p: string, b?: unknown) => call(m, p, { authorization: `Bearer ${token}` }, b);
  const u = await user("yara");
  const seek = async (home: string | undefined, wish = "") => { const k = key(); return { k, status: (await anon(k, "POST", "/dialogs", { app: "frieden", ticket: await ticket(u), topics: ["Sport"], alias: "X", home, wish })).status }; };
  const of = async (k: string) => (await anon(k, "GET", "/matches")).body;
  assert.equal((await seek(undefined)).status, 400); assert.equal((await seek("NR", "NR")).status, 400);

  assert.equal((await u("GET", "/tensions")).body.tensions.length, 0);
  for (let i = 0; i < 50 && !(await mod("GET", "/moderation/tensions")).body.drafts.length; i++) await new Promise((r) => setTimeout(r, 20));
  const { drafts } = (await mod("GET", "/moderation/tensions")).body;
  assert.deepEqual(drafts.map((d: { a: string; b: string }) => d.a + d.b), ["NRTV"], "ohne echte Quelle oder gültiges Land verworfen");
  assert.equal((await u("GET", "/tensions")).body.tensions.length, 0, "Entwurf nicht öffentlich"); assert.equal((await u("POST", "/moderation/tensions/NR/TV", { approve: true })).status, 403);
  assert.equal((await mod("POST", "/moderation/tensions/NR/TV", { approve: true })).status, 204);
  assert.equal((await u("GET", "/tensions")).body.tensions[0].label, "bewaffneter Konflikt");

  const others = []; for (const c of ["FJ", "WS", "TO", "VU", "KI", "NR"]) others.push(await seek(c));
  const closed = await seek("PW", "FJ"), same = await seek("TV", "FM");
  const before = (await of(others[5].k)).length;
  const me = await seek("TV");
  assert.equal((await of(me.k)).length, 5, "begrenzt"); assert.equal((await of(others[5].k)).length, before + 1, "Spannungsgebiet hat Vorrang");
  assert.ok(!(await of(closed.k)).some((m: { topic: string }) => m.topic.startsWith("Tuvalu"))); assert.equal((await of(same.k)).length, 0);
  const m = (await of(me.k)).find((x: { topic: string }) => x.topic.startsWith("Nauru"));
  assert.equal((await of(others[5].k)).find((x: { id: string }) => x.id === m.id).topic, "Tuvalu sucht andere Länder: Sport", "beide sehen das Gesuch der anderen Seite");
  const tr = (k: string) => anon(k, "POST", `/matches/${m.id}/translate`, { text: "Hallo", lang: "uk" });
  assert.equal((await tr(me.k)).status, 403, "erst nach Match");
  await agree(m.id, me.k, others[5].k);
  assert.equal((await tr(me.k)).body.text, "Übersetzt: Hallo"); assert.match(mock.requests.at(-1)!.system, /Ukrainisch/);
  assert.equal((await tr(key())).status, 404, "nur für Beteiligte");
});

const { videoAvailable } = await import("../src/video.ts");
test("3D-Video: Vorschau für Claude, Video für den Nutzer, nur Formeln", { skip: !videoAvailable() && "Renderer nicht gebaut (npm run build:renderer)" }, async (t) => {
  // Eigenes Verzeichnis, damit andere laufende Server das Ergebnis nicht verfälschen.
  const { mkdtempSync, readdirSync, rmSync } = await import("node:fs"), dir = mkdtempSync("/tmp/wissen-test-"), before = process.env.TMPDIR;
  process.env.TMPDIR = dir; t.after(() => { if (before) process.env.TMPDIR = before; else delete process.env.TMPDIR; });
  const u = await user("zoe");
  assert.ok((await u("GET", "/apps")).body.find((a: { id: string }) => a.id === "video").available);
  const from = mock.requests.length;
  const card = (await chat(u, "Zeig ein kaputtes Zahnrad", { apps: ["video"] })).find((e) => e.event === "proposal")!.data;
  assert.equal(card.kind, "video");
  const results = mock.requests.slice(from).flatMap((r) => r.messages).flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "tool_result");
  assert.ok(results.some((b) => String(b.content).includes("material: Wert erwartet")), "Claude erfährt den Fehler");
  const images = results.find((b) => Array.isArray(b.content))!.content as { source: { data: string } }[];
  assert.equal(images.length, 2); assert.ok(images[0].source.data.startsWith("iVBOR"), "PNG");
  assert.ok(!(await chat(u, "Zeig ein Zahnrad")).some((e) => e.event === "proposal"), "nur mit App");

  const { token } = (await call("POST", "/login", {}, { name: "zoe", password: "sehr-geheim-123" })).body;
  const post = (scene: unknown, format = "mp4") => fetch(`${base}/video`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ scene, format }) });
  const ok = await post(card.scene);
  assert.equal(ok.status, 200); assert.equal(ok.headers.get("content-type"), "video/mp4");
  assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(4, 8).toString(), "ftyp");
  for (const material of ["process.exit()", "import os", "0"]) assert.equal((await post({ ...card.scene, material })).status, 400);
  assert.equal((await post(card.scene, "../x")).status, 400); assert.equal((await post({ ...card.scene, duration: 1000 })).status, 400);
  assert.equal((await call("POST", "/video", {}, { scene: card.scene, format: "mp4" })).status, 401);
  const stl = (scene: unknown, at: number) => fetch(`${base}/stl`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ scene, at }) });
  const cube = { ...card.scene, lets: [], material: "max(abs(x),abs(y),abs(z)) < 5 + 10*t ? (x>0 ? 1 : 2) : 0" }, s = await stl(cube, 0.3);
  const info = JSON.parse(s.headers.get("x-model-info")!), file = Buffer.from(await s.arrayBuffer());
  assert.ok(info.watertight); assert.ok(info.size.every((v: number) => Math.abs(v - 16) < 0.01), "Maße zum gewählten Zeitpunkt"); assert.ok(Math.abs(info.volume / 4096 - 1) < 0.001);
  assert.equal(file.length, 84 + 50 * file.readUInt32LE(80), "gültige STL-Datei");
  assert.equal((await stl(cube, 5)).status, 400);
  assert.deepEqual(readdirSync(dir), [], "nichts bleibt liegen"); rmSync(dir, { recursive: true });
});

test("Galerie: anonym veröffentlichen, ansehen, melden, löschen", { skip: !videoAvailable() }, async () => {
  const u = await user("abel"), k = key(), k2 = key();
  const scene = { lets: [], material: "hypot(x,y,z)<9", extent: 12, duration: 0.2, camera: { distance: "40", azimuth: "0", elevation: "20" }, colors: [], geheim: "abel war hier" };
  const post = async (kk: string, extra = {}) => anon(kk, "POST", "/models", { ticket: await ticket(u), title: "Kugel", description: "Rollt gut", scene, free: true, ...extra });
  assert.equal((await post(k, { free: false })).status, 400); assert.equal((await post(k, { scene: { ...scene, material: "foo" } })).status, 400);
  assert.equal((await anon(k, "POST", "/models", { ticket: "x.1.y.00", title: "a", description: "", scene, free: true })).status, 403);
  const { id } = (await post(k)).body, second = (await post(k2, { title: "Zweite" })).body.id;
  const row = db.prepare("SELECT * FROM models WHERE id = ?").get(id)!;
  assert.ok(!JSON.stringify(row).includes("abel"), "nur bekannte Felder, kein Bezug zum Konto");
  const list = (await u("GET", "/gallery")).body;
  assert.deepEqual(list.map((m: { title: string }) => m.title), ["Zweite", "Kugel"]); assert.ok(list[0].image.startsWith("iVBOR"));
  assert.equal((await u("GET", `/gallery?before=${list[0].n}`)).body.length, 1); assert.equal((await u("GET", "/gallery?q=rollt")).body.length, 2); assert.equal((await u("GET", "/gallery?q=%25")).body.length, 0);
  assert.equal((await call("GET", "/gallery", {})).status, 401);
  const views = await Promise.all([1, 2].map(() => u("GET", `/gallery/${id}/video?format=mp4`)));
  assert.ok(views.every((v) => v.status === 200 && v.text.slice(4, 8) === "ftyp")); assert.equal(db.prepare("SELECT count(*) AS n FROM model_videos").get()!.n, 1, "nur einmal gerendert");
  assert.equal((await anon(k2, "DELETE", `/models/${id}`)).status, 404); assert.equal((await anon(k, "DELETE", `/models/${id}`)).status, 204);
  assert.equal(db.prepare("SELECT count(*) AS n FROM model_videos").get()!.n, 0); assert.equal((await u("GET", `/gallery/${id}`)).status, 404);
  assert.equal((await u("POST", `/gallery/${second}/report`, { reason: "gefährlich" })).status, 201);
  const token = (await call("POST", "/login", {}, { name: "Mona", password: "sehr-geheim-123" })).body.token, mod = (m: string, p: string, b?: unknown) => call(m, p, { authorization: `Bearer ${token}` }, b);
  const r = (await mod("GET", "/moderation/reports")).body.find((x: { kind: string }) => x.kind === "model");
  await mod("POST", `/moderation/reports/${r.id}`, { remove: true }); assert.equal((await u("GET", "/gallery")).body.length, 0);
});

test("Ältere Datenbank wird ergänzt", async () => {
  const { openDb } = await import("../src/db.ts"), { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "wissen-")), file = join(dir, "alt.db");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE dialog_seeks (seek_id TEXT PRIMARY KEY); INSERT INTO dialog_seeks VALUES ('alt'); CREATE TABLE reports (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('entry','seek','match')), ref_id TEXT NOT NULL, reason TEXT NOT NULL, title TEXT NOT NULL, excerpt TEXT NOT NULL, day TEXT NOT NULL); INSERT INTO reports VALUES ('r','entry','e','x','t','a','2026-01-01')"); old.close();
  const now = openDb(file);
  assert.equal(now.prepare("SELECT app FROM dialog_seeks").get()!.app, "begegnung");
  now.exec("INSERT INTO reports VALUES ('m','model','e','x','t','a','2026-01-01')"); assert.equal(now.prepare("SELECT count(*) AS n FROM reports").get()!.n, 2); now.close(); rmSync(dir, { recursive: true });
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
