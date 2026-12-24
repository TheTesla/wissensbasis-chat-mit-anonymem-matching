import { marked } from "/vendor/marked.js";
import DOMPurify from "/vendor/purify.js";
import * as store from "/store.js";
import * as e2e from "./e2e.js";

const $ = (s) => document.querySelector(s);
const TOKEN = "wissensnetz-token";
let me = null, view = "chat", convId = null, running = null, matches = [], catalog = [], wiki = { q: "", scope: "" };

// ---------- Hilfen ----------
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== "list" && k !== "form") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  return el;
}
let toastTimer;
function toast(msg) {
  $("#toast").textContent = msg; $("#toast").className = "on";
  clearTimeout(toastTimer); toastTimer = setTimeout(() => ($("#toast").className = ""), 4500);
}
/** Führt eine Aktion aus, sperrt so lange den Knopf und zeigt Fehler an. */
const act = (fn) => async (e) => {
  e?.preventDefault?.();
  const b = e?.submitter ?? e?.currentTarget;
  if (b) b.disabled = true;
  try { await fn(e); } catch (err) { toast(err.message); } finally { if (b) b.disabled = false; }
};
async function request(method, path, body, headers, signal) {
  let res;
  try {
    res = await fetch("/api" + path, { method, credentials: "omit", signal, body: body && JSON.stringify(body),
      headers: { ...(body && { "Content-Type": "application/json" }), ...headers } });
  } catch { throw new Error("Der Server ist nicht erreichbar."); }
  if (res.ok) return res;
  const err = Object.assign(new Error((await res.json().catch(() => ({}))).error ?? "Unbekannter Fehler."), { status: res.status });
  if (err.status === 401 && me && headers?.Authorization) signedOut();
  throw err;
}
const json = async (res) => (res.headers.get("content-type")?.includes("json") ? res.json() : null);
const auth = () => ({ Authorization: `Bearer ${localStorage.getItem(TOKEN)}` });
const api = async (method, path, body) => json(await request(method, path, body, auth()));
// Anonyme Aufrufe senden niemals die Anmeldung mit.
const anon = async (key, method, path, body) => json(await request(method, "/anon" + path, body, { "X-Anon-Key": key }));

function markdown(text) {
  const el = h("div", { className: "md" });
  el.innerHTML = DOMPurify.sanitize(marked.parse(text, { breaks: true }), { FORBID_TAGS: ["style", "form", "input", "img"], FORBID_ATTR: ["style", "id", "class"] });
  el.querySelectorAll("a").forEach((a) => { a.target = "_blank"; a.rel = "noopener noreferrer"; });
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), nodes = [];
  while (walk.nextNode()) if (/\[\[.+?\]\]/.test(walk.currentNode.data) && !walk.currentNode.parentElement.closest("code,a")) nodes.push(walk.currentNode);
  for (const n of nodes) n.replaceWith(...n.data.split(/(\[\[.+?\]\])/).map((p) =>
    /^\[\[.+\]\]$/.test(p) ? h("button", { className: "link", onclick: act(() => openByTitle(p.slice(2, -2))) }, p.slice(2, -2)) : p));
  return el;
}
function dialog(title, ...body) {
  const d = $("#dialog");
  d.replaceChildren(h("header", {}, h("h2", {}, title), h("button", { className: "icon", "aria-label": "Schließen", onclick: () => d.close() }, "×")), ...body);
  if (!d.open) d.showModal();
  return d;
}
const closeDialog = () => $("#dialog").close();
const field = (label, input, hint) => h("label", { className: "field" }, h("span", {}, label), input, hint && h("small", {}, hint));
const toggle = (label, key) => h("label", { className: "toggle" },
  h("input", { type: "checkbox", checked: store.data.settings[key], onchange: (e) => { store.data.settings[key] = e.target.checked; store.save(); } }), label);
const SCOPES = { user: "Privat", org: "Organisation", public: "Öffentlich" };
const badge = (e) => h("span", { className: `badge ${e.scope}` }, e.scope === "org" ? me.orgs.find((o) => o.id === e.org_id)?.name ?? "Organisation" : SCOPES[e.scope]);

const SOURCE = "https://github.com/TheTesla/wissensbasis-chat-mit-anonymem-matching";
const sourceLink = () => h("small", { className: "source" }, h("a", { href: SOURCE, target: "_blank", rel: "noopener noreferrer" }, "Quellcode (AGPL)"));

// ---------- Anmeldung ----------
function signedOut() {
  running?.abort(); me = null; matches = []; convId = null; localStorage.removeItem(TOKEN); closeDialog(); renderLogin();
}
function renderLogin(register = false) {
  $("#app").replaceChildren(h("main", { className: "login" },
    h("img", { src: "/icon.svg", alt: "", width: 56 }), h("h1", {}, "Wissensnetz"),
    h("p", { className: "muted" }, "Chatten, Wissen sammeln, Gleichgesinnte finden. Dein Profil bleibt auf deinem Gerät."),
    h("form", { onsubmit: act(async (e) => {
      const f = new FormData(e.target);
      const res = await request("POST", register ? "/register" : "/login", { name: f.get("name"), password: f.get("password") });
      localStorage.setItem(TOKEN, (await res.json()).token);
      await start();
    }) },
      field("Benutzername", h("input", { name: "name", required: true, autocomplete: "username", minLength: 3, maxLength: 30 }), register && "Erscheint nur bei Einträgen, die du unter deinem Namen teilst."),
      field("Passwort", h("input", { name: "password", type: "password", required: true, minLength: register ? 10 : 1, autocomplete: register ? "new-password" : "current-password" }), register && "Mindestens 10 Zeichen"),
      h("button", { className: "primary" }, register ? "Konto anlegen" : "Anmelden")),
    h("button", { className: "link", onclick: () => renderLogin(!register) }, register ? "Ich habe schon ein Konto" : "Neues Konto anlegen"), sourceLink()));
}

// ---------- Rahmen ----------
const waiting = () => matches.filter((m) => m.mine === null || m.unread).length;
function go(v) { view = v; $("#app").classList.remove("menu"); render(); }
function sidebar() {
  const nav = (id, label, n) => h("button", { className: view === id || (id === "gallery" && view.startsWith("gallery:")) ? "nav on" : "nav", onclick: () => go(id) }, label, n ? h("b", { className: "count" }, String(n)) : null);
  return h("aside", {},
    h("div", { className: "brand" }, h("img", { src: "/icon.svg", alt: "", width: 28 }), "Wissensnetz"),
    h("button", { className: "primary", onclick: () => { convId = null; go("chat"); $("#input")?.focus(); } }, "Neuer Chat"),
    h("nav", {}, nav("wiki", "Wiki"), nav("contacts", "Kontakte", waiting()), nav("profile", "Mein Profil"), nav("orgs", "Organisationen"), nav("apps", "Apps"), communities().filter((a) => store.data.apps[a.id]).map((a) => nav(`events:${a.id}`, a.nav)), store.data.apps.video && nav("gallery", "Galerie"), store.data.apps.weitergeben && nav("inventory", "Inventar"), me.moderator && nav("reports", "Moderation")),
    h("h3", {}, "Verlauf"),
    h("div", { className: "convs" }, store.data.convs.map((c) => h("div", { className: view === "chat" && c.id === convId ? "conv on" : "conv" },
      h("button", { onclick: () => { convId = c.id; go("chat"); } }, c.title),
      h("button", { className: "icon", "aria-label": `Chat „${c.title}“ löschen`, onclick: () => {
        if (!confirm(`Chat „${c.title}“ löschen?`)) return;
        if (c.id === convId) { running?.abort(); convId = null; }
        store.data.convs = store.data.convs.filter((x) => x !== c); store.save(); render();
      } }, "×")))),
    h("div", { className: "who" }, h("span", {}, me.name), h("button", { className: "link", onclick: act(async () => { await api("POST", "/logout"); signedOut(); }) }, "Abmelden")),
    sourceLink());
}
function render() {
  if (!me) return renderLogin();
  const [page, arg] = view.split(":");
  $("#app").replaceChildren(sidebar(), h("main", { id: "main" },
    h("button", { className: "burger icon", "aria-label": "Menü", onclick: () => $("#app").classList.toggle("menu") }, "☰"),
    h("div", { id: "view", className: page })));
  ({ chat: viewChat, wiki: viewWiki, contacts: viewContacts, profile: viewProfile, orgs: viewOrgs, apps: viewApps, events: viewEvents, inventory: viewInventory, gallery: viewGallery, reports: viewReports })[page]($("#view"), arg);
}
const refreshSidebar = () => $("aside")?.replaceWith(sidebar());

// ---------- Chat ----------
const conv = () => store.data.convs.find((c) => c.id === convId);
function bubble(m) {
  return h("article", { className: m.role }, m.role === "assistant" ? (m.content ? markdown(m.content) : null) : h("p", {}, m.content),
    m.notice && h("p", { className: "notice" }, m.notice), (m.cards ?? []).map((c) => card(c)));
}
function viewChat(root) {
  const log = h("div", { id: "log" });
  const msgs = conv()?.messages ?? [];
  if (msgs.length) log.append(...msgs.map(bubble));
  else log.append(h("div", { className: "hello" }, h("h1", {}, `Hallo ${me.name}`), h("p", { className: "muted" }, "Frag etwas, oder lass Wissen aus dem Gespräch ins Wiki übernehmen."), me.orgs.map(profileTip), planTips()));
  const input = h("textarea", { id: "input", rows: 2, placeholder: "Nachricht schreiben", "aria-label": "Nachricht",
    onkeydown: (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } } });
  const form = h("form", { id: "composer", onsubmit: (e) => {
    e.preventDefault();
    if (running) return running.abort();
    const t = input.value.trim(); if (t) { input.value = ""; send(t); }
  } }, input, h("div", { className: "row" }, toggle("Profil verwenden", "profile"), toggle("Kontaktvorschläge", "contacts"), toggle("Webrecherche", "research"),
    h("button", { id: "send", className: "primary" }, running ? "Stopp" : "Senden")),
    h("small", { className: "muted" }, "Nachrichten und ein freigegebenes Profil werden zur Beantwortung an die Claude API gesendet. Verlauf und Profil speichert nur dieser Browser. Bei eingeschalteter Webrecherche erscheinen Ergebnisse zu allgemeinen Sachfragen automatisch und ohne Bezug zu dir in der öffentlichen Wissensbasis."));
  root.append(log, form);
  log.scrollTop = log.scrollHeight;
}
/** Karten sind für Claude sonst unsichtbar; ohne diese Notizen könnte es Entwürfe nicht überarbeiten. */
const forClaude = (m) => [m.content, ...(m.cards ?? []).map((k) => k.kind === "video" ? `<app-notiz>3D-Video „${k.title}“, Szene:\n${JSON.stringify(k.scene)}</app-notiz>` : k.kind === "draft" ? `<app-notiz>Entwurf (${k.app_id}${k.done ? ", " + k.done : ""}):\n${k.text}</app-notiz>`
  : k.kind === "post" ? `<app-notiz>Beitrag vorgeschlagen: ${k.topic}${k.done ? ` (${k.done})` : ""}</app-notiz>` : k.kind === "event" ? `<app-notiz>Veranstaltung vorgeschlagen: ${k.title}</app-notiz>` : "")].filter(Boolean).join("\n\n");
