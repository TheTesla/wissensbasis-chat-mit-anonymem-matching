import { createDecipheriv } from "node:crypto";

/** Gegenstück zu public/e2e.js. Der Server kennt keine Schlüssel und sieht nur dieses Format. */
export const SEALED = /^v1\.[\w-]{22}\.[\w-]{363,17000}$/;
export const PUBLIC_KEY = /^B[\w-]{86}$/;

/**
 * Öffnet eine gemeldete Nachricht mit dem mitgeschickten Nachrichtenschlüssel. Entschlüsselt wird der
 * gespeicherte Text, deshalb lässt sich der Gegenseite mit einer Meldung nichts unterschieben.
 */
export function openReported(body: string, key: string): string | null {
  try {
    const ct = Buffer.from(body.split(".")[2], "base64url");
    const d = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64url"), Buffer.alloc(12), { authTagLength: 16 });
    d.setAuthTag(ct.subarray(-16));
    const padded = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
    return padded.subarray(0, padded.lastIndexOf(0x80)).toString("utf8");
  } catch { return null; }
}
