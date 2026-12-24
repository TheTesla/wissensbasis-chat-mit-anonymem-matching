# Wissensnetz

Webchat mit Claude, persönlichem und geteiltem Wiki, lokalem Profil und anonymer Kontaktvermittlung. Lauffähiger Prototyp, noch nicht für den öffentlichen Betrieb geeignet (siehe „Vor dem Start“).

## Starten

Benötigt Node.js ab 22.18.

```bash
npm install
npm run demo        # ohne API-Zugang, Antworten sind simuliert

cp .env.example .env
ant auth login      # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
npm start           # http://127.0.0.1:3000

npm test && npm run typecheck
```

Den Kontaktablauf testest du mit zwei Browserprofilen: In A „Kontaktvorschläge“ einschalten und ein Gesuch aufgeben, in B ebenfalls einschalten und das Thema ansprechen.

## Was liegt wo?

| Daten | Ort | Wer kann sie sehen |
|---|---|---|
| Profil, Chatverlauf, Schlüsselbund | nur Browser (`localStorage`, unverschlüsselt) | Nutzer; Claude API, soweit im Chat gesendet |
| Privater Wiki-Eintrag | Server, am Konto | Nutzer, technisch auch der Betreiber |
| Organisationseintrag | Server | Mitglieder (lesen und bearbeiten), Betreiber |
| Öffentlicher Eintrag | Server, mit Name oder anonym | alle angemeldeten Nutzer |
| Gesuch, Treffer, Kontakt-Chat | Server, nur an anonymen Schlüsseln | Beteiligte, technisch auch der Betreiber |

## Mehrere Schlüssel, ein Nutzer

Jeder anonyme Beitrag, jedes Gesuch und jeder Treffer bekommt im Browser einen eigenen Zufallsschlüssel. Die Datenbank speichert nur dessen Hash. Welche Schlüssel zusammengehören, steht ausschließlich im Schlüsselbund des Browsers.

Gegen Spam holt der Browser mit Anmeldung ein Einmal-Ticket ohne Nutzerkennung und löst es in einer getrennten Anfrage ohne Anmeldung ein.

**Grenze:** Das schützt bei Einsicht in die Datenbank und gegenüber anderen Nutzern. Ein Betreiber, der Anfragen live mitschneidet, könnte über IP-Adresse und Zeitpunkt trotzdem Zusammenhänge herstellen. Dagegen helfen blind signierte Tickets und ein Relay.

## Kontaktablauf

1. A gibt ein anonymes Gesuch auf.
2. B hat „Kontaktvorschläge“ eingeschaltet (Voreinstellung: aus) und spricht das Thema an. Claude sucht passende Gesuche und beurteilt, ob sie wirklich passen.
3. B sieht eine Karte. A erfährt nur, dass das Thema angesprochen wurde.
4. Stimmen beide zu, entsteht ein Match mit Chat. Eine Ablehnung wird der anderen Seite nicht angezeigt.

## API

Die Weboberfläche nutzt dieselbe API. Konto-Aufrufe senden `Authorization: Bearer <token>`, anonyme Aufrufe unter `/api/anon` stattdessen `X-Anon-Key: <64 Hex-Zeichen>`.

| Aufruf | Zweck |
|---|---|
| `POST /api/register`, `/login`, `/logout` | Konto, liefert `token` |
| `GET`, `DELETE /api/me` | Konto ansehen, löschen |
| `POST /api/orgs`, `/orgs/join`; `DELETE /api/orgs/:id/membership` | Organisationen |
| `GET /api/entries?q=&scope=`, `POST`; `GET`, `PUT`, `DELETE /api/entries/:id` | Wiki |
| `POST /api/chat` | `{messages, profile?, contacts?}`, antwortet als Server-Sent Events: `text`, `status`, `proposal`, `contact`, `notice`, `error`, `done` |
| `POST /api/anonymize` | `{title, body}` anonymisiert formulieren |
| `POST /api/tickets` | Ticket für anonymes Schreiben |
| `POST /api/anon/entries`, `/seeks`, `/matches`; `DELETE …/:id` | Anonyme Beiträge, Gesuche, Treffer |
| `GET /api/anon/matches`; `POST …/:id/decision`; `GET`, `POST …/:id/messages` | Treffer und Kontakt-Chat |

## Vor dem Start

- HTTPS über einen Reverse Proxy (`trust proxy` in Express setzen, sonst teilen sich alle Nutzer eine IP-Begrenzung) und dort keine IP-Adressen protokollieren.
- Datenschutzerklärung, Auftragsverarbeitung mit Anthropic und eine rechtliche Prüfung nach DSGVO. Claude Opus 5.6 setzt eine Datenaufbewahrung von 30 Tagen bei Anthropic voraus; über `CLAUDE_MODEL` lässt sich ein anderes Modell wählen.
- Melden, Blockieren und Moderation für öffentliche Einträge und Kontakt-Chats, Altersgrenze (Digital Services Act).
- Passwort-Rücksetzung; derzeit gibt es keine.
- Ende-zu-Ende-Verschlüsselung der Kontakt-Chats.
- Benachrichtigung außerhalb der geöffneten App (Push); derzeit fragt der Browser alle 10 Sekunden nach.

## Lizenz

Copyright (C) 2026 Stefan Helmert

Freie Software unter der [GNU Affero General Public License](LICENSE), Version 3 oder (nach deiner Wahl) jeder späteren Version (`AGPL-3.0-or-later`). Wer eine veränderte Fassung als Netzwerkdienst anbietet, muss deren Nutzern den Quellcode zugänglich machen (Abschnitt 13). Ohne jede Gewährleistung.