async function send(text) {
  let c = conv();
  if (!c) { c = { id: crypto.randomUUID(), title: text.slice(0, 60), messages: [] }; store.data.convs.unshift(c); convId = c.id; }
  c.messages.push({ role: "user", content: text });
  const history = c.messages.map((m) => ({ role: m.role, content: forClaude(m) })).filter((m) => m.content.trim());
  const reply = { role: "assistant", content: "", cards: [] };
  c.messages.push(reply);
  const abort = (running = new AbortController());
  let status = "Denkt nach", frame = 0;
  const paint = () => { frame = 0;
    if (view !== "chat" || convId !== c.id) return;
    const log = $("#log"), stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const el = bubble(reply); if (status) el.append(h("p", { className: "status" }, status));
    log.lastElementChild.replaceWith(el); if (stick) log.scrollTop = log.scrollHeight;
  };
  const soon = () => { frame ||= requestAnimationFrame(paint); };
  try {
    store.save(); render(); paint();
    const s = store.data.settings;
    const res = await request("POST", "/chat", { messages: history, contacts: s.contacts, research: s.research, apps: Object.keys(store.data.apps),
      ...(store.data.apps.weitergeben && { inventory: { region: s.region || null, items: store.data.inventory.slice(-500).map(({ id, name, status }) => ({ id, name, status })), plans: store.data.plans.slice(-50).map(({ id, title, day }) => ({ id, title, day })) } }), profile: s.profile ? store.data.profile.map((p) => p.text) : [] }, auth(), abort.signal);
    const on = {
      text: ({ t }) => { reply.content += t; status = ""; },
      status: ({ text }) => { status = text; },
      notice: ({ text }) => { reply.notice = text; },
      error: ({ text }) => { reply.notice = text; },
      proposal: (p) => {
        if (p.kind === "item") return void reply.cards.push(noteItem(p));
        if (p.kind === "plan") return void reply.cards.push(notePlan(p));
        if (p.kind === "event") { if (store.data.seenEvents.includes(p.event_id)) return; store.data.seenEvents.push(p.event_id); }
        reply.cards.push({ ...p, id: crypto.randomUUID() }); },
      published: (p) => { reply.cards.push({ kind: "published", entry: p.id, title: p.title, updated: p.updated, id: crypto.randomUUID() }); },
      contact: (p) => {
        // Nur der Browser weiß, welche Gesuche eigene sind; der Server kann das nicht filtern.
        if (store.data.keyring.some((k) => k.id === p.seek_id) || store.data.seenSeeks.includes(p.seek_id)) return;
        store.data.seenSeeks.push(p.seek_id);
        announce(p, reply, c).catch((e) => toast(e.message));
      },
      done: () => {},
    };
    let buf = "";
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    abort.signal.addEventListener("abort", () => reader.cancel().catch(() => {}));
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += value; let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const [ev, dat] = buf.slice(0, i).split("\n"); buf = buf.slice(i + 2);
        on[ev.slice(7)]?.(JSON.parse(dat.slice(6))); soon();
      }
    }
  } catch (e) { if (!abort.signal.aborted) reply.notice = e.message; }
  if (abort.signal.aborted) reply.notice = "Abgebrochen.";
  cancelAnimationFrame(frame); reply.content = reply.content.trim(); status = "";
  if (running === abort) running = null;
  if (!me) return;
  try { store.save(); } catch (e) { toast(e.message); }
  if (view === "chat" && convId === c.id) { paint(); $("#send").textContent = "Senden"; }
}
const alias = () => store.data.settings.alias || "Anonym";
/** Thema passt zu einem Gesuch: Treffer mit frischem Schlüssel anlegen, die andere Person wird dadurch informiert. */
async function announce(p, reply, c) {
  const key = store.newKey();
  const { id } = await anon(key, "POST", "/matches", { seek_id: p.seek_id, ticket: p.ticket, alias: alias() });
  store.data.keyring.push({ kind: "guest", id, key, label: p.topic });
  reply.cards.push({ kind: "contact", id: crypto.randomUUID(), match: id, seek: p.seek_id, topic: p.topic, description: p.description });
  store.save(); poll();
  if (view === "chat" && convId === c.id && !running) render();
}
function card(c) {
  const done = (label) => { c.done = label; store.save(); render(); };
  const box = (title, body, ...actions) => h("section", { className: "card" }, h("h4", {}, title), body,
    c.done ? h("p", { className: "muted" }, c.done) : h("div", { className: "row" }, actions, h("button", { onclick: () => done("Verworfen") }, "Verwerfen")));
  if (c.kind === "published") return h("p", { className: "muted" }, c.updated ? "In der Wissensbasis aktualisiert: " : "In der Wissensbasis veröffentlicht: ",
    h("button", { className: "link", onclick: act(() => openEntry(c.entry)) }, c.title));
  if (c.kind === "post") return h("section", { className: "card" }, h("h4", {}, `Was wir gerade besprochen haben, ergäbe einen guten ${appOf(c).post.label}`), h("p", {}, c.topic),
    c.done ? h("p", { className: "muted" }, c.done) : [h("p", {}, "Soll ich etwas formulieren? Veröffentlicht wird erst, wenn du es freigibst."), h("div", { className: "row" },
      h("button", { className: "primary", onclick: () => { if (running) return toast("Bitte die laufende Antwort abwarten."); done("angenommen"); send(`Ja, formuliere bitte einen ${appOf(c).post.label}: ${c.topic}`); } }, "Ja, formulieren"),
      h("button", { onclick: () => done("abgelehnt") }, "Nein danke"))]);
  if (c.kind === "noted") return h("p", { className: "muted" }, `Im Inventar vermerkt: ${c.name} (${c.status}) `, c.done ? `· ${c.done}`
    : h("button", { className: "link", onclick: act(async () => { await undoNote(c); done("rückgängig gemacht"); }) }, "Rückgängig"));
  if (c.kind === "event") return h("section", { className: "card" }, h("small", { className: "muted" }, `Vorschlag der App „${appName(c.app)}“`), eventInfo(c),
    c.done ? h("p", { className: "muted" }, c.done) : h("div", { className: "row" }, [["Guter Vorschlag", true], ["Passt nicht", false]].map(([t, helpful]) =>
      h("button", { onclick: act(async () => { await api("POST", "/evaluation/feedback", { app: c.app, helpful }); done("Danke. Deine Antwort fließt nur anonym in die Auswertung ein."); }) }, t))));
  if (c.kind === "draft") return draftCard(c, done);
  if (c.kind === "video") return videoCard(c);
  if (c.kind === "entry") return box(`Wiki-Vorschlag: ${c.title}`, markdown(c.body), h("button", { className: "primary", onclick: () => editEntry({ title: c.title, body: c.body, scope: "user" }, () => done("Gespeichert")) }, "Prüfen und speichern"));
  if (c.kind === "profile") return box("Für dein Profil merken?", h("p", {}, c.text), h("button", { className: "primary", onclick: () => { addNote(c.text); done("Lokal gespeichert"); } }, "Merken"));
  if (c.kind === "seek") return box(`Kontaktgesuch: ${c.topic}`, h("p", {}, c.description), h("button", { className: "primary", onclick: () => editSeek(c, () => done("Veröffentlicht")) }, "Prüfen und veröffentlichen"));
  return h("section", { className: "card contact" }, h("h4", {}, `Jemand sucht Kontakt zu: ${c.topic}`), h("p", {}, c.description),
    h("p", { className: "muted" }, c.done ?? "Die Person weiß nur, dass ihr Thema angesprochen wurde. Ein Chat entsteht erst, wenn beide zustimmen."),
    !c.done && h("div", { className: "row" },
      h("button", { className: "primary", onclick: act(async () => { await decide(c.match, true); done("Interesse gemeldet. Unter „Kontakte“ siehst du, ob es ein Match gibt."); }) }, "Kontakt gewünscht"),
      h("button", { onclick: act(async () => { await decide(c.match, false); done("Kein Interesse"); }) }, "Nein danke"),
      c.seek && reportButton((reason) => api("POST", `/seeks/${c.seek}/report`, { reason }))));
}

