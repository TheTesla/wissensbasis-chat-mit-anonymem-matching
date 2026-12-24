/**
 * Katalog der installierbaren Apps. Eine App besteht aus Daten (Texte und Schreibhinweise) und
 * optional einer Verbindung zu einem Dienst. Es wird kein fremder Code nachgeladen: Neue Apps
 * kommen per Pull Request hierher. Claude kann nur vorschlagen und entwerfen; veröffentlicht
 * wird ausschließlich über POST /api/apps/:id/publish, also durch den Klick des Nutzers.
 */
export type Connection = { token: string; author: string; name: string; expires: number };
export type Connector = {
  configured(): boolean;
  authorizeUrl(state: string): string;
  connect(code: string): Promise<Connection>;
  publish(c: Pick<Connection, "token" | "author">, text: string): Promise<{ url: string | null }>;
};
type Base = { id: string; name: string; tagline: string; permissions: string[] };
export type PostApp = Base & {
  kind: "post";
  post: { label: string; maxLength: number; style: string };
  openUrl: string;
  connector: Connector;
};
/** Gemeinschafts-App mit Veranstaltungen und Dialog-Gesuchen. */
export type EventsApp = Base & {
  kind: "events";
  /** Kurzer, unverfänglicher Name fürs Menü: Er ist auch für andere am Bildschirm sichtbar. */
  nav: string;
  /** Feste Auswahl statt Freitext, damit niemand Religion, Herkunft oder Identität ungewollt preisgibt. */
  topics: string[];
  seek: { heading: string; intro: string; body: string };
  note?: string;
  /** Gesuche nennen freiwillig das eigene Land und werden über Grenzen hinweg abgeglichen (peace.ts). */
  borders?: boolean;
  /** Ermutigung, selbst eine Gruppe zu gründen. */
  organize?: string;
  prompt: string;
};
/** Inventar im Browser, anonymer Abgleich von Angebot und Gesuch, Abnehmer für übriges Essen. */
export type ReuseApp = Base & { kind: "reuse"; nav: string; prompt: string };
/** Animierte 3D-Modelle aus Formeln, gerendert mit xyzcadrs (video.ts). */
export type VideoApp = Base & { kind: "video"; prompt: string };
export type App = PostApp | EventsApp | ReuseApp | VideoApp;

/** Fehler, dessen Text der Nutzer sehen darf. */
export class AppError extends Error {}

const env = (k: string) => process.env[k] || "";
const redirect = (id: string) => `${env("PUBLIC_URL").replace(/\/$/, "")}/apps/${id}/callback`;

async function call(url: string, init: RequestInit) {
  let res: Response;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }); }
  catch { throw new AppError("LinkedIn hat nicht geantwortet. Sieh bitte dort nach, ob der Vorgang trotzdem ausgeführt wurde."); }
  if (res.ok) return res;
  console.error("LinkedIn-Fehler:", res.status, new URL(url).pathname);
  if (res.status === 401) throw new AppError("Die Verbindung zu LinkedIn ist abgelaufen. Bitte unter „Apps“ neu verbinden.");
  if (res.status === 429) throw new AppError("LinkedIn nimmt gerade keine weiteren Beiträge an. Bitte später erneut versuchen.");
  throw new AppError(`LinkedIn hat die Anfrage abgelehnt (${res.status}).`);
}

