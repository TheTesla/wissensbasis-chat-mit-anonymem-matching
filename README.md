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

npm run build:renderer   # optional, für 3D-Videos: braucht Rust und ffmpeg

npm test && npm run typecheck
```

Den Kontaktablauf testest du mit zwei Browserprofilen: In A „Kontaktvorschläge“ einschalten und ein Gesuch aufgeben, in B ebenfalls einschalten und das Thema ansprechen.

## Was liegt wo?

| Daten | Ort | Wer kann sie sehen |
|---|---|---|
| Profil, Chatverlauf, Schlüsselbund | nur Browser (`localStorage`, unverschlüsselt) | Nutzer; Claude API, soweit im Chat gesendet |
| Inventar, geplante Veranstaltungen | nur Browser | Nutzer; beim Chatten Server und Claude API, ohne Speicherung |
| Angebot oder Gesuch im Abgleich | Server, nur an anonymem Schlüssel | Gegenseite sieht nur die Bezeichnung |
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

### Gemeinschafts-Apps

- **Begegnung & Vielfalt** bringt Menschen zusammen, die sich sonst selten begegnen, um Vorurteile abzubauen: gegen Antisemitismus, Rassismus und Queerfeindlichkeit.
- **Queer verbunden** hilft LGBTQIA+ Personen, Anschluss zu finden und sich zu organisieren.
- **Menschen statt Fronten** bringt Menschen verschiedener Länder ins Gespräch, mit Vorrang für Länder, zwischen denen es Spannungen gibt.

Der Zweck steht offen in der App, und sie wirkt nur bei Nutzern, die sie selbst installieren. Weitere Gemeinschafts-Apps sind ein Eintrag in `src/apps.ts`.

- **Veranstaltungen:** Organisationen mit öffentlichem Profil tragen sie ein. Sie erscheinen erst nach Freigabe durch ein Konto aus `MODERATORS`. Vor der Freigabe prüfen, ob die Organisation echt ist. Bei gefährdeten Gruppen genügt als Ort die Stadt.
- **Gespräche:** Gesuche bestehen nur aus festen Themen. So veröffentlicht niemand ungewollt etwas über sich. Kontakt entsteht wie überall nur, wenn beide zustimmen.
- **Kein Profiling:** Religion, Herkunft, sexuelle Orientierung und Geschlechtsidentität haben kein Datenfeld. Ausnahme: In „Menschen statt Fronten“ wählt man selbst ein Land; es hängt nur am anonymen Schlüssel. Claude ist angewiesen, sie weder zu erschließen noch zu erfragen.
- **Kein ungewolltes Outing:** Welche Apps jemand nutzt, steht nur im Browser. Die Kennung geht beim Chatten an Server und Claude API, der Server speichert sie nicht. Im Menü steht „Queer verbunden“ nur als „Verbunden“. Mitgliedschaften in Organisationen sind dagegen am Konto gespeichert.

#### Menschen statt Fronten

- **Abgleich:** Ein Gesuch nennt das eigene Land und auf Wunsch ein gesuchtes. Es wird sofort mit bis zu fünf passenden Gesuchen verbunden. Vorrang haben gegenseitige Wünsche, dann Spannungsgebiete, dann Gesuche mit bisher wenigen Kontakten. Schreiben können sich beide erst nach Zustimmung.
- **Lagebewertung:** Claude wertet etwa alle 30 Tage (`TENSION_DAYS`) öffentliche Quellen aus und stuft höchstens 15 Länderpaare als angespannt, ernste Krise oder bewaffneten Konflikt ein. Sichtbar und wirksam wird das erst nach Freigabe durch die Moderation und verfällt nach 120 Tagen. Paare ohne wirklich aufgerufene Quelle werden verworfen.
- **Keine Prozentwerte:** Sie täuschten eine Genauigkeit vor, die es bei Kriegen nicht gibt.
- **Übersetzung:** Auf Knopfdruck übersetzt Claude einzelne Nachrichten. Der Server speichert die Übersetzung nicht.
- **Gefahr:** In manchen Ländern wird Kontakt zu Bürgern eines verfeindeten Landes verfolgt. Die App warnt davor, schützt aber nicht: Chatinhalte sind verschlüsselt, aber der Abruf der Seite ist für Überwacher sichtbar, und die Verschlüsselung hat Grenzen (siehe unten). Vor einem Einsatz in solchen Ländern mit einer Organisation für digitale Sicherheit prüfen.

#### Auswertung und Anpassung

- **Gemessen** wird mit freiwilligen Rückmeldungen: „Guter Vorschlag“ oder „Passt nicht“ an der Karte, und wie bereichernd ein Gespräch war. Gespeichert werden nur Monatssummen. Unter 10 Antworten zeigt die App keine Werte.
- **Angepasst** wird allein, wie zurückhaltend vorgeschlagen wird (drei Stufen). Nach je 30 Rückmeldungen geht es eine Stufe hoch oder runter, wenn das Ergebnis statistisch klar ist (95-%-Intervall ganz über oder unter 50 %). Abschalten kann die Automatik Vorschläge nicht.
- **Nachvollziehbar:** Stand und Änderungen sieht jeder in der App. Die Moderation kann die Stufe festhalten.
- **Absichtlich nicht vorgesehen:** Wertungen je Veranstaltung oder Organisation, weil organisierte Negativstimmen sonst Angebote einer Minderheit verdrängen könnten, und das heimliche Messen von Einstellungen.

**Grenze:** Das zeigt, ob Vorschläge passen und Gespräche gut laufen, nicht ob Antisemitismus, Rassismus oder Queerfeindlichkeit zurückgehen, und erst recht nicht, ob Konflikte verhindert werden. Es antworten nur Freiwillige. Einen Wirkungsnachweis könnte nur eine begleitende Studie mit Einwilligung liefern.

### Weitergeben

Schont Ressourcen, indem Dinge und Essen weitergegeben statt weggeworfen werden.

- **Inventar:** Claude vermerkt im Chat erwähnte Dinge ohne Rückfrage als behalten, abzugeben oder gesucht. Es liegt nur im Browser, ist unter „Inventar“ einsehbar, und jeder Vermerk lässt sich rückgängig machen.
- **Abgleich:** Einmal eingeschaltet, werden abzugebende und gesuchte Dinge automatisch anonym abgeglichen. Verglichen wird innerhalb derselben Region (erste zwei Ziffern der Postleitzahl) anhand von Bezeichnung und Synonymen. Beide Seiten müssen zustimmen, bevor sie schreiben können. Einträge verfallen nach spätestens 90 Tagen, Lebensmittel zum angegebenen Datum.
- **Übriges Essen:** Erfährt Claude von einer geplanten Veranstaltung, erscheinen ab drei Wochen vorher Abnehmer auf der Startseite und jederzeit im Inventar. Vorgeschlagen werden nur Organisationen, die sich selbst eintragen und die die Moderation freigibt.
- **Stellen finden:** Ist niemand eingetragen, recherchiert Claude auf Knopfdruck passende Stellen im Postleitzahlbereich. Das Ergebnis landet in der öffentlichen Wissensbasis und hilft auch den nächsten.
- **Interesse einstellen kann jeder:** Unter „Inventar“ meldet man anonym Interesse an übrigem Essen an, ohne Nachweis. Veranstalter können Übriges zusätzlich Privatpersonen anbieten; der Name der Veranstaltung wird dabei nicht genannt.
- **Priorität bei Stellen:** zuerst Stellen, die Menschen in Not versorgen, dann Lebensmittelretter, dann Vereine; danach, ob die Menge passt. Tag und Kühlung müssen stimmen. Die Gründe stehen dabei.
- **Priorität bei Privatpersonen:** Wer freiwillig angibt, gerade besonders darauf angewiesen zu sein, wird zuerst berücksichtigt. Die Angabe hängt nur am anonymen Schlüssel und wird niemandem angezeigt. Vermutet wird Armut nie. Prüfen lässt sich die Angabe nicht.

**Vor dem Start:** Lebensmittelhygiene und Haftung mit den Stellen klären. Verkauf ist nicht vorgesehen. Verbotene oder zurückgerufene Waren filtert bisher niemand automatisch.

### 3D-Video

Claude entwirft im Chat animierte 3D-Modelle, der Server rendert sie mit [xyzcadrs](https://github.com/TheTesla/xyzcadrs) zu kurzen Videos (1280 × 720, 25 Bilder je Sekunde, höchstens 12 Sekunden).

- **Ablauf:** Claude prüft seinen Entwurf an zwei Vorschaubildern und korrigiert ihn. Dann erscheint eine Karte, und der Nutzer startet das Rendern. Das Modell lässt sich dort ansehen und ändern.
- **Einrichtung:** Rust und ffmpeg (mit libx264 und libvpx) installieren, dann `npm run build:renderer`. Das fertige Programm `renderer/target/release/wissensnetz-renderer` lässt sich auch auf einem anderen Rechner gleicher Bauart bauen; `VIDEO_RENDERER` nennt den Pfad. Ohne Renderer meldet die App, dass sie nicht eingerichtet ist.
- **Sicherheit:** Szenen bestehen nur aus mathematischen Formeln, die ein eigener kleiner Auswerter berechnet (`renderer/src/expr.rs`). Programmcode wird nie ausgeführt. Rechenaufwand, Speicher und Laufzeit sind begrenzt, und es läuft immer nur ein Video zugleich.
- **3D-Druck:** Zu jedem Zeitpunkt der Animation lässt sich eine STL-Datei laden, mit Angabe von Größe, Volumen und ob die Oberfläche geschlossen ist. Hat sie Lücken, versucht der Renderer es mit leicht versetztem Raster erneut.
- **Galerie:** Nutzer veröffentlichen Modelle ohne Namen zur freien Nutzung (CC0 1.0). Wie bei anderen anonymen Beiträgen speichert der Server nur den Hash eines eigenen Schlüssels, löschen kann nur dessen Besitzer. Das Vorschaubild rendert der Server aus den Formeln, fremde Bilder lassen sich nicht hochladen. Das Video entsteht beim ersten Ansehen und wird mit dem Modell gespeichert. Modelle erscheinen sofort und lassen sich melden.
- **Privatsphäre:** Außerhalb der Galerie löscht der Server seine Zwischendateien sofort. Das Modell liegt im Browser, das Video nur bis zum Neuladen der Seite, wenn man es nicht herunterlädt.
- **Grenze von xyzcadrs:** Gezeichnet wird nur ein zusammenhängender Körper, ohne Schattenwurf und Beschriftung.

Ein Reverse Proxy muss Antworten bis etwa drei Minuten abwarten. Der Stand von xyzcadrs ist in `renderer/Cargo.toml` festgelegt.

## Melden und Moderation

Öffentliche Einträge, Gesuche und Kontakt-Chats lassen sich melden. Wer meldet, wird nicht gespeichert. Konten aus `MODERATORS` sehen die Meldungen und können Inhalte entfernen. Einen Kontakt-Chat kann die Moderation nur lesen, soweit die meldende Person Nachrichten dafür entschlüsselt und mitschickt. Entfernte Rechercheartikel legt die Automatik unter demselben Titel nicht wieder an.

## Kontaktablauf

1. A gibt ein anonymes Gesuch auf.
2. B hat „Kontaktvorschläge“ eingeschaltet (Voreinstellung: aus) und spricht das Thema an. Claude sucht passende Gesuche und beurteilt, ob sie wirklich passen.
3. B sieht eine Karte. A erfährt nur, dass das Thema angesprochen wurde.
4. Stimmen beide zu, entsteht ein Match mit Chat. Eine Ablehnung wird der anderen Seite nicht angezeigt.

## Verschlüsselung der Kontakt-Chats

Kontakt-Chats sind Ende-zu-Ende-verschlüsselt. Der Server nimmt nur verschlüsselte Nachrichten an.

- **Verfahren:** Je Kontakt erzeugt jeder Browser bei der Zustimmung ein eigenes Schlüsselpaar (ECDH P-256). Daraus entsteht mit HKDF-SHA-256 für jede Nachricht ein eigener Schlüssel für AES-256-GCM. Private Schlüssel bleiben im Browser und in der verschlüsselten Sicherung.
- **Schutz vor Austausch:** Der Browser merkt sich den Schlüssel der Gegenseite und bricht ab, wenn er sich ändert. Ob schon der erste echt war, zeigt nur der Vergleich des Sicherheitscodes auf einem anderen Weg.
- **Melden:** Auf Wunsch schickt die meldende Person die Schlüssel der letzten 50 Nachrichten mit. Der Server öffnet damit die gespeicherten Nachrichten, fälschen lässt sich der Verlauf so nicht. Spätere Nachrichten bleiben verschlüsselt.
- **Ausnahme Übersetzung:** Sie sendet die gewählte Nachricht unverschlüsselt an Server und Claude API.

**Grenzen:** Der Server sieht weiterhin Zeitpunkte, ungefähre Länge und Anzeigenamen und kann Nachrichten zurückhalten. Er liefert auch das Programm aus: Ein bösartiger oder gehackter Betreiber könnte eine veränderte Seite ausliefern, die mitliest. Wer einen privaten Schlüssel erbeutet, kann damit auch frühere Nachrichten dieses Kontakts lesen, solange der Server sie noch hat. Der Browserspeicher selbst ist unverschlüsselt.

## API

Die Weboberfläche nutzt dieselbe API. Konto-Aufrufe senden `Authorization: Bearer <token>`, anonyme Aufrufe unter `/api/anon` stattdessen `X-Anon-Key: <64 Hex-Zeichen>`.

| Aufruf | Zweck |
|---|---|
| `POST /api/register`, `/login`, `/logout` | Konto, liefert `token` |
| `GET`, `DELETE /api/me` | Konto ansehen, löschen |
| `POST /api/orgs`, `/orgs/join`; `DELETE /api/orgs/:id/membership`; `PUT`, `DELETE /api/orgs/:id/profile` | Organisationen |
| `GET /api/entries?q=&scope=`, `POST`; `GET`, `PUT`, `DELETE /api/entries/:id` | Wiki |
| `POST /api/chat` | `{messages, profile?, contacts?, research?, apps?, inventory?}`, antwortet als Server-Sent Events: `text`, `status`, `proposal`, `contact`, `published`, `notice`, `error`, `done` |
| `POST /api/anonymize` | `{title, body}` anonymisiert formulieren |
| `GET /api/apps`; `POST /api/apps/:id/authorize`, `/connect`, `/publish` | App-Katalog, Verbindung, Veröffentlichen |
| `POST /api/entries/:id/report`, `/api/seeks/:id/report`, `/api/anon/matches/:id/report` | Melden |
| `GET /api/moderation/reports`; `POST …/:id` | Moderation, `{remove}` |
| `GET /api/events`, `DELETE …/:id`; `POST /api/orgs/:id/events`; `GET /api/moderation/events`, `POST …/:id` | Veranstaltungen, Freigabe mit `{approve}` |
| `POST /api/anon/listings` | Angebot oder Gesuch abgleichen |
| `POST /api/video` | `{scene, format}`, antwortet mit dem Video (`mp4` oder `webm`) |
| `POST /api/stl` | `{scene, at}`, antwortet mit der STL-Datei; Kennwerte im Header `X-Model-Info` |
| `GET /api/gallery?q=&before=`, `…/:id`, `…/:id/video?format=`; `POST …/:id/report`; `POST /api/anon/models`, `DELETE …/:id` | Galerie |
| `POST /api/food/recommend`; `GET`, `PUT`, `DELETE /api/orgs/:id/food`; `GET /api/moderation/food`, `POST …/:org` | Abnehmer für übriges Essen |
| `GET /api/evaluation`, `POST …/feedback`; `POST /api/anon/matches/:id/rating`; `POST /api/moderation/level` | Auswertung und Anpassung |
| `GET /api/dialogs`; `POST /api/anon/dialogs` | Dialog-Gesuche |
| `GET /api/tensions`; `GET /api/moderation/tensions`, `POST …/assess`, `POST …/:a/:b` | Lagebewertung, Freigabe mit `{approve}` |
| `POST /api/anon/matches/:id/translate` | Nachricht `{text, lang}` übersetzen |
| `POST /api/tickets` | Ticket für anonymes Schreiben |
| `POST /api/anon/entries`, `/seeks`, `/matches`; `DELETE …/:id` | Anonyme Beiträge, Gesuche, Treffer |
| `GET /api/anon/matches`; `POST …/:id/decision` mit `{ok, pub}`; `GET`, `POST …/:id/messages` | Treffer und Kontakt-Chat |

## Vor dem Start

- HTTPS über einen Reverse Proxy (`trust proxy` in Express setzen, sonst teilen sich alle Nutzer eine IP-Begrenzung) und dort keine IP-Adressen protokollieren.
- Datenschutzerklärung, Auftragsverarbeitung mit Anthropic und eine rechtliche Prüfung nach DSGVO. Claude Opus 5.6 setzt eine Datenaufbewahrung von 30 Tagen bei Anthropic voraus; über `CLAUDE_MODEL` lässt sich ein anderes Modell wählen.
- Wirksame Altersprüfung; „Queer verbunden“ weist bisher nur auf „ab 18“ hin. Für Jugendliche besser an betreute Angebote verweisen.
- Altersgrenze, Beschwerdeweg und Fristen für Meldungen (Digital Services Act); Meldungen werden bisher nicht per E-Mail angekündigt.
- Rollen in Organisationen und Prüfung ihrer Identität; derzeit darf jedes Mitglied alles, und jeder kann unter beliebigem Namen eine Organisation gründen.
- Passwort-Rücksetzung; derzeit gibt es keine.
- Unabhängige Prüfung der Verschlüsselung (`public/e2e.js`), bevor sich gefährdete Personen darauf verlassen.
- Oberfläche in weiteren Sprachen; derzeit gibt es sie nur auf Deutsch.
- Prüfung der Galerie auf Waffenteile und fremde Rechte; bisher helfen nur Meldungen.
- Schutz vor Anwerbung, Ausspähung und Propaganda durch staatliche Stellen.
- Benachrichtigung außerhalb der geöffneten App (Push); derzeit fragt der Browser alle 10 Sekunden nach.

## Lizenz

Copyright (C) 2026 Stefan Helmert

Freie Software unter der [GNU Affero General Public License](LICENSE), Version 3 oder (nach deiner Wahl) jeder späteren Version (`AGPL-3.0-or-later`). Wer eine veränderte Fassung als Netzwerkdienst anbietet, muss deren Nutzern den Quellcode zugänglich machen (Abschnitt 13). Ohne jede Gewährleistung.
