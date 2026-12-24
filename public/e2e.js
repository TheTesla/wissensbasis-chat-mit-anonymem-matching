// Ende-zu-Ende-Verschlüsselung der Kontakt-Chats, nur mit Bordmitteln des Browsers (Web Crypto).
// ECDH P-256 je Kontakt, daraus per HKDF-SHA-256 ein eigener Schlüssel für jede Nachricht, AES-256-GCM.
// Eigene Nachrichtenschlüssel erlauben es, beim Melden einzelne Nachrichten offenzulegen, ohne spätere preiszugeben.
const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true });
const CURVE = { name: "ECDH", namedCurve: "P-256" }, VERSION = "v1", BLOCK = 256;
const b64 = (buf) => btoa(Array.from(new Uint8Array(buf), (x) => String.fromCharCode(x)).join("")).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unb64 = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

export async function newPair() {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(CURVE, true, ["deriveBits"]);
  return { priv: await crypto.subtle.exportKey("jwk", privateKey), pub: b64(await crypto.subtle.exportKey("raw", publicKey)) };
}
/** Zahlen zum Vergleichen. Stimmen sie auf beiden Seiten überein, hat niemand die Schlüssel ausgetauscht. */
export async function safetyCode(a, b) {
  const v = new DataView(await crypto.subtle.digest("SHA-256", enc.encode([a, b].sort().join("|"))));
  return Array.from({ length: 8 }, (_, i) => String(v.getUint32(i * 4) % 100_000).padStart(5, "0")).join(" ");
}
/** own = eigenes Schlüsselpaar, peer = öffentlicher Schlüssel der Gegenseite. */
export async function session(matchId, own, peer) {
  const priv = await crypto.subtle.importKey("jwk", own.priv, CURVE, false, ["deriveBits"]);
  const pub = await crypto.subtle.importKey("raw", unb64(peer), CURVE, false, []);
  const root = await crypto.subtle.importKey("raw", await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256), "HKDF", false, ["deriveBits"]);
  // Absender und Empfänger stecken im Schlüssel: Der Server kann eine Nachricht nicht als die der anderen Seite ausgeben.
  const bits = (mine, salt) => crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt,
    info: enc.encode(["wissensnetz-chat", VERSION, matchId, ...(mine ? [own.pub, peer] : [peer, own.pub])].join("|")) }, root, 256);
  // Der feste IV ist zulässig, weil jeder Schlüssel dank zufälligem Salz nur für eine Nachricht gilt.
  const cipher = { name: "AES-GCM", iv: new Uint8Array(12) };
  const aes = (raw, use) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, [use]);
  const parse = (body) => { const [v, salt, ct] = body.split("."); if (v !== VERSION || !ct) throw new Error("Unbekanntes Format"); return [unb64(salt), unb64(ct)]; };
  return {
    async seal(text) {
      const raw = enc.encode(text), padded = new Uint8Array(Math.ceil((raw.length + 1) / BLOCK) * BLOCK), salt = crypto.getRandomValues(new Uint8Array(16));
      // Auffüllen, damit die Länge weniger verrät.
      padded.set(raw); padded[raw.length] = 0x80;
      return `${VERSION}.${b64(salt)}.${b64(await crypto.subtle.encrypt(cipher, await aes(await bits(true, salt), "encrypt"), padded))}`;
    },
    async open(body, mine) {
      const [salt, ct] = parse(body);
      const padded = new Uint8Array(await crypto.subtle.decrypt(cipher, await aes(await bits(mine, salt), "decrypt"), ct));
      return dec.decode(padded.subarray(0, padded.lastIndexOf(0x80)));
    },
    /** Schlüssel genau dieser Nachricht, um sie der Moderation zu zeigen. */
    reveal: async (body, mine) => b64(await bits(mine, parse(body)[0])),
  };
}
