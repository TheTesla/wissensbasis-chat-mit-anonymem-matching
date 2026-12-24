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
| Öffentliches Organisationsprofil | Server, an der Organisation, ohne Verfasser | alle angemeldeten Nutzer |
| Rechercheartikel | Server, ohne jede Nutzerkennung | alle angemeldeten Nutzer |
| Gesuch, Treffer, Kontakt-Chat | Server, nur an anonymen Schlüsseln | Beteiligte, technisch auch der Betreiber |

## Mehrere Schlüssel, ein Nutzer

Jeder anonyme Beitrag, jedes Gesuch und jeder Treffer bekommt im Browser einen eigenen Zufallsschlüssel. Die Datenbank speichert nur dessen Hash. Welche Schlüssel zusammengehören, steht ausschließlich im Schlüsselbund des Browsers.

Gegen Spam holt der Browser mit Anmeldung ein Einmal-Ticket ohne Nutzerkennung und löst es in einer getrennten Anfrage ohne Anmeldung ein.

**Grenze:** Das schützt bei Einsicht in die Datenbank und gegenüber anderen Nutzern. Ein Betreiber, der Anfragen live mitschneidet, könnte über IP-Adresse und Zeitpunkt trotzdem Zusammenhänge herstellen. Dagegen helfen blind signierte Tickets und ein Relay.

## Automatische Wissensbasis

Fragt jemand nach öffentlichen Sachinformationen, etwa nach Open-Source-3D-Druckern, sucht Claude zuerst in der Wissensbasis:

| Vorhandener Artikel | Was passiert |
|---|---|
| keiner | Webrecherche, Ergebnis wird veröffentlicht |
| noch aktuell | Antwort direkt aus dem Artikel, keine Recherche |
| Haltbarkeit abgelaufen | Prüfung auf Aktualität mit weniger Suchen, Artikel wird aktualisiert |
| aktuell, aber Antwort fehlt | Artikel wird ergänzt |

Die Haltbarkeit legt Claude je Thema fest (1 bis 365 Tage).

So bleibt der Nutzerbezug draußen: Die Recherche (`src/research.ts`) ist ein eigener Claude-Aufruf. Er erhält nur eine allgemein formulierte Frage, nie Verlauf, Profil oder Nutzerkennung. Wer sie ausgelöst hat, wird nicht gespeichert. Veröffentlicht wird nur mit Quellen, die nachweislich in den Suchergebnissen vorkamen; Themen zu Privatpersonen oder Einzelfällen bleiben unveröffentlicht. Abschalten lässt sich alles mit „Webrecherche“ unter dem Eingabefeld.

**Grenze:** Dass die Frage neutral formuliert ist, stellt Claude sicher; technisch erzwungen ist nur, dass keine E-Mail-Adressen und Telefonnummern darin stehen. Artikel können Fehler enthalten. Entfernen kann sie die Moderation.

## Öffentliches Organisationsprofil

Organisationen ohne Profil sehen im Chat und unter „Organisationen“ die Empfehlung, eines anzulegen. Es ist ein öffentlicher Wiki-Eintrag, den Suche und Claude finden. Jedes Mitglied kann ihn bearbeiten oder löschen. Namen von Organisationen werden nicht geprüft, deshalb ist das Profil als Selbstauskunft gekennzeichnet.

## Apps

Unter „Apps“ installiert jeder Nutzer für sich Erweiterungen. Die erste ist LinkedIn: Ergibt ein Gespräch einen guten Beitrag, fragt die Oberfläche, ob Claude etwas formulieren soll. Der Entwurf lässt sich bearbeiten und geht erst nach „Freigeben“ online. Claude hat kein Werkzeug zum Veröffentlichen.

Ohne weitere Einrichtung kopiert man Entwürfe und fügt sie bei LinkedIn ein. Zum direkten Veröffentlichen:

1. Im [LinkedIn Developer Portal](https://developer.linkedin.com/) eine App anlegen und die Produkte „Share on LinkedIn“ und „Sign In with LinkedIn using OpenID Connect“ hinzufügen.
2. Als Redirect-URL `<PUBLIC_URL>/apps/linkedin/callback` eintragen.
3. `PUBLIC_URL`, `LINKEDIN_CLIENT_ID` und `LINKEDIN_CLIENT_SECRET` in `.env` setzen und die App genau unter `PUBLIC_URL` öffnen.

LinkedIn schaltet API-Versionen nach gut einem Jahr ab; dann `LINKEDIN_VERSION` (JJJJMM) erhöhen.

Das Zugangstoken liegt nur im Browser und wird zum Veröffentlichen durch den Server gereicht, aber nicht gespeichert. Installierte Apps und Zugänge sind nicht Teil der Sicherungsdatei.

Neue Apps werden in `src/apps.ts` beschrieben und per Pull Request aufgenommen. Code von Dritten wird nie zur Laufzeit geladen.

### Begegnung & Kultur

Diese App bringt Menschen verschiedener Kulturen und Religionen zusammen, um Vorurteile abzubauen, auch Antisemitismus. Der Zweck steht offen in der App, und sie wirkt nur bei Nutzern, die sie selbst installieren.

- **Veranstaltungen:** Organisationen mit öffentlichem Profil tragen sie ein. Sie erscheinen erst nach Freigabe durch ein Konto aus `MODERATORS`. Vor der Freigabe prüfen, ob die Organisation echt ist. Bei gefährdeten Gruppen genügt als Ort die Stadt.
- **Gespräche:** Gesuche bestehen nur aus festen Themen. So veröffentlicht niemand Religion oder Herkunft. Kontakt entsteht wie überall nur, wenn beide zustimmen.
- **Kein Profiling:** Religion und Herkunft haben kein Datenfeld. Claude ist angewiesen, sie weder zu erschließen noch zu erfragen.

## Melden und Moderation

Öffentliche Einträge, Gesuche und Kontakt-Chats lassen sich melden. Wer meldet, wird nicht gespeichert. Konten aus `MODERATORS` sehen die Meldungen und können Inhalte entfernen. Einen Kontakt-Chat sieht die Moderation erst, wenn eine der beiden Personen ihn meldet. Entfernte Rechercheartikel legt die Automatik unter demselben Titel nicht wieder an.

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
| `POST /api/orgs`, `/orgs/join`; `DELETE /api/orgs/:id/membership`; `PUT`, `DELETE /api/orgs/:id/profile` | Organisationen |
| `GET /api/entries?q=&scope=`, `POST`; `GET`, `PUT`, `DELETE /api/entries/:id` | Wiki |
| `POST /api/chat` | `{messages, profile?, contacts?, research?, apps?}`, antwortet als Server-Sent Events: `text`, `status`, `proposal`, `contact`, `published`, `notice`, `error`, `done` |
| `POST /api/anonymize` | `{title, body}` anonymisiert formulieren |
| `GET /api/apps`; `POST /api/apps/:id/authorize`, `/connect`, `/publish` | App-Katalog, Verbindung, Veröffentlichen |
| `POST /api/entries/:id/report`, `/api/seeks/:id/report`, `/api/anon/matches/:id/report` | Melden |
| `GET /api/moderation/reports`; `POST …/:id` | Moderation, `{remove}` |
| `GET /api/events`, `DELETE …/:id`; `POST /api/orgs/:id/events`; `GET /api/moderation/events`, `POST …/:id` | Veranstaltungen, Freigabe mit `{approve}` |
| `GET /api/dialogs`; `POST /api/anon/dialogs` | Dialog-Gesuche |
| `POST /api/tickets` | Ticket für anonymes Schreiben |
| `POST /api/anon/entries`, `/seeks`, `/matches`; `DELETE …/:id` | Anonyme Beiträge, Gesuche, Treffer |
| `GET /api/anon/matches`; `POST …/:id/decision`; `GET`, `POST …/:id/messages` | Treffer und Kontakt-Chat |

## Vor dem Start

- HTTPS über einen Reverse Proxy (`trust proxy` in Express setzen, sonst teilen sich alle Nutzer eine IP-Begrenzung) und dort keine IP-Adressen protokollieren.
- Datenschutzerklärung, Auftragsverarbeitung mit Anthropic und eine rechtliche Prüfung nach DSGVO. Claude Opus 5.6 setzt eine Datenaufbewahrung von 30 Tagen bei Anthropic voraus; über `CLAUDE_MODEL` lässt sich ein anderes Modell wählen.
- Altersgrenze, Beschwerdeweg und Fristen für Meldungen (Digital Services Act); Meldungen werden bisher nicht per E-Mail angekündigt.
- Rollen in Organisationen und Prüfung ihrer Identität; derzeit darf jedes Mitglied alles, und jeder kann unter beliebigem Namen eine Organisation gründen.
- Passwort-Rücksetzung; derzeit gibt es keine.
- Ende-zu-Ende-Verschlüsselung der Kontakt-Chats.
- Benachrichtigung außerhalb der geöffneten App (Push); derzeit fragt der Browser alle 10 Sekunden nach.

## Lizenz

Copyright (C) 2026 Stefan Helmert

Freie Software unter der [GNU Affero General Public License](LICENSE), Version 3 oder (nach deiner Wahl) jeder späteren Version (`AGPL-3.0-or-later`). Wer eine veränderte Fassung als Netzwerkdienst anbietet, muss deren Nutzern den Quellcode zugänglich machen (Abschnitt 13). Ohne jede Gewährleistung.