/** LinkedIns "little text": Sonderzeichen maskieren, sonst wird der Beitrag abgelehnt oder abgeschnitten. */
export function littleText(text: string) {
  return text.split(/((?<![\p{L}\p{N}_#])#[\p{L}\p{N}]+(?!_))/u).map((part, i) =>
    i % 2 ? `{hashtag|\\#|${part.slice(1)}}` : part.replace(/[|{}@[\]()<>#\\*_~]/g, "\\$&")).join("");
}

const linkedin: Connector = {
  configured: () => Boolean(env("LINKEDIN_CLIENT_ID") && env("LINKEDIN_CLIENT_SECRET") && env("PUBLIC_URL")),
  authorizeUrl: (state) => "https://www.linkedin.com/oauth/v2/authorization?" + new URLSearchParams({
    response_type: "code", client_id: env("LINKEDIN_CLIENT_ID"), redirect_uri: redirect("linkedin"), state, scope: "openid profile w_member_social",
  }),
  async connect(code) {
    const t = await (await call("https://www.linkedin.com/oauth/v2/accessToken", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect("linkedin"), client_id: env("LINKEDIN_CLIENT_ID"), client_secret: env("LINKEDIN_CLIENT_SECRET") }),
    })).json() as { access_token: string; expires_in: number };
    const me = await (await call("https://api.linkedin.com/v2/userinfo", { headers: { Authorization: `Bearer ${t.access_token}` } })).json() as { sub: string; name?: string };
    return { token: t.access_token, author: `urn:li:person:${me.sub}`, name: me.name ?? "LinkedIn-Konto", expires: Date.now() + t.expires_in * 1000 };
  },
  async publish({ token, author }, text) {
    const res = await call("https://api.linkedin.com/rest/posts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Restli-Protocol-Version": "2.0.0",
        // LinkedIn schaltet Versionen nach gut einem Jahr ab, daher einstellbar.
        "LinkedIn-Version": env("LINKEDIN_VERSION") || "202611",
      },
      body: JSON.stringify({
        author, commentary: littleText(text), visibility: "PUBLIC", lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      }),
    });
    const id = res.headers.get("x-restli-id");
    return { url: id ? `https://www.linkedin.com/feed/update/${encodeURIComponent(id)}` : null };
  },
};

export const APPS: App[] = [{
  kind: "post", id: "linkedin", name: "LinkedIn", tagline: "Macht aus guten Gesprächen Beiträge. Du prüfst und gibst frei.",
  permissions: ["Claude darf im Chat Beiträge vorschlagen und entwerfen", "Nach dem Verbinden: Beiträge in deinem Namen veröffentlichen, nur nach deiner Freigabe", "Dein LinkedIn-Name und deine Mitgliedskennung werden gelesen"],
  post: {
    label: "LinkedIn-Post", maxLength: 3000,
    style: "Reiner Text ohne Markdown. Die ersten zwei Zeilen tragen die Kernaussage. Ein Gedanke, konkret und in der Ich-Form, kurze Absätze, 600 bis 1300 Zeichen, höchstens drei passende Hashtags am Ende. Keine Werbefloskeln, keine erfundenen Erlebnisse, Zahlen oder Erfolge.",
  },
  openUrl: "https://www.linkedin.com/feed/", connector: linkedin,
}, {
  // Der Zweck steht bewusst offen in der Beschreibung: Niemand soll unbemerkt beeinflusst werden.
  kind: "events", id: "begegnung", name: "Begegnung & Vielfalt", nav: "Begegnung",
  tagline: "Bringt Menschen zusammen, die sich sonst selten begegnen, um Vorurteile abzubauen: gegen Antisemitismus, Rassismus und Queerfeindlichkeit. Mit Veranstaltungen und freiwilligen Gesprächen.",
  permissions: ["Claude darf im Chat passende Veranstaltungen vorschlagen", "Du kannst Gesprächspartner suchen und finden", "Religion, Herkunft, sexuelle Orientierung und Geschlechtsidentität werden weder abgefragt noch vermutet"],
  topics: ["Musik", "Essen und Trinken", "Feste und Bräuche", "Geschichte", "Glaube und Weltanschauung", "Sprachen", "Migration und Ankommen", "Queeres Leben", "Alltag und Familie"],
  seek: {
    heading: "Ins Gespräch kommen", body: "Möchte Menschen mit anderem Hintergrund kennenlernen und sich austauschen.",
    intro: "Hier suchen Menschen den Austausch über Unterschiede hinweg.",
  },
  prompt: "Sie bringt Menschen unterschiedlicher Kultur, Religion, Herkunft und Lebensweise zusammen, um Vorurteile abzubauen. Anlässe sind Gespräche über Musik, Essen, Geschichte, Feste, Religion, Kultur, Reisen oder Freizeit.",
}, {
  kind: "events", id: "queer", name: "Queer verbunden", nav: "Verbunden",
  tagline: "Für LGBTQIA+ Personen: Leute kennenlernen, Treffen finden und sich zusammentun. Freundinnen und Freunde der Community sind willkommen.",
  permissions: ["Claude darf im Chat passende Treffen und Kontakte vorschlagen", "Du kannst anonym Anschluss suchen und finden", "Dass du die App nutzt, wird beim Chatten an Server und Claude API übertragen, auf unserem Server aber nicht gespeichert", "Sexuelle Orientierung und Geschlechtsidentität werden weder abgefragt noch vermutet"],
  topics: ["Freundschaften", "Coming-out", "Trans und nichtbinär", "Regenbogenfamilie", "Kultur und CSD", "Sport und Freizeit", "Engagement und Ehrenamt", "Gruppe gründen"],
  seek: {
    heading: "Leute finden", body: "Sucht Anschluss und Austausch in der queeren Community.",
    intro: "Hier suchen Menschen Anschluss in der Community.",
  },
  note: "Ab 18 Jahren. Wem du was über dich erzählst, entscheidest du. Trefft euch beim ersten Mal an einem öffentlichen Ort und gebt Namen, Adresse und Arbeitgeber nicht vorschnell weiter. An einem gemeinsam genutzten Gerät können andere sehen, dass diese App installiert ist.",
  organize: "Gemeinsam seid ihr sichtbarer: Gründet eine Gruppe, ladet andere mit einem Code ein, sammelt Wissen im gemeinsamen Wiki und tragt Treffen ein. Die Mitgliedschaft ist an eurem Konto gespeichert, ein Benutzername ohne Klarnamen ist deshalb sinnvoll.",
  prompt: "Sie hilft LGBTQIA+ Personen, sich zu vernetzen und zu organisieren. Sucht der Nutzer Anschluss, möchte er etwas bewegen oder spricht er selbst queere Themen an, ermutige ihn freundlich: zu einer Veranstaltung, einem anonymen Gesuch in der App oder dazu, unter „Organisationen“ eine eigene Gruppe zu gründen. Auch Verbündete nutzen die App, schließe also nie aus ihr auf den Nutzer. Dränge nie zu einem Coming-out oder dazu, sich jemandem zu zeigen; ob das sicher ist, kann nur er beurteilen.",
}, {
  kind: "events", id: "frieden", name: "Menschen statt Fronten", nav: "Grenzenlos", borders: true,
  tagline: "Bringt Menschen aus verschiedenen Ländern ins Gespräch, besonders dort, wo Regierungen verfeindet sind. Wer sich kennt, lässt sich schwerer gegeneinander aufhetzen.",
  permissions: ["Claude darf im Chat passende Veranstaltungen und Gesuche vorschlagen", "Dein Gesuch nennt anonym das Land, das du selbst auswählst, und wird automatisch mit Gesuchen aus anderen Ländern abgeglichen", "Auf Knopfdruck übersetzt Claude eine Nachricht; nur dann geht sie an die Claude API", "Claude vermutet nie, woher du kommst oder wie du politisch denkst"],
  topics: ["Alltag und Familie", "Arbeit und Beruf", "Musik und Film", "Essen und Kochen", "Sport", "Sprachen lernen", "Handwerk und Technik", "Natur und Reisen", "Frieden und Zukunft"],
  seek: {
    heading: "Menschen aus anderen Ländern", body: "Möchte Menschen aus anderen Ländern kennenlernen und sich austauschen.",
    intro: "Hier suchen Menschen den Austausch über Landesgrenzen.",
  },
  note: "In manchen Ländern kann der Kontakt zu Menschen aus einem verfeindeten Land verfolgt werden, und Internetverkehr wird überwacht. Diese App kann dich davor nicht schützen. Informiere dich vorher und lass es im Zweifel. Schreib nichts über Militär, Standorte, deinen vollen Namen oder deinen Arbeitgeber, schick kein Geld, und melde, wer danach fragt.",
  organize: "Ihr wollt mehr als einzelne Gespräche? Gründet eine Gruppe, etwa für eine Städtepartnerschaft, einen Austausch unter Kollegen oder einen Sprachtreff, und tragt Veranstaltungen ein.",
  prompt: "Sie bringt Menschen verfeindeter oder einander fremder Länder ins Gespräch. Anlässe sind Gespräche über Krieg und Frieden, andere Länder, Reisen oder Sprachen. Nimm Angst und Trauer ernst, bevor du etwas vorschlägst, und dränge niemanden, der unter einem Krieg leidet, zum Austausch mit der anderen Seite. Bleib zwischen Bevölkerungen unparteiisch, ohne belegte Tatsachen zu verwischen. Könnte ein Kontakt für den Nutzer in seinem Land gefährlich sein, sag das zuerst. Versprich nicht, dass solche Gespräche Kriege verhindern.",
}, {
  kind: "reuse", id: "weitergeben", name: "Weitergeben", nav: "Inventar",
  tagline: "Führt nebenbei Buch, was du hast, abgeben möchtest oder suchst, und bringt es mit anderen zusammen. Findet auch rechtzeitig Abnehmer für übriges Essen von Veranstaltungen.",
  permissions: ["Claude vermerkt im Chat erwähnte Dinge ohne Rückfrage in deinem Inventar; es liegt nur in diesem Browser und du kannst alles ändern", "Das Inventar geht beim Chatten an Server und Claude API, damit nichts doppelt vermerkt wird, auf unserem Server wird es nicht gespeichert", "Anonym abgeglichen werden nur Dinge, die du abgeben willst oder suchst, und erst nachdem du es im Inventar einschaltest"],
  prompt: `Der Nutzer hat die App "Weitergeben" installiert. Sie schont Ressourcen, indem Dinge und Essen weitergegeben statt weggeworfen werden.
- Erwähnt er beiläufig Gegenstände, die ihm gehören und die für andere nützlich sein könnten, vermerke sie still mit note_item. Status "behalten" ist die Regel; "abzugeben" nur, wenn er sagt, dass er etwas nicht mehr braucht oder übrig hat; "gesucht" nur, wenn er etwas braucht. Übrige Lebensmittel bekommen best_before.
- Frage nie nach, um das Inventar zu vervollständigen, und kommentiere Vermerke nicht. Beachte die vorhandene Liste, statt doppelt zu vermerken.
- Nicht vermerken: Medikamente, Waffen, Ausweise, Geld, Wertanlagen, Intimes, Sachen anderer.
- Plant er eine Veranstaltung mit Essen, vermerke sie mit note_plan, sobald der Termin feststeht. Suche mit find_food_takers Abnehmer für Übriges und empfiehl sie einmal, am besten Wochen vorher, mit der Bitte um frühzeitige Absprache. Nenne die Gründe der Reihenfolge. Hilf zuerst, Mengen passend zu planen, damit wenig übrig bleibt.
- Ist keine Stelle eingetragen und steht web_research zur Verfügung, recherchiere allgemein, welche Stellen im Postleitzahlbereich übriges Essen von Veranstaltungen annehmen (etwa Tafeln, Foodsharing, Unterkünfte, Bahnhofsmission), mit öffentlichen Kontaktdaten und Bedingungen. Der grobe Postleitzahlbereich ist dafür als Ortsangabe erlaubt, die Veranstaltung selbst nicht nennen. Weise darauf hin, dass sich diese Stellen hier auch selbst eintragen können.
- Weise bei Essen knapp auf durchgehende Kühlung hin und darauf, dass viele Stellen nichts annehmen, was offen am Buffet stand.
- Vermute nie, dass jemand bedürftig ist.`,
}, {
  kind: "video", id: "video", name: "3D-Video",
  tagline: "Claude entwirft animierte 3D-Modelle und macht daraus kurze Videos und Dateien für den 3D-Druck, zum Beispiel ein drehendes Zahnrad oder ein wachsendes Bauteil. In der Galerie teilen Nutzer ihre Modelle. Gerendert wird mit dem freien Programm xyzcadrs.",
  permissions: ["Claude darf auf deinen Wunsch 3D-Modelle entwerfen und Vorschaubilder davon ansehen", "Gerendert wird auf unserem Server; Modell und Video werden dort nicht gespeichert, außer du veröffentlichst sie in der Galerie", "Das Modell bleibt in deinem Browser, das Video nur, wenn du es herunterlädst"],
  prompt: `Der Nutzer hat die App "3D-Video" installiert. Möchte er etwas als 3D-Modell oder Animation sehen, oder erklärt eine Animation seine Frage deutlich besser als Text, entwirf eine Szene.
- Rufe preview_video auf und sieh dir die beiden Bilder genau an: Stimmen Form, Proportionen, Bewegung und Bildausschnitt? Verbessere und prüfe erneut, höchstens fünfmal. Rufe dann offer_video auf. Der Nutzer startet das Rendern selbst; behaupte nie, das Video sei schon fertig.
- Formeln: + - * / % (immer positiv) ^, Vergleiche, && || !, Bedingung ? a : b, pi und die Funktionen sin cos tan asin acos atan atan2 sqrt abs min max hypot floor ceil round exp ln sign mod pow if. Winkel im Bogenmaß. Es gibt keine Schleifen; Wiederholungen gehen mit mod oder Symmetrie.
- Körper sind Bedingungen, etwa hypot(x,y,z)<10 ? 1 : 0. Vereinigung mit ||, Schnitt mit &&, Abzug mit && !. Bewegung entsteht, indem Koordinaten oder Maße von t abhängen; zum Drehen um z: xr = x*cos(w)+y*sin(w), yr = -x*sin(w)+y*cos(w).
- Nur ein zusammenhängender Körper wird gezeichnet. Verbinde Teile, etwa über eine Grundplatte. Strukturen unter etwa extent/30 werden unsauber.
- z zeigt nach oben. Ruhige Bewegungen und eine langsame Kamera wirken am besten.
- Ist das Modell für den 3D-Druck gedacht, achte auf flache Standfläche, Wandstärken ab etwa 1,2 mm und Überhänge unter 45 Grad. Auf der Karte kann der Nutzer eine STL-Datei laden und das Modell in der Galerie veröffentlichen; du selbst kannst das nicht.
- Entwirf keine Waffen und keine Teile dafür.
- Zahlen und Maße aus der Wirklichkeit nur übernehmen, wenn du sie kennst; sonst sag, dass das Modell vereinfacht ist.
- Bei Änderungswünschen geh von der Szene in der letzten App-Notiz aus.`,
}];
export const COMMUNITIES = APPS.filter((a) => a.kind === "events");

export const findApp = (id: string) => APPS.find((a) => a.id === id);
