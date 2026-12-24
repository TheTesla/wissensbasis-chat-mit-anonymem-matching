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
export type EventsApp = Base & { kind: "events" };
export type App = PostApp | EventsApp;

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
  kind: "events", id: "begegnung", name: "Begegnung & Kultur",
  tagline: "Bringt Menschen verschiedener Kulturen und Religionen zusammen, um Vorurteile abzubauen, auch Antisemitismus. Mit Veranstaltungen und freiwilligen Gesprächen.",
  permissions: ["Claude darf im Chat passende Veranstaltungen vorschlagen", "Du kannst Gesprächspartner suchen und finden", "Herkunft und Religion werden weder abgefragt noch vermutet"],
}];

/** Themen für Dialog-Gesuche. Feste Auswahl statt Freitext, damit niemand Religion oder Herkunft öffentlich preisgibt. */
export const DIALOG_TOPICS = ["Musik", "Essen und Trinken", "Feste und Bräuche", "Geschichte", "Glaube und Weltanschauung", "Sprachen", "Alltag und Familie"] as const;
export const findApp = (id: string) => APPS.find((a) => a.id === id);
