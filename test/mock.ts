// Einfache Attrappe der Claude API für Tests und Demo. Reagiert auf Stichwörter, denkt nicht.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type Block = { type: string; text?: string; name?: string; input?: unknown; content?: unknown };
type Body = { stream?: boolean; system: string; tools?: { name: string }[]; messages: { role: string; content: string | Block[] }[] };
const text = (t: string) => ({ blocks: [{ type: "text", text: t }], stop: "end_turn" });
const call = (name: string, input: unknown) => ({ blocks: [{ type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, name, input }], stop: "tool_use" });

function answer(b: Body) {
  if (b.tools?.some((t) => t.name === "web_search") && b.system.includes("Länderpaaren")) {
    const url = "https://example.org/lage", p = (a: string, c: string, level: number, sources = [url]) => ({ a, b: c, level, summary: "Demo-Einschätzung (simuliert).", sources });
    return { stop: "end_turn", blocks: [
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_2", content: [{ type: "web_search_result", url, title: "Lage", encrypted_content: "x", page_age: null }] },
      { type: "text", text: JSON.stringify({ pairs: [p("TV", "NR", 3), p("TV", "FJ", 1, ["https://erfunden.example/"]), p("TV", "ZZ", 1)] }) }] };
  }
  if (b.tools?.some((t) => t.name === "web_search")) {
    const update = (b.messages[0].content as string).includes("bereits diesen Artikel");
    const url = "https://example.org/drucker";
    return { stop: "end_turn", blocks: [
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "open source 3d printer" } },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url, title: "Beispiel", encrypted_content: "x", page_age: null }] },
      { type: "text", text: JSON.stringify({ publishable: !/Privatperson/.test(b.messages[0].content as string), title: "Open-Source-3D-Drucker",
        body: update ? "Demo-Artikel, geprüft." : "Demo-Artikel, erfundener Inhalt.", valid_days: 30,
        sources: [{ title: "Beispiel", url }, { title: "Erfunden", url: "https://erfunden.example/" }] }) }] };
  }
  if (b.system.startsWith("Übersetze")) return text(`Übersetzt: ${JSON.parse(b.messages[0].content as string).message}`);
  if (!b.stream) {
    const { title, body } = JSON.parse(b.messages[0].content as string);
    return text(JSON.stringify({ title, body: body.replace(/\b(in|aus) [A-ZÄÖÜ]\p{L}+/gu, "$1 einer Stadt"), removed: ["Ortsangaben"], risks: [] }));
  }
  const has = (n: string) => b.tools?.some((t) => t.name === n);
  const lastUser = b.messages.findLastIndex((m) => typeof m.content === "string");
  const q = b.messages[lastUser].content as string;
  const done = b.messages.slice(lastUser + 1).flatMap((m) => m.content as Block[]);
  const result = (name: string) => {
    const i = done.findIndex((x) => x.name === name);
    return i < 0 ? undefined : String(done.slice(i).find((x) => x.type === "tool_result")?.content);
  };
  const words = (q.match(/\p{L}{5,}/gu) ?? ["nichts"]).join(" ");
  if (/^ich suche/i.test(q) && has("propose_contact_seek") && !result("propose_contact_seek"))
    return call("propose_contact_seek", { topic: q.replace(/^ich suche /i, "").slice(0, 80), description: q });
  if (/zahnrad/i.test(q) && has("preview_video")) {
    const scene = { lets: [{ name: "r", expr: "hypot(x, y)" }, { name: "a", expr: "atan2(y, x) - t" }], material: /kaputt/i.test(q) && !result("preview_video") ? "r <" : "r > 4 && r < 20 + 2*sin(12*a) && abs(z) < 4 ? 1 : 0",
      extent: 25, duration: 0.4, camera: { distance: "75", azimuth: "20*t", elevation: "40" }, colors: [{ material: 1, rgb: "#d98e2b" }] };
    if (!done.some((x) => x.type === "tool_result" && Array.isArray(x.content))) return call("preview_video", scene);
    if (!result("offer_video")) return call("offer_video", { title: "Zahnrad" });
  }
  if (/bohrmaschine/i.test(q) && has("note_item") && !result("note_item"))
    return call("note_item", { name: "Bohrmaschine", status: /brauche keine/i.test(q) ? "abzugeben" : "behalten", keywords: "Bohrer Schlagbohrmaschine" });
  if (/sommerfest/i.test(q) && has("note_plan") && !result("note_plan"))
    return call("note_plan", { title: "Sommerfest", day: new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10), portions: 40, cooling: true });
  if (/klezmer/i.test(q) && has("list_events")) {
    const r = result("list_events");
    if (r === undefined) return call("list_events", {});
    if (r.startsWith("[") && result("suggest_event") === undefined) return call("suggest_event", { event_id: JSON.parse(r)[0].id });
  }
  if (/formuliere/i.test(q) && has("draft_post") && !result("draft_post"))
    return call("draft_post", { app_id: "linkedin", text: "Demo-Entwurf (simuliert).\n\nWiederverwenden schlägt Neukauf. #OpenSource" });
  if (/gelernt/i.test(q) && has("suggest_post") && !result("suggest_post"))
    return call("suggest_post", { app_id: "linkedin", topic: "Wiederverwenden schlägt Neukauf" });
  if (has("find_contact_seekers")) {
    const r = result("find_contact_seekers");
    if (r === undefined) return call("find_contact_seekers", { keywords: words });
    if (r.startsWith("[") && result("suggest_contact") === undefined) return call("suggest_contact", { seek_id: JSON.parse(r)[0].id });
  }
  if (/merk|wiki/i.test(q) && !result("propose_wiki_entry")) return call("propose_wiki_entry", { title: words.slice(0, 50), body: q });
  const found = result("wiki_search");
  if (found === undefined) return call("wiki_search", { query: words });
  if (has("web_research") && /drucker|privatperson|nehmen übriges essen/i.test(q) && result("web_research") === undefined) {
    const hit = found.startsWith("[") ? JSON.parse(found).find((e: { research?: string }) => e.research) : undefined;
    return call("web_research", { question: /privatperson/i.test(q) ? "Wer ist diese Privatperson?" : /essen/i.test(q) ? "Welche Stellen im Postleitzahlbereich 01 nehmen übriges Essen an?" : "Welche Open-Source-3D-Drucker gibt es?", ...(hit && { entry_id: hit.id }) });
  }
  const titles = found.startsWith("[") ? JSON.parse(found).map((e: { title: string }) => `[[${e.title}]]`).join(", ") : "nichts";
  return text(`**Demo-Antwort** ohne echtes Modell. Im Wiki gefunden: ${titles}.`);
}

export async function startMock() {
  const requests: Body[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as Body;
    requests.push(body);
    const { blocks, stop } = answer(body);
    const msg = { id: "msg_mock", type: "message", role: "assistant", model: "mock", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!body.stream) return void res.setHeader("content-type", "application/json").end(JSON.stringify({ ...msg, content: blocks, stop_reason: stop }));
    res.setHeader("content-type", "text/event-stream");
    const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    ev("message_start", { message: { ...msg, content: [], stop_reason: null } });
    blocks.forEach((b: any, index) => {
      ev("content_block_start", { index, content_block: b.type === "text" ? { type: "text", text: "" } : b.input ? { ...b, input: {} } : b });
      const deltas = b.type === "text" ? b.text.match(/.{1,12}/gsu).map((t: string) => ({ type: "text_delta", text: t })) : b.input ? [{ type: "input_json_delta", partial_json: JSON.stringify(b.input) }] : [];
      for (const delta of deltas) ev("content_block_delta", { index, delta });
      ev("content_block_stop", { index });
    });
    ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
    ev("message_stop", {});
    res.end();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = "mock";
  return { server, requests };
}