// ---------- Wiki ----------
const stand = (e) => !e.research ? e.updated : `geprüft am ${e.research.checked}${e.research.fresh ? "" : ", wird bei der nächsten Frage neu geprüft"}`;
async function viewWiki(root) {
  const list = h("div", { className: "list" });
  const load = act(async () => {
    const rows = await api("GET", `/entries?q=${encodeURIComponent(wiki.q)}&scope=${wiki.scope}`);
    list.replaceChildren(...(rows.length ? rows.map((e) => h("button", { className: "item", onclick: act(() => openEntry(e.id)) },
      h("strong", {}, e.title), badge(e), h("p", {}, e.body.replace(/[#*_`>[\]]/g, "")), h("small", {}, `${e.author} · ${stand(e)}`)))
      : [h("p", { className: "muted" }, wiki.q ? "Keine Treffer." : "Noch keine Einträge. Lege den ersten an oder lass dir im Chat einen vorschlagen.")]));
  });
  let t;
  root.append(h("header", {}, h("h1", {}, "Wiki"), h("button", { className: "primary", onclick: () => editEntry({ title: "", body: "", scope: "user" }) }, "Neuer Eintrag")),
    h("div", { className: "row filter" },
      h("input", { type: "search", placeholder: "Suchen", "aria-label": "Wiki durchsuchen", value: wiki.q, oninput: (e) => { wiki.q = e.target.value; clearTimeout(t); t = setTimeout(load, 200); } }),
      h("select", { "aria-label": "Sichtbarkeit", onchange: (e) => { wiki.scope = e.target.value; load(); } }, h("option", { value: "" }, "Alle"),
        Object.entries(SCOPES).map(([v, l]) => h("option", { value: v, selected: v === wiki.scope }, l)))), list);
  await load();
}
async function openByTitle(title) {
  const e = (await api("GET", `/entries?q=${encodeURIComponent(title)}`)).find((x) => x.title.toLowerCase() === title.toLowerCase());
  if (e) return openEntry(e.id);
  editEntry({ title, body: "", scope: "user" });
}
async function openEntry(id) {
  const e = await api("GET", `/entries/${id}`);
  const mineAnon = store.data.keyring.find((k) => k.kind === "entry" && k.id === id);
  const remove = async (fn) => { if (confirm(`„${e.title}“ endgültig löschen?`)) { await fn(); closeDialog(); render(); } };
  dialog(e.title, h("p", { className: "muted" }, badge(e), ` ${e.author} · ${stand(e)}`), markdown(e.body),
    e.research && h("section", {}, h("h4", {}, "Quellen"), h("ul", {}, e.research.sources.map((s) => h("li", {}, h("a", { href: s.url, target: "_blank", rel: "noopener noreferrer" }, s.title || s.url)))),
      h("small", {}, "Automatisch recherchiert, kann Fehler enthalten.")), h("div", { className: "row" },
    e.editable && h("button", { className: "primary", onclick: () => editEntry(e) }, "Bearbeiten"),
    e.owned && e.scope !== "public" && h("button", { onclick: () => publishAnon(e.title, e.body) }, "Anonym veröffentlichen"),
    e.owned && h("button", { className: "danger", onclick: act(() => remove(() => api("DELETE", `/entries/${id}`))) }, "Löschen"),
    e.scope === "public" && !e.owned && !mineAnon && reportButton((reason) => api("POST", `/entries/${id}/report`, { reason })),
    mineAnon && h("button", { className: "danger", onclick: act(() => remove(async () => { await anon(mineAnon.key, "DELETE", `/entries/${id}`); dropKey(id); })) }, "Mein anonymer Beitrag: löschen")));
}
function editEntry(e, after) {
  const scope = h("select", { name: "scope" }, h("option", { value: "user" }, "Privat, nur für mich"),
    me.orgs.map((o) => h("option", { value: `org:${o.id}` }, `Organisation: ${o.name}`)), h("option", { value: "public" }, "Öffentlich, unter meinem Namen"));
  scope.value = e.scope === "org" ? `org:${e.org_id}` : e.scope;
  if (e.id && !e.owned) scope.disabled = true;
  dialog(e.id ? "Eintrag bearbeiten" : "Neuer Eintrag", h("form", { onsubmit: act(async (ev) => {
    const f = new FormData(ev.target), [s, org_id] = scope.value.split(":");
    const body = { title: f.get("title"), body: f.get("body"), scope: s, org_id };
    if (s === "public" && e.scope !== "public" && !confirm("Der Eintrag wird für alle sichtbar, mit deinem Benutzernamen. Fortfahren?")) return;
    e.id ? await api("PUT", `/entries/${e.id}`, body) : await api("POST", "/entries", body);
    closeDialog(); toast("Gespeichert"); after ? after() : render();
  }) }, field("Titel", h("input", { name: "title", value: e.title, required: true, maxLength: 200 })),
    field("Inhalt", h("textarea", { name: "body", rows: 12, value: e.body, required: true }), "Markdown. Verweise auf andere Einträge: [[Titel]]"),
    field("Sichtbarkeit", scope), h("div", { className: "row" }, h("button", { className: "primary" }, "Speichern"))));
}

// ---------- Anonym veröffentlichen ----------
const dropKey = (id) => { store.data.keyring = store.data.keyring.filter((k) => k.id !== id); store.save(); };
async function anonCreate(path, body, kind, label) {
  const { ticket } = await api("POST", "/tickets");
  const key = store.newKey();
  const { id } = await anon(key, "POST", path, { ...body, ticket });
  store.data.keyring.push({ kind, id, key, label }); store.save();
}
function publishAnon(title, body) {
  const t = h("input", { value: title, required: true, maxLength: 200 }), b = h("textarea", { rows: 10, value: body, required: true }), info = h("div");
  dialog("Anonym veröffentlichen",
    h("p", {}, "Es entsteht eine Kopie ohne Verbindung zu deinem Konto. Der Text selbst kann dich trotzdem verraten, prüfe ihn deshalb vor dem Veröffentlichen."),
    h("form", { onsubmit: act(async () => {
      await anonCreate("/entries", { title: t.value, body: b.value }, "entry", t.value);
      closeDialog(); toast("Anonym veröffentlicht"); render();
    }) }, field("Titel", t), field("Text", b), info, h("div", { className: "row" },
      h("button", { type: "button", onclick: act(async () => {
        const r = await api("POST", "/anonymize", { title: t.value, body: b.value });
        t.value = r.title; b.value = r.body;
        info.replaceChildren(h("p", {}, h("strong", {}, "Geändert: "), r.removed.join("; ") || "nichts"), r.risks.length ? h("p", { className: "notice" }, "Mögliche Hinweise auf dich: " + r.risks.join("; ")) : "");
      }) }, "Mit Claude anonymisieren"),
      h("button", { className: "primary" }, "Veröffentlichen"))));
}

// ---------- Profil (lokal) ----------
function addNote(text) { store.data.profile.push({ id: crypto.randomUUID(), text }); store.save(); }
function viewProfile(root) {
  const input = h("input", { placeholder: "z. B. Ich halte Bienen", maxLength: 1000, required: true, "aria-label": "Neue Notiz" });
  root.append(h("header", {}, h("h1", {}, "Mein Profil")),
    h("p", { className: "muted" }, "Diese Notizen liegen nur in diesem Browser. Claude sieht sie nur, wenn du im Chat „Profil verwenden“ einschaltest."),
    h("form", { className: "row", onsubmit: (e) => { e.preventDefault(); addNote(input.value.trim()); render(); } }, input, h("button", { className: "primary" }, "Hinzufügen")),
    h("div", { className: "list" }, store.data.profile.map((p) => h("div", { className: "item" }, h("p", {}, p.text), h("div", { className: "row" },
      h("button", { onclick: () => publishAnon(p.text.slice(0, 60), p.text) }, "Anonym teilen"),
      h("button", { onclick: () => { store.data.profile = store.data.profile.filter((x) => x !== p); store.save(); render(); } }, "Löschen"))))),
    h("h2", {}, "Anonyme Beiträge"),
    h("p", { className: "muted" }, "Jeder Beitrag hat einen eigenen Schlüssel. Dass sie alle dir gehören, steht nur hier."),
    h("div", { className: "list" }, store.data.keyring.filter((k) => k.kind === "entry").map((k) => h("button", { className: "item", onclick: act(() => openEntry(k.id)) }, h("strong", {}, k.label)))),
    h("h2", {}, "Sicherung"),
    h("p", { className: "muted" }, "Ohne Sicherung gehen Profil, Verlauf und der Zugriff auf anonyme Beiträge verloren, wenn du Browserdaten löschst. Die Datei ist mit deinem Passwort verschlüsselt."),
    h("form", { className: "row", onsubmit: act(async (e) => {
      const pass = new FormData(e.target).get("pass"), file = $("#backup").files[0];
      if (e.submitter.value === "import") {
        if (!file) throw new Error("Bitte zuerst eine Sicherungsdatei wählen.");
        await store.importBackup(file, pass); toast("Sicherung eingelesen"); render(); return poll();
      }
      const url = URL.createObjectURL(await store.exportBackup(pass));
      h("a", { href: url, download: "wissensnetz-sicherung.bin" }).click(); setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }) }, h("input", { name: "pass", type: "password", required: true, minLength: 10, placeholder: "Sicherungspasswort (mind. 10 Zeichen)", "aria-label": "Sicherungspasswort", autocomplete: "off" }),
      h("button", { value: "export" }, "Sichern"), h("input", { id: "backup", type: "file", "aria-label": "Sicherungsdatei" }), h("button", { value: "import" }, "Einlesen")),
    h("h2", {}, "Konto löschen"),
    h("p", { className: "muted" }, "Löscht Konto, private und öffentliche Einträge, anonyme Beiträge, Gesuche, Kontakte und alle lokalen Daten. Organisationseinträge bleiben ohne deinen Namen erhalten."),
    h("button", { className: "danger", onclick: act(async () => {
      if (!confirm("Konto und alle Daten endgültig löschen?")) return;
      // Erst die anonymen Daten: Der Server könnte sie dem Konto später nicht mehr zuordnen.
      const path = { entry: "entries", model: "models", seek: "seeks", listing: "seeks", guest: "matches" };
      for (const k of [...store.data.keyring]) {
        await anon(k.key, "DELETE", `/${path[k.kind]}/${k.id}`).catch((e) => { if (e.status !== 404) throw e; });
        dropKey(k.id);
      }
      await api("DELETE", "/me"); store.wipe(); signedOut();
    }) }, "Konto löschen"));
}

// ---------- Kontakte ----------
const keyOf = (m) => store.data.keyring.find((k) => k.id === m.keyId).key;
async function poll() {
  if (!me || document.hidden) return;
  const user = me;
  // Eine Anfrage je Schlüssel, damit der Server sie nicht in einem Aufruf gebündelt sieht.
  const lists = await Promise.all(store.data.keyring.filter((k) => !["entry", "model"].includes(k.kind)).map((k) =>
    anon(k.key, "GET", "/matches").then((r) => r.map((m) => ({ ...m, keyId: k.id }))).catch(() => matches.filter((m) => m.keyId === k.id))));
  if (me !== user) return;
  let next = lists.flat();
  // Eigenes Angebot trifft eigenes Gesuch: Nur der Browser kann das erkennen, also hier still auflösen.
  const twice = next.filter((m, i) => next.findIndex((x) => x.id === m.id) !== i);
  if (twice.length) {
    next = next.filter((m) => !twice.some((t) => t.id === m.id));
    for (const m of twice) anon(store.data.keyring.find((k) => k.id === m.keyId).key, "DELETE", `/matches/${m.id}`).catch(() => {});
  }
  for (const m of next) {
    const old = matches.find((x) => x.id === m.id);
    m.unread = m.matched && (old ? old.unread || !old.matched : !store.data.opened.includes(m.id));
    if (!old && m.listing && m.mine === null) toast(m.listing === "offer" ? `Passendes Angebot: ${m.topic}` : `Jemand sucht: ${m.topic}`);
    else if (!old && m.role === "seeker" && m.mine === null) toast(`Dein Thema „${m.topic}“ wurde angesprochen.`);
    if (m.unread && !old?.unread) toast(`Match zum Thema „${m.topic}“!`);
  }
  const changed = JSON.stringify(next) !== JSON.stringify(matches);
  matches = next;
  if (changed) { refreshSidebar(); if (view === "contacts" && !$("#dialog").open) render(); }
}
async function decide(id, ok) {
  const key = matches.find((m) => m.id === id) ? keyOf(matches.find((m) => m.id === id)) : store.data.keyring.find((k) => k.id === id)?.key;
  if (!key) throw new Error("Der Kontakt existiert nicht mehr.");
  let pair = ok && store.pairOf(id);
  // Erst sichern, dann senden: Ein Schlüssel, den nur der Server kennt, wäre verloren.
  if (ok && !pair) store.setPair(id, (pair = await e2e.newPair()));
  await anon(key, "POST", `/matches/${id}/decision`, ok ? { ok, pub: pair.pub } : { ok }); await poll();
}
function viewContacts(root) {
  const seeks = store.data.keyring.filter((k) => k.kind === "seek");
  root.append(h("header", {}, h("h1", {}, "Kontakte"), h("button", { className: "primary", onclick: () => editSeek({ topic: "", description: "" }) }, "Kontakt suchen")),
    h("p", { className: "muted" }, "Spricht jemand im Chat dein Thema an, erfährst du es hier. Unterhalten könnt ihr euch erst, wenn beide zustimmen. Eine Ablehnung sieht die andere Person nicht."),
    h("h2", {}, "Treffer"),
    h("div", { className: "list" }, matches.length ? matches.map((m) => h("div", { className: "item" }, h("strong", {}, m.topic),
      m.matched ? h("span", { className: "badge match" }, `Match mit ${m.other}`) : null,
      h("p", {}, m.matched ? "Ihr könnt euch jetzt unterhalten." : m.mine === 1 ? "Du möchtest Kontakt. Noch kein Match." : m.mine === 0 ? "Du hast abgelehnt." : m.listing ? (m.listing === "offer" ? "Jemand in deiner Region gibt das ab." : "Jemand in deiner Region sucht das.") : m.role === "seeker" ? "Jemand hat dein Thema angesprochen." : "Jemand sucht Kontakt zu diesem Thema."),
      h("div", { className: "row" },
        m.matched && h("button", { className: "primary", onclick: act(() => openTalk(m)) }, m.unread ? "Chat öffnen (neu)" : "Chat öffnen"),
        !m.matched && m.mine !== 1 && h("button", { className: "primary", onclick: act(() => decide(m.id, true)) }, "Kontakt gewünscht"),
        m.mine === null && h("button", { onclick: act(() => decide(m.id, false)) }, "Nein danke"),
        m.mine !== null && h("button", { className: "danger", onclick: act(() => endMatch(m)) }, m.matched ? "Kontakt beenden" : "Entfernen"))))
      : h("p", { className: "muted" }, "Noch keine Treffer.")),
    h("h2", {}, "Meine Gesuche"),
    h("div", { className: "list" }, seeks.length ? seeks.map((k) => h("div", { className: "item" }, h("strong", {}, k.label), h("div", { className: "row" },
      h("button", { className: "danger", onclick: act(async () => {
        if (!confirm(`Gesuch „${k.label}“ samt seiner Treffer und Chats löschen?`)) return;
        await anon(k.key, "DELETE", `/seeks/${k.id}`).catch((e) => { if (e.status !== 404) throw e; });
        dropKey(k.id); await poll(); render();
      }) }, "Löschen")))) : h("p", { className: "muted" }, "Du suchst gerade keine Kontakte.")));
}
async function endMatch(m) {
  if (!confirm("Kontakt beenden? Der gemeinsame Chat wird für beide gelöscht.")) return;
  await anon(keyOf(m), "DELETE", `/matches/${m.id}`).catch((e) => { if (e.status !== 404) throw e; });
  store.setPair(m.id, null);
  if (m.role === "guest") dropKey(m.id);
  await poll(); render();
}
function editSeek(s, after) {
  const topic = h("input", { value: s.topic, required: true, maxLength: 120 }), text = h("textarea", { rows: 4, value: s.description, required: true, maxLength: 1000 }),
    name = h("input", { value: alias(), required: true, maxLength: 40 });
  dialog("Kontakt suchen", h("p", {}, "Das Gesuch ist anonym. Wer das Thema im Chat anspricht und Kontaktvorschläge eingeschaltet hat, sieht Thema und Beschreibung."),
    h("form", { onsubmit: act(async () => {
      store.data.settings.alias = name.value.trim();
      await anonCreate("/seeks", { topic: topic.value, description: text.value, alias: name.value }, "seek", topic.value);
      closeDialog(); toast("Gesuch veröffentlicht"); after ? after() : render();
    }) }, field("Thema", topic), field("Wen oder was suchst du?", text, "Keine Namen, Adressen oder Telefonnummern"), field("Anzeigename", name, "Sieht die andere Person erst nach einem Match"),
      h("div", { className: "row" }, h("button", { className: "primary" }, "Veröffentlichen"))));
}
const LANGS = ["de", "en", "ar", "zh", "fa", "fr", "he", "hi", "hy", "az", "id", "it", "ja", "ko", "pl", "pt", "ru", "es", "sr", "sq", "tr", "uk", "ur", "vi"];
/** Öffnet die verschlüsselte Verbindung oder erklärt, warum sie nicht zustande kommt. */
async function secure(m) {
  if (!m.pub) { await decide(m.id, true); m = matches.find((x) => x.id === m.id) ?? m; }
  const pair = store.pairOf(m.id);
  if (!pair || pair.pub !== m.pub) throw new Error("Auf diesem Gerät fehlt der Schlüssel zu diesem Chat. Lies unter „Mein Profil“ eine Sicherung ein oder beende den Kontakt.");
  if (!m.peer) throw new Error("Die andere Person muss die App erst neu öffnen, damit ihr verschlüsselt schreiben könnt.");
  if (pair.peer && pair.peer !== m.peer) throw new Error("Achtung: Der Schlüssel der anderen Person wurde ausgetauscht. Jemand könnte mitlesen wollen. Bitte den Kontakt beenden.");
  if (!pair.peer) store.setPair(m.id, { ...pair, peer: m.peer });
  return { chat: await e2e.session(m.id, pair, m.peer), code: await e2e.safetyCode(pair.pub, m.peer) };
}
async function openTalk(m) {
  const { chat, code } = await secure(m);
  const key = keyOf(m), log = h("div", { className: "talk" }), input = h("input", { required: true, maxLength: 4000, placeholder: "Nachricht", "aria-label": "Nachricht" });
  store.data.opened = [...new Set([...store.data.opened, m.id])]; store.save(); m.unread = false; refreshSidebar();
  const lang = h("select", { "aria-label": "Übersetzen in", onchange: () => { store.data.settings.lang = lang.value; store.save(); } }, LANGS.map((l) => h("option", { value: l, selected: l === (store.data.settings.lang || navigator.language.slice(0, 2)) }, new Intl.DisplayNames([l], { type: "language" }).of(l))));
  let last = 0, chain = Promise.resolve();
  const rows = [], seen = new Set();
  const load = () => (chain = chain.catch(() => {}).then(async () => {
    for (const r of await anon(key, "GET", `/matches/${m.id}/messages?after=${last}`)) {
      last = r.n;
      let text = null;
      try { text = await chat.open(r.body, r.mine); } catch { /* unten als unlesbar angezeigt */ }
      // Eine wörtlich wiederholte Sendung kann nur vom Server stammen.
      if (seen.has(r.body)) continue;
      seen.add(r.body);
      const p = h("p", { className: r.mine ? "mine" : "", title: new Date(r.sent).toLocaleString("de") }, text ?? h("em", {}, "Diese Nachricht lässt sich nicht entschlüsseln.")); log.append(p);
      if (text !== null) rows.push(r);
      if (!r.mine && text !== null) p.append(h("button", { className: "link small", onclick: act(async (e) => {
        const b = e.target; b.disabled = true;
        try { const t = await anon(key, "POST", `/matches/${m.id}/translate`, { text, lang: lang.value }); b.replaceWith(h("span", { className: "translated" }, t.text)); } finally { b.disabled = false; }
      }) }, "Übersetzen"));
      log.scrollTop = log.scrollHeight;
    }
  }));
  const rate = m.dialog && !store.data.rated.includes(m.id) && h("div", { className: "row" }, h("span", {}, "Wie ist euer Austausch?"), [["Bereichernd", "good"], ["Teils, teils", "mixed"], ["Nicht gut", "bad"]].map(([t, rating]) =>
    h("button", { onclick: act(async () => {
      await anon(key, "POST", `/matches/${m.id}/rating`, { rating }).catch((e) => { if (e.status !== 409) throw e; });
      store.data.rated.push(m.id); store.save(); rate.replaceWith(h("p", { className: "muted" }, "Danke. Gezählt wird nur anonym."));
    }) }, t)));
  const report = h("details", {}, h("summary", {}, "Melden"), h("form", { onsubmit: act(async (e) => {
    const f = new FormData(e.target), keys = f.has("log") ? await Promise.all(rows.slice(-50).map(async (r) => ({ n: r.n, key: await chat.reveal(r.body, r.mine) }))) : [];
    await anon(key, "POST", `/matches/${m.id}/report`, { reason: f.get("reason"), keys });
    report.replaceWith(h("p", { className: "muted" }, "Danke, die Meldung ist eingegangen."));
  }) }, field("Was stimmt hier nicht?", h("textarea", { name: "reason", rows: 2, required: true, maxLength: 500 })),
    h("label", { className: "toggle" }, h("input", { type: "checkbox", name: "log" }), "Die letzten 50 Nachrichten für die Moderation entschlüsseln und mitschicken"),
    h("small", { className: "muted" }, "Ohne sie kann die Moderation den Chat nicht lesen und kaum beurteilen. Spätere Nachrichten bleiben verschlüsselt."),
    h("div", { className: "row" }, h("button", {}, "Meldung absenden"))));
  const d = dialog(`${m.other} · ${m.topic}`, log, h("form", { className: "row", onsubmit: act(async () => {
    await anon(key, "POST", `/matches/${m.id}/messages`, { body: await chat.seal(input.value) }); input.value = ""; await load(); input.focus();
  }) }, input, h("button", { className: "primary" }, "Senden")),
    h("small", { className: "muted" }, "Ende-zu-Ende-verschlüsselt: Den Inhalt könnt nur ihr beide lesen. Wann ihr schreibt, sieht der Server weiterhin. „Übersetzen“ sendet die gewählte Nachricht unverschlüsselt über unseren Server an Claude."),
    h("details", {}, h("summary", {}, "Sicherheitscode"), h("p", { className: "code" }, code), h("small", { className: "muted" }, "Vergleicht ihn auf einem anderen Weg, etwa am Telefon. Ist er bei euch beiden gleich, hat niemand die Schlüssel ausgetauscht.")),
    h("label", { className: "toggle" }, "Übersetzen in", lang), rate || "", report);
  await load();
  const timer = setInterval(() => load().catch((e) => { if (e.status === 404) { clearInterval(timer); toast("Der Kontakt wurde beendet."); closeDialog(); } }), 3000);
  d.addEventListener("close", () => { clearInterval(timer); poll().then(() => view === "contacts" && render()); }, { once: true });
}

// ---------- Organisationen ----------
/** Empfehlung für Organisationen ohne öffentliches Profil. */
function profileTip(o) {
  if (o.profile_id || store.data.hiddenTips.includes(o.id)) return null;
  return h("section", { className: "card tip" }, h("h4", {}, `Empfehlung: Stellt „${o.name}“ öffentlich vor`),
    h("p", {}, "Mit einem öffentlichen Organisationsprofil finden euch andere über das Wiki und im Chat, wenn sie nach euren Themen fragen."),
    h("div", { className: "row" }, h("button", { className: "primary", onclick: act(() => editProfile(o)) }, "Profil anlegen"),
      h("button", { onclick: () => { store.data.hiddenTips.push(o.id); store.save(); render(); } }, "Nicht mehr empfehlen")));
}
const PROFILE_TEMPLATE = "## Was wir tun\n\n\n## Unsere Themen und Angebote\n\n\n## Für wen\n\n\n## Website und öffentlicher Kontakt\n";
async function editProfile(o) {
  const body = o.profile_id ? (await api("GET", `/entries/${o.profile_id}`)).body : PROFILE_TEMPLATE;
  dialog(`Öffentliches Profil: ${o.name}`, h("p", {}, "Für alle angemeldeten Nutzer sichtbar. Alle Mitglieder können es bearbeiten; wer es geschrieben hat, wird nicht angezeigt. Nennt Personen nur mit deren Einverständnis."),
    h("form", { onsubmit: act(async (e) => {
      const text = new FormData(e.target).get("body");
      if (text.trim() === PROFILE_TEMPLATE.trim()) throw new Error("Bitte die Vorlage zuerst ausfüllen.");
      me.orgs = await api("PUT", `/orgs/${o.id}/profile`, { body: text }); closeDialog(); toast("Profil veröffentlicht"); render();
    }) }, field("Profil", h("textarea", { name: "body", rows: 14, value: body, required: true }), "Markdown"),
      h("div", { className: "row" }, h("button", { className: "primary" }, "Veröffentlichen"),
        o.profile_id && h("button", { type: "button", className: "danger", onclick: act(async () => {
          if (!confirm(`Öffentliches Profil von „${o.name}“ löschen?`)) return;
          me.orgs = await api("DELETE", `/orgs/${o.id}/profile`); closeDialog(); render();
        }) }, "Profil löschen"))));
}
function viewOrgs(root) {
  const mini = (label, name, btn, path) => h("form", { className: "row", onsubmit: act(async (e) => { me.orgs = await api("POST", path, { [name]: new FormData(e.target).get(name) }); render(); }) },
    h("input", { name, required: true, placeholder: label, "aria-label": label }), h("button", {}, btn));
  root.append(h("header", {}, h("h1", {}, "Organisationen")), h("p", { className: "muted" }, "Mitglieder können gemeinsame Wiki-Einträge lesen und bearbeiten."), h("div", {}, me.orgs.map(profileTip)),
    h("div", { className: "list" }, me.orgs.map((o) => h("div", { className: "item" }, h("strong", {}, o.name), h("p", {}, "Einladungscode: ", h("code", {}, o.invite)),
      h("div", { className: "row" }, h("button", { onclick: act(() => editProfile(o)) }, o.profile_id ? "Öffentliches Profil bearbeiten" : "Öffentliches Profil anlegen"),
        o.profile_id && h("button", { onclick: () => editEvent(o) }, "Veranstaltung eintragen"),
        o.profile_id && h("button", { onclick: act(() => editTaker(o)) }, "Übriges Essen annehmen"), h("button", { onclick: act(async () => {
        if (!confirm(`„${o.name}“ verlassen? Verlässt das letzte Mitglied die Organisation, werden ihre Einträge gelöscht.`)) return;
        me.orgs = await api("DELETE", `/orgs/${o.id}/membership`); render();
      }) }, "Verlassen"))))),
    h("h2", {}, "Beitreten oder gründen"), mini("Einladungscode", "invite", "Beitreten", "/orgs/join"), mini("Name der neuen Organisation", "name", "Gründen", "/orgs"));
}

// ---------- Apps ----------
const appOf = (c) => catalog.find((a) => a.id === c.app_id) ?? { id: c.app_id, name: c.app_id, post: { label: "Beitrag", maxLength: 3000 } };
const connection = (id) => { const c = store.data.apps[id]?.connection; return c && c.expires > Date.now() ? c : null; };
function draftCard(c, done) {
  const a = appOf(c), con = connection(a.id), count = h("small", { className: "muted" });
  const update = () => { count.textContent = `${text.value.length} / ${a.post.maxLength} Zeichen`; };
  const text = h("textarea", { rows: 10, value: c.text, maxLength: a.post.maxLength, "aria-label": `${a.post.label}, Entwurf`, disabled: Boolean(c.done), oninput: update, onchange: () => { c.text = text.value; store.save(); } });
  update();
  return h("section", { className: "card" }, h("h4", {}, `Entwurf: ${a.post.label}`), text, count,
    c.internal_info && h("p", { className: "notice" }, `Vor der Freigabe prüfen, enthält eventuell Internes: ${c.internal_info}`),
    c.done ? h("p", { className: "muted" }, c.done, c.url && [" ", h("a", { href: c.url, target: "_blank", rel: "noopener noreferrer" }, "Ansehen")]) : h("div", { className: "row" },
      con ? h("button", { className: "primary", onclick: act(async () => {
        c.text = text.value; store.save();
        const r = await api("POST", `/apps/${a.id}/publish`, { token: con.token, author: con.author, text: c.text });
        c.url = r.url; done("veröffentlicht");
      }) }, `Freigeben und als ${con.name} veröffentlichen`)
        : h("button", { className: "primary", onclick: act(async () => { c.text = text.value; store.save(); await navigator.clipboard.writeText(c.text); window.open(a.openUrl, "_blank", "noopener"); toast("Text kopiert. Füge ihn dort ein."); }) }, `Kopieren und ${a.name} öffnen`),
      h("button", { onclick: () => done("verworfen") }, "Verwerfen"),
      !con && a.connectable && h("button", { className: "link", onclick: () => go("apps") }, "Zum direkten Veröffentlichen verbinden")),
    !c.done && h("small", { className: "muted" }, "Änderungswünsche kannst du einfach in den Chat schreiben."));
}
function viewApps(root) {
  root.append(h("header", {}, h("h1", {}, "Apps")), h("p", { className: "muted" }, "Apps geben Claude im Chat neue Möglichkeiten. Welche du installiert hast und deine Zugänge speichert nur dieser Browser."),
    h("div", { className: "list" }, catalog.map((a) => {
      const inst = store.data.apps[a.id], con = connection(a.id), post = a.kind === "post";
      const set = (v) => { v ? (store.data.apps[a.id] = v) : delete store.data.apps[a.id]; store.save(); render(); };
      return h("div", { className: "item", id: `app-${a.id}` }, h("strong", {}, a.name), inst && h("span", { className: "badge match" }, con ? `Verbunden als ${con.name}` : "Installiert"), h("p", {}, a.tagline),
        h("ul", {}, a.permissions.map((p) => h("li", {}, p))),
        a.available === false && h("p", { className: "notice" }, "Das Rendern ist auf diesem Server nicht eingerichtet."),
        post && inst && !a.connectable && h("p", { className: "muted" }, `Direktes Veröffentlichen ist auf diesem Server nicht eingerichtet. Entwürfe kannst du kopieren und bei ${a.name} einfügen.`),
        con && h("p", { className: "muted" }, `Zugang gültig bis ${new Date(con.expires).toLocaleDateString("de")}. Endgültig entziehen kannst du ihn in den Einstellungen von ${a.name}.`),
        h("div", { className: "row" }, !inst && h("button", { className: "primary", onclick: () => set({}) }, "Installieren"),
          inst && a.connectable && !con && h("button", { className: "primary", onclick: act(async () => {
            const state = store.newKey(); sessionStorage.setItem("app-state", state);
            location.href = (await api("POST", `/apps/${a.id}/authorize`, { state })).url;
          }) }, `Mit ${a.name} verbinden`),
          con && h("button", { onclick: () => set({}) }, "Trennen"), inst && !post && h("button", { className: "primary", onclick: () => go(a.kind === "video" ? "gallery" : a.kind === "reuse" ? "inventory" : `events:${a.id}`) }, "Öffnen"), inst && h("button", { onclick: act(async () => {
            // Ohne die App sähe der Nutzer seine laufenden Angebote nicht mehr, also vorher zurückziehen.
            if (a.kind === "reuse") { for (const it of store.data.inventory) await relist(it); await poll(); }
            set(null);
          }) }, "Entfernen")));
    })));
}
/** Rückkehr von der Anmeldung beim Dienst (/apps/<id>/callback). */
async function finishConnect() {
  const id = location.pathname.match(/^\/apps\/([\w-]+)\/callback$/)?.[1];
  if (!id) return;
  const q = new URLSearchParams(location.search), state = sessionStorage.getItem("app-state");
  sessionStorage.removeItem("app-state"); history.replaceState(null, "", "/"); view = "apps";
  if (q.get("error")) return toast("Die Verbindung wurde abgebrochen.");
  // Ohne passenden state könnte jemand einem Nutzer ein fremdes Konto unterschieben.
  if (!state || q.get("state") !== state || !q.get("code")) return toast("Die Verbindung konnte nicht bestätigt werden. Bitte erneut versuchen.");
  try { store.data.apps[id] = { connection: await api("POST", `/apps/${id}/connect`, { code: q.get("code") }) }; store.save(); toast("Verbunden"); }
  catch (e) { toast(e.message); }
}

// ---------- Gemeinschafts-Apps ----------
const region = new Intl.DisplayNames("de", { type: "region" });
const countrySelect = (name, codes, value, empty) => h("select", { name, "aria-label": name === "home" ? "Mein Land" : "Gesuchtes Land" }, h("option", { value: "" }, empty),
  codes.map((c) => [c, region.of(c)]).sort((a, b) => a[1].localeCompare(b[1], "de")).map(([c, n]) => h("option", { value: c, selected: c === value }, n)));
const tensionInfo = (t) => h("div", {}, h("p", {}, h("strong", {}, t.names.join(" und ")), " ", h("span", { className: "badge" }, t.label)), h("p", {}, t.summary),
  h("small", {}, `Stand ${t.day}. Quellen: `, t.sources.map((u, i) => [i ? ", " : "", h("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, new URL(u).hostname)])));
const communities = () => catalog.filter((a) => a.kind === "events");
const appName = (id) => catalog.find((a) => a.id === id)?.name ?? "Begegnung";
const eventInfo = (e) => [h("h4", {}, e.title), h("p", { className: "muted" }, `${new Date(`${e.day}T${e.time}`).toLocaleString("de", { dateStyle: "full", timeStyle: "short" })} · ${e.place}`),
  h("p", { className: "pre" }, e.body), h("p", {}, "Es lädt ein: ", e.profile_id ? h("button", { className: "link", onclick: act(() => openEntry(e.profile_id)) }, e.org) : e.org,
    e.url && [" · ", h("a", { href: e.url, target: "_blank", rel: "noopener noreferrer" }, "Mehr erfahren")])];
async function viewEvents(root, id) {
  const app = catalog.find((a) => a.id === id);
  const lage = h("div"), evalBox = h("div"), events = h("div", { className: "list" }), dialogs = h("div", { className: "list" }), form = h("div");
  root.append(h("div", {}, h("h1", {}, app.name), h("p", { className: "muted" }, app.tagline), app.note && h("p", { className: "notice" }, app.note),
    h("h2", {}, "Veranstaltungen"), events, h("h2", {}, app.seek.heading), lage,
    h("p", { className: "muted" }, `${app.seek.intro} Alles ist anonym, und gechattet wird erst, wenn beide zustimmen. Was du über dich erzählst, entscheidest du dort.`), dialogs, form,
    app.organize && [h("h2", {}, "Tut euch zusammen"), h("div", { className: "item" }, h("p", {}, app.organize), h("button", { className: "primary", onclick: () => go("orgs") }, "Gruppe gründen oder beitreten"))], h("h2", {}, "Wie gut wirkt das?"), evalBox));
  try {
    const [{ events: rows, mine }, { dialogs: open }, ev, world] = await Promise.all([api("GET", `/events?app=${id}`), api("GET", `/dialogs?app=${id}`), api("GET", `/evaluation?app=${id}`), app.borders && api("GET", "/tensions")]);
    const home = store.data.settings.home;
    if (world?.tensions.length) lage.replaceChildren(h("details", { className: "item" }, h("summary", {}, "Wo Austausch gerade besonders wichtig ist"),
      h("p", { className: "muted" }, "Claude hat öffentliche Quellen ausgewertet, die Moderation hat jede Einstufung geprüft. Es sind Einschätzungen, keine Vorhersagen, und sie gelten Regierungen, nicht Menschen. Der Abgleich gibt diesen Ländern Vorrang."), world.tensions.map(tensionInfo)));
    evalBox.replaceChildren(evaluationInfo(ev, id));
    const own = new Set(mine.map((e) => e.id)), pending = mine.filter((e) => !e.approved);
    const all = [...pending, ...rows];
    events.replaceChildren(...(all.length ? all.map((e) => h("div", { className: "item" }, !e.approved && h("span", { className: "badge" }, "Wartet auf Freigabe"), eventInfo(e),
      (own.has(e.id) || me.moderator) && h("button", { className: "danger", onclick: act(async () => { if (confirm(`„${e.title}“ löschen?`)) { await api("DELETE", `/events/${e.id}`); render(); } }) }, "Löschen")))
      : [h("p", { className: "muted" }, "Noch keine Veranstaltungen. Organisationen mit öffentlichem Profil können welche eintragen.")]));
    const known = (id) => store.data.seenSeeks.includes(id) || store.data.keyring.some((k) => k.id === id);
    // Sortiert wird hier im Browser, damit der Server das eigene Land nicht mit dem Konto in Verbindung bringt.
    const weight = (d) => (d.wish && d.wish === home ? 10 : 0) + (world?.tensions.find((t) => [t.a, t.b].includes(home) && [t.a, t.b].includes(d.home))?.level ?? 0);
    const free = open.filter((d) => !known(d.id) && (!app.borders || !home || (d.home !== home && (!d.wish || d.wish === home)))).sort((a, b) => weight(b) - weight(a)).slice(0, 30);
    dialogs.replaceChildren(...(free.length ? free.map((d) => h("div", { className: "item" }, h("strong", {}, d.title), h("div", { className: "row" },
      h("button", { className: "primary", onclick: act(async () => {
        const key = store.newKey(), { id } = await anon(key, "POST", "/matches", { seek_id: d.id, ticket: d.ticket, alias: alias() });
        store.data.seenSeeks.push(d.id); store.data.keyring.push({ kind: "guest", id, key, label: d.title }); store.save();
        await decide(id, true); toast("Interesse gemeldet. Ein Match erscheint unter „Kontakte“."); render();
      }) }, "Kontakt gewünscht"), reportButton((reason) => api("POST", `/seeks/${d.id}/report`, { reason }))))) : [h("p", { className: "muted" }, "Gerade keine neuen Gesuche.")]));
    form.replaceChildren(h("form", { className: "card", onsubmit: act(async (e) => {
      const chosen = new FormData(e.target).getAll("topic");
      if (!chosen.length) throw new Error("Bitte mindestens ein Thema wählen.");
      const f = new FormData(e.target), from = f.get("home"), wish = f.get("wish") ?? "";
      if (app.borders && (!from || from === wish)) throw new Error("Bitte dein Land und ein anderes Land wählen.");
      if (app.borders) { store.data.settings.home = from; store.save(); }
      await anonCreate("/dialogs", { app: id, topics: chosen, alias: alias(), ...(app.borders && { home: from, wish }) }, "seek", app.borders ? `${region.of(from)} sucht ${wish ? region.of(wish) : "andere Länder"}: ${chosen.join(", ")}` : `${app.name}: ${chosen.join(", ")}`);
      const before = matches.length;
      if (app.borders) await poll();
      toast(matches.length > before ? "Gesuch veröffentlicht. Es gibt schon passende Gesuche, sieh unter „Kontakte“ nach." : "Gesuch veröffentlicht. Du findest es unter „Kontakte“."); render();
    }) }, h("h4", {}, "Selbst ein Gesuch aufgeben"),
      app.borders && [field("Mein Land", countrySelect("home", world.countries, home, "Bitte wählen")), field("Ich möchte Menschen kennenlernen aus", countrySelect("wish", world.countries, "", "allen anderen Ländern"), "Passende Gesuche werden automatisch verbunden. Ihr erfahrt es beide und entscheidet dann.")], h("p", {}, "Worüber möchtest du dich austauschen?"),
      h("div", { className: "row" }, app.topics.map((t) => h("label", { className: "toggle" }, h("input", { type: "checkbox", name: "topic", value: t }), t))),
      h("div", { className: "row" }, h("button", { className: "primary" }, "Gesuch aufgeben")), h("small", { className: "muted" }, app.borders ? "Veröffentlicht werden nur Länder und Themen, sonst keine Angaben zu dir." : "Veröffentlicht werden nur die Themen, keine Angaben zu dir.")));
  } catch (e) { toast(e.message); }
}
function evaluationInfo(ev, app) {
  const line = (label, s) => h("li", {}, `${label}: `, s ? `${s.positive} % positiv (${s.n} Antworten in 12 Monaten)` : "noch zu wenige Antworten");
  const name = (l) => ev.levels.find((x) => x.level === l).label;
  const level = h("select", { "aria-label": "Zurückhaltung" }, ev.levels.map((l) => h("option", { value: l.level, selected: l.level === ev.level }, l.label)));
  const locked = h("input", { type: "checkbox", checked: ev.locked });
  return h("div", { className: "item" },
    h("p", {}, "Aus freiwilligen Rückmeldungen lernt die App, wie oft sie etwas vorschlagen soll. Mehr ändert sie nicht von selbst: Zweck, Texte und Inhalte legen Menschen fest. Gezählt werden nur Summen, nicht wer geantwortet hat."),
    h("ul", {}, line("Vorschläge im Chat", ev.suggestions), line("Gespräche", ev.dialogs), h("li", {}, `Vorschläge derzeit: ${name(ev.level)}${ev.locked ? " (von der Moderation festgelegt)" : ""}`)),
    ev.log.length ? [h("p", {}, "Bisherige Anpassungen"), h("ul", {}, ev.log.map((l) => h("li", {}, `${l.day}: ${name(l.level)}. ${l.reason}`)))] : null,
    me.moderator && h("div", { className: "row filter" }, level, h("label", { className: "toggle" }, locked, "Festhalten, nicht automatisch anpassen"),
      h("button", { onclick: act(async () => { await api("POST", "/moderation/level", { app, level: Number(level.value), locked: locked.checked }); render(); }) }, "Übernehmen")));
}
function editEvent(o) {
  const today = new Date().toLocaleDateString("sv");
  dialog(`Veranstaltung: ${o.name}`, h("p", {}, "Die Moderation prüft den Eintrag, bevor er in der App erscheint."), h("form", { onsubmit: act(async (e) => {
    const f = Object.fromEntries(new FormData(e.target)); if (!f.url) delete f.url;
    const { food, ...event } = f;
    await api("POST", `/orgs/${o.id}/events`, event); closeDialog();
    if (food) { store.data.plans.push({ id: crypto.randomUUID(), title: f.title.slice(0, 100), day: f.day, portions: Number(food), cooling: true }); store.save(); } toast("Eingereicht. Die Moderation prüft den Eintrag.");
  }) }, field("Erscheint in", h("select", { name: "app" }, communities().map((a) => h("option", { value: a.id }, a.name)))), field("Titel", h("input", { name: "title", required: true, maxLength: 150 })), field("Datum", h("input", { name: "day", type: "date", min: today, required: true })), field("Uhrzeit", h("input", { name: "time", type: "time", required: true })),
    field("Ort", h("input", { name: "place", required: true, maxLength: 200 }), "Öffentlich sichtbar. Nennt aus Sicherheitsgründen bei Bedarf nur die Stadt und die genaue Adresse erst nach Anmeldung."),
    field("Beschreibung", h("textarea", { name: "body", rows: 5, required: true, maxLength: 3000 })), field("Link zur Anmeldung (optional)", h("input", { name: "url", type: "url", maxLength: 500 })),
    store.data.apps.weitergeben && field("Übrige Portionen Essen, geschätzt (optional)", h("input", { name: "food", type: "number", min: 1, max: 10000 }), "Bleibt in deinem Browser. Du bekommst vorab Empfehlungen, wer Übriges abnimmt."),
    h("div", { className: "row" }, h("button", { className: "primary" }, "Einreichen"))));
}

// ---------- 3D-Video ----------
/** Fertige Videos, nur bis zum Neuladen der Seite. */
const videos = new Map();
const fileName = (title, ext) => `${title.replace(/[^\p{L}\p{N} _-]/gu, "") || "Modell"}.${ext}`;
const saveBlob = (blob, name) => { const url = URL.createObjectURL(blob); h("a", { href: url, download: name }).click(); setTimeout(() => URL.revokeObjectURL(url), 10_000); };
/** Bereich, der ein Video lädt und abspielt. load(format) liefert die Serverantwort. */
function player(id, title, load) {
  const el = h("div"), video = () => el.querySelector("video");
  const show = () => {
    const v = videos.get(id);
    el.replaceChildren(...(v ? [h("video", { src: v.url, controls: true, loop: true, muted: true, autoplay: true, playsInline: true }),
      h("div", { className: "row" }, h("a", { href: v.url, download: fileName(title, v.format) }, "Video herunterladen"))] : []));
  };
  show();
  return { el, at: () => video()?.currentTime ?? 0, async run() {
    // Manche freien Browser spielen kein H.264 ab.
    const format = document.createElement("video").canPlayType('video/mp4; codecs="avc1.640028"') ? "mp4" : "webm", old = videos.get(id);
    el.replaceChildren(h("p", { className: "muted" }, "Das Video wird gerendert. Das dauert meist unter einer Minute."));
    try {
      const blob = await (await load(format)).blob();
      if (old) URL.revokeObjectURL(old.url);
      videos.set(id, { url: URL.createObjectURL(blob), format });
    } finally { show(); }
  } };
}
const num = (v, digits = 1) => v.toLocaleString("de", { maximumFractionDigits: digits });
function printDialog(title, scene, at) {
  const time = h("input", { type: "number", min: 0, max: scene.duration, step: 0.01, value: Math.min(at, scene.duration).toFixed(2), required: true }), out = h("div");
  dialog(`Für den 3D-Druck: ${title}`, h("form", { onsubmit: act(async () => {
    out.replaceChildren(h("p", { className: "muted" }, "Die Datei wird berechnet."));
    try {
      const res = await request("POST", "/stl", { scene, at: Number(time.value) }, auth()), info = JSON.parse(res.headers.get("X-Model-Info"));
      saveBlob(await res.blob(), fileName(title, "stl"));
      out.replaceChildren(h("p", {}, `Größe ${info.size.map((v) => num(v)).join(" × ")} mm, Volumen ${num(info.volume / 1000, 2)} cm³.`),
        h("p", { className: info.watertight ? "muted" : "notice" }, info.watertight ? "Die Oberfläche ist geschlossen, eine Voraussetzung für den Druck." : "Die Oberfläche hat kleine Lücken. Viele Druckprogramme reparieren sie selbst, prüfe es dort vor dem Druck."));
    } catch (e) { out.replaceChildren(); throw e; }
  }) }, field("Zeitpunkt in Sekunden", time, `Zwischen 0 und ${num(scene.duration)}. Voreingestellt ist die Stelle, an der dein Video gerade steht.`),
    h("div", { className: "row" }, h("button", { className: "primary" }, "STL herunterladen"))), out,
    h("small", { className: "muted" }, "Eine STL-Datei enthält keine Farben. Ob Stützen nötig sind und die Wände dick genug sind, zeigt dein Druckprogramm."));
}
function publishModel(title, scene) {
  dialog("In der Galerie veröffentlichen", h("p", {}, "Alle Nutzer können das Modell ansehen, herunterladen und weiterentwickeln. Veröffentlicht wird ohne deinen Namen und ohne Verbindung zu deinem Konto. Schreib deshalb auch in Titel und Beschreibung nichts, was dich verrät."),
    h("form", { onsubmit: act(async (e) => {
      const f = new FormData(e.target), t = f.get("title").trim();
      await anonCreate("/models", { title: t, description: f.get("description"), scene, free: true }, "model", t);
      closeDialog(); toast("In der Galerie veröffentlicht"); go(`gallery:${store.data.keyring.at(-1).id}`);
    }) }, field("Titel", h("input", { name: "title", value: title, required: true, maxLength: 80 })),
      field("Beschreibung (optional)", h("textarea", { name: "description", rows: 3, maxLength: 1000 })),
      h("label", { className: "toggle" }, h("input", { type: "checkbox", required: true }), "Das Modell verletzt keine fremden Rechte, und ich gebe es frei: Jeder darf es ohne Bedingungen nutzen (CC0 1.0)."),
      h("div", { className: "row" }, h("button", { className: "primary" }, "Veröffentlichen"))));
}
function videoCard(c) {
  const edit = h("textarea", { rows: 12, className: "mono", "aria-label": "Modell als JSON", value: JSON.stringify(c.scene, null, 2) });
  const current = () => { try { return JSON.parse(edit.value); } catch { throw new Error("Das geänderte Modell ist kein gültiges JSON."); } };
  const p = player(c.id, c.title, async (format) => { const scene = current(), res = await request("POST", "/video", { scene, format }, auth()); c.scene = scene; store.save(); return res; });
  return h("section", { className: "card" }, h("h4", {}, c.title), p.el,
    h("div", { className: "row" }, h("button", { className: "primary", onclick: act(p.run) }, "Video rendern"),
      h("button", { onclick: act(async () => printDialog(c.title, current(), p.at())) }, "Für den 3D-Druck"),
      h("button", { onclick: act(async () => publishModel(c.title, current())) }, "In der Galerie veröffentlichen")),
    h("details", {}, h("summary", {}, "Modell ansehen und ändern"), edit));
}
const picture = (m) => h("img", { src: `data:image/png;base64,${m.image}`, alt: `Vorschau: ${m.title}`, width: 512, height: 288 });
async function viewGallery(root, id) {
  if (id) return viewModel(root, id);
  const grid = h("div", { className: "tiles" }), more = h("button", { hidden: true, onclick: act(() => load()) }, "Weitere laden"), search = h("input", { type: "search", placeholder: "Galerie durchsuchen", "aria-label": "Galerie durchsuchen" });
  let before, round = 0;
  const load = async (fresh) => {
    const mine = fresh ? ++round : round, rows = await api("GET", `/gallery?${new URLSearchParams({ q: search.value, ...(!fresh && before && { before }) })}`);
    if (mine !== round) return;
    if (fresh) grid.replaceChildren(...(rows.length ? [] : [h("p", { className: "muted" }, search.value ? "Nichts gefunden." : "Noch keine Modelle. Lass dir im Chat eines entwerfen und veröffentliche es als Erstes.")]));
    before = rows.at(-1)?.n; more.hidden = rows.length < 12;
    grid.append(...rows.map((m) => h("button", { className: "item tile", onclick: () => go(`gallery:${m.id}`) }, picture(m), h("strong", {}, m.title))));
  };
  let timer; search.oninput = () => { clearTimeout(timer); timer = setTimeout(() => load(true).catch((e) => toast(e.message)), 250); };
  root.append(h("h1", {}, "Galerie"), h("p", { className: "muted" }, "3D-Modelle, die Nutzer zur freien Verwendung (CC0) veröffentlicht haben."), search, grid, more);
  await load(true).catch((e) => toast(e.message));
}
async function viewModel(root, id) {
  let m;
  try { m = await api("GET", `/gallery/${id}`); } catch (e) { root.append(h("p", {}, e.message), h("button", { onclick: () => go("gallery") }, "Zur Galerie")); return; }
  const own = store.data.keyring.find((k) => k.kind === "model" && k.id === id), p = player(`g:${id}`, m.title, (format) => request("GET", `/gallery/${id}/video?format=${format}`, undefined, auth()));
  const still = videos.has(`g:${id}`) ? null : h("div", { className: "still" }, picture(m));
  root.append(h("button", { className: "link", onclick: () => go("gallery") }, "Zur Galerie"), h("h1", {}, m.title), ...(still ? [still] : []), p.el,
    h("div", { className: "row" }, h("button", { className: "primary", onclick: act(async () => { await p.run(); still?.remove(); }) }, "Video ansehen"), h("button", { onclick: () => printDialog(m.title, m.scene, p.at()) }, "Für den 3D-Druck"),
      h("button", { onclick: () => {
        // Der fremde Titel bleibt in der Oberfläche; an Claude gehen nur die geprüften Formeln.
        const c = { id: crypto.randomUUID(), title: m.title.slice(0, 60), messages: [{ role: "user", content: "Ich möchte ein Modell aus der Galerie weiterentwickeln." }, { role: "assistant", content: "Hier ist das Modell. Was möchtest du ändern?", cards: [{ kind: "video", id: crypto.randomUUID(), title: "Modell aus der Galerie", scene: m.scene }] }] };
        store.data.convs.unshift(c); store.save(); convId = c.id; go("chat");
      } }, "Weiterentwickeln"),
      own ? h("button", { className: "danger", onclick: act(async () => { if (!confirm(`„${m.title}“ aus der Galerie löschen?`)) return; await anon(own.key, "DELETE", `/models/${id}`); dropKey(id); toast("Gelöscht"); go("gallery"); }) }, "Löschen") : reportButton((reason) => api("POST", `/gallery/${id}/report`, { reason }))),
    m.description ? h("p", {}, m.description) : "", h("small", { className: "muted" }, `Veröffentlicht am ${new Date(`${m.day}T12:00`).toLocaleDateString("de")}, frei nutzbar (CC0 1.0)`));
}

// ---------- Weitergeben ----------
const day = (d) => new Date(`${d}T12:00`).toLocaleDateString("de", { weekday: "short", day: "numeric", month: "long" });
const isoIn = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
const STATUS = { abzugeben: "Abzugeben", gesucht: "Gesucht", behalten: "Behalten" };
const listed = (it) => it.listing && store.data.keyring.some((k) => k.id === it.listing);
const expired = (it) => it.best_before && it.best_before < isoIn(0);
/** Vermerkt still; die zurückgegebene Karte erlaubt nur das Rückgängigmachen. */
function noteItem({ id, name, status, keywords = "", best_before }) {
  const inv = store.data.inventory, old = inv.find((x) => x.id === id) ?? inv.find((x) => x.name.toLowerCase() === name.toLowerCase());
  const before = old && { name: old.name, status: old.status, keywords: old.keywords, best_before: old.best_before };
  const it = old ?? { id: crypto.randomUUID() };
  Object.assign(it, { name, status, keywords, best_before });
  if (!old) inv.push(it);
  store.save(); relist(it).then(sync).catch((e) => toast(e.message));
  return { kind: "noted", id: crypto.randomUUID(), item: it.id, name, status, before };
}
async function undoNote(c) {
  const it = store.data.inventory.find((x) => x.id === c.item);
  if (!it) return;
  if (!c.before) return removeItem(it);
  Object.assign(it, c.before); store.save(); await relist(it); await sync();
}
function notePlan({ id, title, day: d, portions, cooling }) {
  const old = store.data.plans.find((x) => x.id === id), p = old ?? { id: crypto.randomUUID() };
  Object.assign(p, { title, day: d, portions, cooling }); if (!old) store.data.plans.push(p); store.save();
  return { kind: "noted", id: crypto.randomUUID(), name: title, status: `geplant am ${day(d)}`, done: "Abnehmer für Übriges stehen im Inventar" };
}
/** Zieht einen Eintrag aus dem anonymen Abgleich zurück; sync stellt ihn bei Bedarf neu ein. */
async function relist(it) {
  if (!it.listing) return;
  const k = store.data.keyring.find((x) => x.id === it.listing);
  if (k) { await anon(k.key, "DELETE", `/seeks/${k.id}`).catch((e) => { if (e.status !== 404) throw e; }); dropKey(k.id); }
  delete it.listing; delete it.until; store.save();
}
async function removeItem(it) { await relist(it); store.data.inventory = store.data.inventory.filter((x) => x !== it); store.save(); }
async function share(it) {
  if (!store.data.settings.region) throw new Error("Bitte zuerst deine Region einstellen.");
  it.until = it.best_before ?? isoIn(60);
  await anonCreate("/listings", { kind: it.status === "gesucht" ? "want" : "offer", title: it.name, keywords: it.keywords ?? "", region: store.data.settings.region, until: it.until, alias: alias(), urgent: Boolean(it.urgent) }, "listing", it.name);
  it.listing = store.data.keyring.at(-1).id; store.save();
}
/** Essens-Interesse und Veranstaltungsangebote stellt der Nutzer ausdrücklich ein; sie hängen nicht am automatischen Abgleich. */
const explicit = (it) => it.foodWish || it.plan;
let syncing = null;
/** Gleicht Abzugebendes und Gesuchtes ab, sofern der Nutzer das eingeschaltet hat. */
function sync() {
  return (syncing ??= (async () => {
    for (const it of store.data.inventory) if (it.until && it.until < isoIn(0)) await relist(it);
    if (!store.data.apps.weitergeben || !store.data.settings.region) return;
    for (const it of [...store.data.inventory]) if ((store.data.settings.autoshare || explicit(it)) && it.status !== "behalten" && !listed(it) && !expired(it)) await share(it);
    await poll();
  })().finally(() => { syncing = null; }));
}
const FOOD = "Übriges Essen";
const foodWish = () => store.data.inventory.find((x) => x.foodWish);
/** Jeder kann Interesse an übrigem Essen einstellen, ohne Nachweis oder Begründung. */
function foodBox() {
  const wish = foodWish(), urgent = h("input", { type: "checkbox", checked: wish?.urgent });
  return h("section", { className: "card" }, h("h4", {}, "Übriges Essen bekommen"),
    h("p", {}, "Bleibt in deiner Region nach einer Veranstaltung Essen übrig, erfährst du es unter „Kontakte“. Das steht allen offen, einen Nachweis brauchst du nicht."),
    h("label", { className: "toggle" }, urgent, "Ich bin gerade besonders darauf angewiesen"),
    h("small", { className: "muted" }, "Freiwillig. Damit wirst du bei vielen Interessierten zuerst berücksichtigt. Es ist mit keinem Namen verknüpft und wird den Veranstaltern nicht angezeigt."),
    h("div", { className: "row" }, h("button", { className: wish ? "" : "primary", onclick: act(async () => {
      if (!store.data.settings.region) throw new Error("Bitte zuerst deine Region einstellen.");
      if (wish) await removeItem(wish);
      const it = { id: crypto.randomUUID(), name: FOOD, status: "gesucht", keywords: "Lebensmittel Buffet Catering", foodWish: true, urgent: urgent.checked };
      store.data.inventory.push(it); store.save(); await share(it); await poll(); toast("Interesse eingestellt"); render();
    }) }, wish ? "Aktualisieren" : "Interesse einstellen"), wish && h("button", { onclick: act(async () => { await removeItem(wish); await poll(); render(); }) }, "Zurückziehen")));
}
/** Bietet Übriges einer Veranstaltung anonym an, ohne ihren Namen zu nennen. */
async function offerFood(p) {
  const it = { id: crypto.randomUUID(), name: `${FOOD} am ${day(p.day)}, etwa ${p.portions} Portionen`, status: "abzugeben", keywords: "Lebensmittel Buffet Catering", best_before: p.day, plan: p.id };
  store.data.inventory.push(it); store.save(); await share(it); await poll();
}
const planActions = (p) => [
  store.data.inventory.some((x) => x.plan === p.id && listed(x)) ? h("span", { className: "badge match" }, "Privatpersonen anonym angeboten")
    : h("button", { onclick: act(async () => { await offerFood(p); toast("Anonym angeboten. Interessierte erscheinen unter „Kontakte“."); render(); }) }, "Auch Privatpersonen anbieten"),
  h("button", { onclick: () => {
    if (running) return toast("Bitte die laufende Antwort abwarten.");
    if (!store.data.settings.research) return toast("Bitte im Chat zuerst „Webrecherche“ einschalten.");
    convId = null; view = "chat"; send(`Welche Stellen im Postleitzahlbereich ${store.data.settings.region} nehmen übriges Essen von Veranstaltungen an? Bitte recherchiere das.`);
  } }, "Weitere Stellen recherchieren")];
const upcomingPlans = () => store.data.plans.filter((p) => p.day >= isoIn(0)).sort((a, b) => a.day.localeCompare(b.day));
function takerInfo(p) {
  const box = h("div", {}, h("p", { className: "muted" }, "Suche Abnehmer"));
  api("POST", "/food/recommend", { region: store.data.settings.region, day: p.day, portions: p.portions, cooling: p.cooling }).then((rows) => box.replaceChildren(
    rows.length ? h("ol", {}, rows.map((r) => h("li", {}, r.profile_id ? h("button", { className: "link", onclick: act(() => openEntry(r.profile_id)) }, r.org) : r.org, `: ${r.reasons.join(", ")}. Kontakt: ${r.contact}`, r.note && h("small", {}, ` ${r.note}`))))
      : h("p", {}, "Für diesen Tag ist noch keine Stelle eingetragen. Lass Claude welche recherchieren oder biete das Essen auch Privatpersonen an."),
    h("small", { className: "muted" }, "Sprich die Übergabe früh ab. Das Essen muss durchgehend gekühlt bleiben, und viele Stellen nehmen nichts an, was offen am Buffet stand."))).catch((e) => box.replaceChildren(e.message));
  return box;
}
/** Empfehlung auf der Startseite: in den letzten drei Wochen vor einer Veranstaltung. */
const planTips = () => store.data.apps.weitergeben && store.data.settings.region ? upcomingPlans().filter((p) => p.day <= isoIn(21) && !p.hidden).slice(0, 2).map((p) => h("section", { className: "card tip" },
  h("h4", {}, `${p.title} am ${day(p.day)}: Wohin mit übrigem Essen?`), takerInfo(p), h("div", { className: "row" }, planActions(p), h("button", { onclick: () => { p.hidden = true; store.save(); render(); } }, "Erledigt")))) : null;
function viewInventory(root) {
  const s = store.data.settings, inv = store.data.inventory, plans = upcomingPlans();
  const name = h("input", { required: true, minLength: 2, maxLength: 100, placeholder: "z. B. Bohrmaschine", "aria-label": "Gegenstand" });
  const status = h("select", { "aria-label": "Status" }, Object.entries(STATUS).map(([v, l]) => h("option", { value: v }, l)));
  const lists = h("div"), fill = (q = "") => lists.replaceChildren(...Object.entries(STATUS).flatMap(([st, label]) => {
    const rows = inv.filter((x) => x.status === st && x.name.toLowerCase().includes(q.toLowerCase())).sort((a, b) => (a.best_before ?? "9").localeCompare(b.best_before ?? "9") || a.name.localeCompare(b.name));
    return [h("h2", {}, `${label} (${rows.length})`), h("div", { className: "list tight" }, rows.map((it) => h("div", { className: "item line" }, h("span", {}, h("strong", {}, it.name),
      it.best_before && h("span", { className: "badge" }, expired(it) ? "abgelaufen" : `bis ${day(it.best_before)}`), listed(it) && h("span", { className: "badge match" }, "Im Abgleich")),
      h("select", { "aria-label": `Status von ${it.name}`, onchange: act(async (e) => { it.status = e.target.value; store.save(); await relist(it); await sync(); render(); }) }, Object.entries(STATUS).map(([v, l]) => h("option", { value: v, selected: v === st }, l))),
      st !== "behalten" && !listed(it) && !s.autoshare && !expired(it) && h("button", { onclick: act(async () => { await share(it); await poll(); render(); }) }, "Abgleichen"),
      h("button", { className: "icon", "aria-label": `${it.name} entfernen`, onclick: act(async () => { if (listed(it) && !confirm("Entfernen? Zugehörige Kontakte und Chats werden gelöscht.")) return; await removeItem(it); await poll(); render(); }) }, "×"))))];
  }));
  fill();
  root.append(h("div", {}, h("h1", {}, "Inventar"), h("p", { className: "muted" }, "Claude führt es nebenbei, wenn du im Chat etwas erwähnst. Es liegt nur in diesem Browser. Andere erfahren nur von Dingen im Abgleich, und zwar Bezeichnung, Suchbegriffe und Region, nicht von wem."),
    h("section", { className: "card" }, h("div", { className: "row" }, h("label", { className: "toggle" }, "Region (erste zwei Ziffern der Postleitzahl)",
      h("input", { className: "region", value: s.region, maxLength: 2, inputMode: "numeric", "aria-label": "Region", onchange: act(async (e) => {
        if (!/^\d{2}$/.test(e.target.value)) { e.target.value = s.region; throw new Error("Bitte zwei Ziffern eingeben."); }
        s.region = e.target.value; store.save(); for (const it of inv) await relist(it); await sync(); render();
      }) }))),
      h("label", { className: "toggle" }, h("input", { type: "checkbox", checked: s.autoshare, onchange: act(async (e) => {
        if (e.target.checked && !s.region) { e.target.checked = false; throw new Error("Bitte zuerst deine Region einstellen."); }
        s.autoshare = e.target.checked; store.save(); if (s.autoshare) await sync(); else for (const it of inv) if (!explicit(it)) await relist(it); await poll(); render();
      }) }), "Abzugebendes und Gesuchtes automatisch anonym abgleichen")), foodBox(),
    plans.length ? [h("h2", {}, "Geplante Veranstaltungen mit Essen"), h("div", { className: "list" }, plans.map((p) => h("div", { className: "item" }, h("strong", {}, `${p.title}, ${day(p.day)}`), h("p", {}, `Etwa ${p.portions} Portionen könnten übrig bleiben${p.cooling ? ", Kühlung nötig" : ""}.`),
      s.region ? takerInfo(p) : h("p", { className: "notice" }, "Stell oben deine Region ein, dann erscheinen hier Abnehmer."),
      h("div", { className: "row" }, s.region && planActions(p), h("button", { onclick: act(async () => { for (const it of inv.filter((x) => x.plan === p.id)) await removeItem(it); store.data.plans = store.data.plans.filter((x) => x !== p); store.save(); await poll(); render(); }) }, "Entfernen")))))] : null,
    h("form", { className: "row", onsubmit: act(async (e) => { noteItem({ name: name.value.trim(), status: status.value }); render(); }) }, name, status, h("button", { className: "primary" }, "Hinzufügen")),
    inv.length > 8 && h("input", { type: "search", placeholder: "Inventar durchsuchen", "aria-label": "Inventar durchsuchen", oninput: (e) => fill(e.target.value) }), lists));
}
async function editTaker(o) {
  const { groups, taker: t } = await api("GET", `/orgs/${o.id}/food`), days = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
  dialog(`Übriges Essen annehmen: ${o.name}`, t && h("p", { className: "notice" }, t.approved ? "Euer Eintrag ist freigegeben. Änderungen werden neu geprüft." : "Euer Eintrag wartet auf Freigabe."),
    h("form", { onsubmit: act(async (e) => {
      const f = new FormData(e.target);
      if (!f.getAll("day").length) throw new Error("Bitte mindestens einen Tag wählen.");
      await api("PUT", `/orgs/${o.id}/food`, { region: f.get("region"), grp: Number(f.get("grp")), days: f.getAll("day").join(""), cooling: f.has("cooling"), portions: Number(f.get("portions")), contact: f.get("contact"), note: f.get("note") });
      closeDialog(); toast("Eingereicht. Die Moderation prüft den Eintrag.");
    }) }, field("Was trifft auf euch zu?", h("select", { name: "grp" }, groups.map((g, i) => h("option", { value: i, selected: t?.grp === i }, g))), "Empfohlen wird in dieser Reihenfolge."),
      field("Region", h("input", { name: "region", value: t?.region ?? store.data.settings.region, required: true, pattern: "\\d{2}", maxLength: 2 }), "Erste zwei Ziffern der Postleitzahl"),
      h("div", { className: "field" }, h("span", {}, "Annahme an"), h("div", { className: "row" }, days.map((d, i) => h("label", { className: "toggle" }, h("input", { type: "checkbox", name: "day", value: (i + 1) % 7, checked: t?.days.includes(String((i + 1) % 7)) }), d)))),
      field("Höchstens Portionen", h("input", { name: "portions", type: "number", min: 1, max: 10000, value: t?.portions ?? 50, required: true })),
      h("label", { className: "toggle field" }, h("input", { type: "checkbox", name: "cooling", checked: t?.cooling }), "Wir können kühlen"),
      field("Kontakt für Absprachen", h("input", { name: "contact", value: t?.contact ?? "", required: true, maxLength: 200 }), "Für Veranstalter sichtbar. Am besten eine Funktionsadresse, keine private."),
      field("Hinweise", h("textarea", { name: "note", rows: 2, value: t?.note ?? "", maxLength: 500 })),
      h("div", { className: "row" }, h("button", { className: "primary" }, "Einreichen"), t && h("button", { type: "button", className: "danger", onclick: act(async () => { await api("DELETE", `/orgs/${o.id}/food`); closeDialog(); toast("Entfernt"); }) }, "Austragen"))));
}

// ---------- Melden und Moderation ----------
const reportButton = (submit, hint = "") => h("button", { onclick: act(async () => {
  const reason = prompt(`${hint}Was stimmt hier nicht?`)?.trim();
  if (reason) { await submit(reason); toast("Danke, die Meldung ist eingegangen."); }
}) }, "Melden");
async function viewReports(root) {
  const list = h("div", { className: "list" }), queue = h("div", { className: "list" }), takers = h("div", { className: "list" }), lage = h("div", { className: "list" }), kinds = { entry: "Öffentlicher Eintrag", seek: "Kontaktgesuch", match: "Kontakt-Chat", model: "3D-Modell" };
  root.append(h("header", {}, h("h1", {}, "Moderation")), h("p", { className: "muted" }, "Wer gemeldet hat, wird nicht gespeichert."), h("h2", {}, "Meldungen"), list, h("h2", {}, "Veranstaltungen zur Freigabe"), queue, h("h2", {}, "Essens-Abnehmer zur Freigabe"), takers, h("h2", {}, "Lagebewertung zur Freigabe"), lage);
  try {
    const [rows, events, food, world] = await Promise.all([api("GET", "/moderation/reports"), api("GET", "/moderation/events"), api("GET", "/moderation/food"), api("GET", "/moderation/tensions")]);
    const judgeTension = (t, approve) => act(async () => { await api("POST", `/moderation/tensions/${t.a}/${t.b}`, { approve }); render(); });
    lage.replaceChildren(...world.drafts.map((t) => h("div", { className: "item" }, tensionInfo(t), h("div", { className: "row" }, h("button", { className: "primary", onclick: judgeTension(t, true) }, "Freigeben"), h("button", { className: "danger", onclick: judgeTension(t, false) }, "Ablehnen")))),
      h("p", { className: "muted" }, world.running ? "Claude recherchiert gerade. Das kann einige Minuten dauern." : "Prüfe vor der Freigabe die Quellen und ob der Text neutral ist."),
      h("div", { className: "row" }, h("button", { disabled: world.running, onclick: act(async () => { await api("POST", "/moderation/tensions/assess"); toast("Recherche gestartet"); render(); }) }, "Lage neu bewerten")));
    const judgeTaker = (t, approve) => act(async () => { if (!approve && !confirm(`„${t.org}“ ablehnen?`)) return; await api("POST", `/moderation/food/${t.org_id}`, { approve }); render(); });
    takers.replaceChildren(...(food.length ? food.map((t) => h("div", { className: "item" }, h("strong", {}, t.org), h("p", {}, `${t.group} · Region ${t.region} · bis ${t.portions} Portionen · ${t.contact}`), t.note && h("p", {}, t.note),
      h("div", { className: "row" }, h("button", { className: "primary", onclick: judgeTaker(t, true) }, "Freigeben"), h("button", { className: "danger", onclick: judgeTaker(t, false) }, "Ablehnen")))) : [h("p", { className: "muted" }, "Nichts zu prüfen.")]));
    const judge = (e, approve) => act(async () => { if (!approve && !confirm(`„${e.title}“ ablehnen und löschen?`)) return; await api("POST", `/moderation/events/${e.id}`, { approve }); render(); });
    queue.replaceChildren(...(events.length ? events.map((e) => h("div", { className: "item" }, h("span", { className: "badge" }, appName(e.app)), eventInfo(e), h("div", { className: "row" }, h("button", { className: "primary", onclick: judge(e, true) }, "Freigeben"), h("button", { className: "danger", onclick: judge(e, false) }, "Ablehnen"))))
      : [h("p", { className: "muted" }, "Nichts zu prüfen. Achte bei Einträgen darauf, dass die Organisation echt ist; im Zweifel dort nachfragen.")]));
    const act2 = (r, remove) => act(async () => { if (remove && !confirm(`„${r.title}“ endgültig entfernen?`)) return; await api("POST", `/moderation/reports/${r.id}`, { remove }); render(); });
    list.replaceChildren(...(rows.length ? rows.map((r) => h("div", { className: "item" }, h("strong", {}, r.title), h("span", { className: "badge" }, kinds[r.kind]),
      h("p", { className: "notice" }, r.reason), h("pre", { className: "excerpt" }, r.excerpt), r.kind === "model" && h("button", { className: "link", onclick: () => go(`gallery:${r.ref_id}`) }, "Modell ansehen"), h("small", {}, r.day),
      h("div", { className: "row" }, h("button", { className: "danger", onclick: act2(r, true) }, r.kind === "match" ? "Kontakt beenden" : "Entfernen"), h("button", { onclick: act2(r, false) }, "In Ordnung"))))
      : [h("p", { className: "muted" }, "Keine offenen Meldungen.")]));
  } catch (e) { toast(e.message); }
}

// ---------- Start ----------
async function start() {
  if (!localStorage.getItem(TOKEN)) return renderLogin();
  try { [me, catalog] = await Promise.all([api("GET", "/me"), api("GET", "/apps")]); }
  catch (e) { if (e.status === 401) localStorage.removeItem(TOKEN); else toast(e.message); return renderLogin(); }
  store.open(me.id); view = "chat"; convId = null; await finishConnect(); render(); poll(); sync().catch(() => {});
}
setInterval(poll, 10_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
start();
