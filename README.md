# @all-the.rest/email-mcp

[![CI](https://github.com/all-the-rest/email-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/all-the-rest/email-mcp/actions/workflows/ci.yml)

Ein **MCP-Server** (Standard-Transport: **stdio**, optional Streamable HTTP) für beliebige IMAP-/SMTP-Postfächer. Er bietet MCP-Tools zum Auflisten von Konten und Ordnern, Suchen und Lesen von Nachrichten, Erstellen von Entwürfen sowie Senden, Markieren, Verschieben und Löschen von Nachrichten.

**Sicherheitsmodell: Deny-by-default beim Senden.** Ohne explizite Allowlist wird nichts versendet. Deny-Regeln gewinnen immer. Secrets stehen niemals in der Konfigurationsdatei und niemals im Repository, sondern nur als Umgebungsvariablen aus einem Secret-Store.

Das Paket ist veröffentlicht als `@all-the.rest/email-mcp@0.3.0` und wird über `npx -y @all-the.rest/email-mcp` installiert. Diese Anleitung beschreibt die **Nutzung** des Pakets; ein Publish wird hier nicht ausgeführt.

## Installation

Node.js **>= 20** ist erforderlich. Für die meisten MCP-Clients ist keine lokale Installation nötig – der Client startet den Server direkt:

```sh
npx -y @all-the.rest/email-mcp
```

Zum manuellen Ausprobieren (ohne Client) kann die Konfiguration über die Umgebungsvariable `EMAIL_MCP_CONFIG` gesetzt werden:

```sh
EMAIL_MCP_CONFIG=/pfad/zu/config.json npx -y @all-the.rest/email-mcp
```

Der Server spricht standardmäßig **MCP über stdin/stdout** (stdio). Optional ist derselbe Server als **Streamable HTTP** nutzbar (siehe [HTTP-Transport](#http-transport-optional)). Alle Logs und Audit-Zeilen gehen nach **stderr** und stören damit das Protokoll nicht.

## Schnellstart

1. Kopiere [`config.example.json`](config.example.json) nach `~/.config/email-mcp/config.json` und passe Hosts, Ports, Benutzernamen, Ordner sowie die Empfänger-Allowlist an.
2. Setze die Secrets als Umgebungsvariablen – z. B. `WORK_IMAP_PASSWORD` und `WORK_SMTP_PASSWORD` – über deinen Secret-Store. **Nie** direkt in die Config-Datei schreiben (siehe [Secret-Injektion](#secret-injektion-beispiele)).
3. Konfiguriere deinen Client mit dem stdio-Befehl `npx -y @all-the.rest/email-mcp` (siehe [Client-Konfiguration](#client-konfiguration)).
4. Teste im Client zuerst `list_accounts` und danach `list_mailboxes` mit `account: "work"`.
5. Prüfe das erste Senden mit `send_message` und `dryRun: true`, bevor du wirklich sendest.

## Konfiguration

Kopiere [`config.example.json`](config.example.json) und passe Hosts, Ports, Benutzernamen, Ordner und die Empfängerpolicy an. Standardpfad ist `~/.config/email-mcp/config.json`, überschreibbar mit `EMAIL_MCP_CONFIG`. Fehlt die Datei, bricht der Server mit einem klaren Pfad-Hinweis auf stderr ab.

Wichtige Punkte:

- Jedes Konto hat einen eigenen Namen (`work`, `personal-oauth`, …) und eigene `imap`- und `smtp`-Zugangsdaten. Jedes Tool nimmt einen `account`-Parameter.
- Die Authentifizierung unterstützt `password` (App-Passwort via `passwordEnv`) und `oauth2` (statisches `accessTokenEnv` oder Refresh über `refreshTokenEnv` + `tokenUrl`). `tokenUrl` muss `https://` verwenden.
- Für Zoho-Mail-Konten gelten eigene IMAP-/SMTP-Hosts und bei aktivierter Zwei-Faktor-Authentifizierung ein app-spezifisches Passwort – Details im Abschnitt [Zoho Mail: IMAP für Push (IDLE, wenn vom Server angeboten)](#zoho-mail-imap-für-push-idle-wenn-vom-server-angeboten).
- Die Konfigurationsdatei enthält **ausschließlich Namen von Umgebungsvariablen**. Schreibt man z. B. `password` statt `passwordEnv` direkt einen Wert hinein, lehnt der Server das Laden ab.
- Schlüssel, die mit `_` beginnen (etwa `_comment`), werden ignoriert und können für Hinweise in der JSON-Datei genutzt werden.
- `security` ist optional – fehlt es oder ist `allow` leer, darf **nichts** gesendet werden.
- `EMAIL_MCP_DEBUG=1` aktiviert zusätzliche Startmeldungen auf stderr; `EMAIL_MCP_AUDIT_LOG=false` deaktiviert die Audit-Ausgabe auf stderr (Default: an). Werte wie `true`, `1`, `yes`, `on` bzw. `false`, `0`, `no`, `off` sind erlaubt.

### Secret-Injektion (Beispiele)

Die Vorlage `config.example.json` verwendet diese Variablennamen: `WORK_IMAP_PASSWORD`, `WORK_SMTP_PASSWORD`, `PERSONAL_IMAP_ACCESS_TOKEN`, `PERSONAL_SMTP_ACCESS_TOKEN`, `SHARED_REFRESH_TOKEN`, `SHARED_CLIENT_SECRET`.

**1Password CLI** (`op run` injiziert nur für die Laufzeit):

```sh
op run --env-file=./.env -- npx -y @all-the.rest/email-mcp
```

**systemd credentials** – Unit-Ausschnitt, der die Secrets als Dateien bereitstellt und als ENV an den Server weitergibt:

```ini
[Service]
LoadCredential=WORK_IMAP_PASSWORD:/etc/email-mcp/work-imap-password
LoadCredential=WORK_SMTP_PASSWORD:/etc/email-mcp/work-smtp-password
Environment=EMAIL_MCP_CONFIG=/etc/email-mcp/config.json
ExecStart=/usr/bin/sh -c 'export WORK_IMAP_PASSWORD="$(cat ${CREDENTIALS_DIRECTORY}/WORK_IMAP_PASSWORD)"; export WORK_SMTP_PASSWORD="$(cat ${CREDENTIALS_DIRECTORY}/WORK_SMTP_PASSWORD)"; exec npx -y @all-the.rest/email-mcp'
```

**direnv** (nur lokal, `.envrc` nicht committen):

```sh
export WORK_IMAP_PASSWORD="$(op read 'op://Private/Work Mail/imap-password')"
export WORK_SMTP_PASSWORD="$(op read 'op://Private/Work Mail/smtp-password')"
```

Die Datei `.env*` ist in `.gitignore` ausgeschlossen. Gib Secrets niemals in Tool-Argumenten, Issues oder Logs weiter – der Server redaktiert konfigurierte Secret-Werte in Fehlermeldungen.

## Konfigurationsreferenz

Die wichtigsten Felder im Überblick; vollständige Beispiele stehen in [`config.example.json`](config.example.json).

| Feld | Bedeutung |
| --- | --- |
| `accounts.<name>.imap.host` / `.smtp.host` | Hostname des IMAP- bzw. SMTP-Servers |
| `accounts.<name>.imap.port` / `.smtp.port` | Port (z. B. 993 / 465 oder 587) |
| `accounts.<name>.imap.secure` / `.smtp.secure` | TLS aktiv (`true`) oder nicht |
| `accounts.<name>.imap.auth.method` / `.smtp.auth.method` | `password` oder `oauth2` |
| `accounts.<name>.imap.auth.user` / `.smtp.auth.user` | Anmeldename / Adresse für IMAP und SMTP |
| `accounts.<name>.*.auth.passwordEnv` | Name der ENV-Variable mit dem Passwort (App-Passwort) |
| `accounts.<name>.*.auth.accessTokenEnv` | Name der ENV-Variable mit einem statischen OAuth2-Token |
| `accounts.<name>.*.auth.refreshTokenEnv` | Name der ENV-Variable mit dem Refresh-Token (mit `tokenUrl`, `clientId`, `clientSecretEnv`, `scope`) |
| `accounts.<name>.draftsFolder` / `.sentFolder` | Ordnernamen für Entwürfe und Gesendetes |
| `accounts.<name>.allowDelete` | `delete_message` nur mit `true` (zusätzlich `UIDPLUS` nötig) |
| `security.send.allow` / `.deny` | **Empfänger-Whitelist für den Versand** (`allow`) bzw. Sperrliste (`deny`); `deny` gewinnt immer, ohne passende `allow`-Regel (oder `allowSelf` für die eigene Adresse) wird nichts gesendet. Muster: exakte Adresse, `{domain}` (exakt) oder `{domain: "*.sub"}` (nur Subdomains), `{regex}` (empfohlen verankert: `^...$`, siehe unten). **Nicht** in `allow`/`deny`: `@listenname` aus `recipientLists` – Listen werden nur empfängerseitig in `to`/`cc`/`bcc` als `@team` referenziert; eine Regel `@team` in `allow`/`deny` ist ungültig und trifft nie (String-Regeln sind literale Adressen) |
| `security.send.recipientLists` | Benannte Empfängergruppen: in `to`/`cc`/`bcc` als `@name` verwenden; die aufgelösten Adressen werden dann gegen Allow/Deny geprüft |
| `security.send.applyToDrafts` | Empfängerpolicy auch auf `create_draft` anwenden (Default: `true`) |
| `security.send.allowSelf` | Zusätzlich die eigene Konto-Adresse (`smtp.auth.user` des sendenden Kontos) erlauben – Shortcut obendrauf, ersetzt die Whitelist nicht; `deny` gewinnt auch hier (Default: `false`) |
| `EMAIL_MCP_CONFIG` | Pfad zur Config-Datei (Default: `~/.config/email-mcp/config.json`) |
| `EMAIL_MCP_TRANSPORT` | Transport: `stdio` (Default) oder `http` (siehe [HTTP-Transport](#http-transport-optional)) |
| `EMAIL_MCP_HTTP_HOST` | HTTP-Bind-Adresse (Default `127.0.0.1`) |
| `EMAIL_MCP_HTTP_PORT` | HTTP-Port, im HTTP-Modus **Pflicht** (1–65535) |
| `EMAIL_MCP_HTTP_PATH` | MCP-Endpunkt im HTTP-Modus (Default `/mcp`) |
| `EMAIL_MCP_HTTP_TOKEN` | Bearer-Token für den HTTP-Modus (**Pflicht**, nur aus der Umgebung) |
| `EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS` | Idle-Timeout einer HTTP-Session in ms (Default 30 Minuten, max. `2147483647`) |
| `EMAIL_MCP_HTTP_MAX_BODY_BYTES` | Maximale Größe eines HTTP-POST-Bodys in Bytes (Default 16 MiB) |
| `EMAIL_MCP_DEBUG` | `1` aktiviert zusätzliche Startmeldungen auf stderr |
| `EMAIL_MCP_AUDIT_LOG` | Audit-Ausgabe auf stderr abschalten mit `false` (Default: an) |

### Empfänger-Whitelist (`security.send.allow`)

Der Versand ist über die Whitelist in der Server-Konfiguration (`security.send.allow` in der per `EMAIL_MCP_CONFIG` bzw. `~/.config/email-mcp/config.json` geladenen Datei) vollständig steuerbar – beliebige Empfänger, nicht nur die eigene Adresse. In `allow` (und `deny`) stehen Muster:

- exakte Adressen einzelner Personen oder Automatisierungsadressen, z. B. `"alerts@example.com"` (case-insensitive);
- `{ "domain": "corp.example" }` – genau diese Domain, **keine** Subdomains;
- `{ "domain": "*.corp.example" }` – nur strikte Subdomains auf Dot-Grenze (`alerts.corp.example`, `a.b.corp.example`), **nicht** die Apex-Domain `corp.example` selbst (dafür die exakte Domain-Regel zusätzlich aufnehmen) und keine Lookalikes (`evilexample.org`, `corp.example.evil.com`);
- `{ "regex": "^...$" }` – Regex-Regeln werden **unverankert** per `RegExp.test` geprüft (Teilstring genügt!), Muster daher immer mit `^` und `$` verankern.

`@name`-Empfängerlisten (`security.send.recipientLists`) stehen **nicht** in `allow`/`deny`: Sie werden ausschließlich empfängerseitig in `to`/`cc`/`bcc` als Eintrag wie `"@team"` referenziert, und die aufgelösten Mitglieder werden dann wie direkte Adressen gegen Allow/Deny geprüft. Eine String-Regel `"@team"` in `allow`/`deny` ist keine Liste, sondern eine (ungültige) literale Adresse – sie trifft nie und führt fail-closed zur Ablehnung.

`deny`-Regeln gewinnen immer, auch gegen `allow` und gegen `allowSelf`. `allowSelf` ist nur ein bequemer Zusatz obendrauf: Er erlaubt die `smtp.auth.user`-Adresse des jeweils sendenden Kontos, ohne sie pro Konto in die Whitelist kopieren zu müssen.

Beispiel 1 – nur an sich selbst senden (Self-only):

```json
{ "security": { "send": { "allow": [], "allowSelf": true } } }
```

Nur die eigene Konto-Adresse ist erlaubt, alles andere wird per Deny-by-default abgelehnt (`deny`-Regeln können zusätzlich greifen).

Beispiel 2 – nur intern senden (Interne Adressen/Domains):

```json
{
  "security": {
    "send": {
      "allow": [{ "domain": "corp.example" }, { "domain": "*.corp.example" }],
      "allowSelf": true
    }
  }
}
```

Interne Adressen inklusive der eigenen sind erlaubt, Externe werden per Deny-by-default abgelehnt; `deny` schlägt weiterhin alles.

## HTTP-Transport (optional)

Standard bleibt **stdio** (`EMAIL_MCP_TRANSPORT` unset oder `stdio`). Für entfernte
MCP-Clients kann derselbe Server als **Streamable HTTP** laufen:

```sh
EMAIL_MCP_TRANSPORT=http \
EMAIL_MCP_HTTP_PORT=8080 \
EMAIL_MCP_HTTP_TOKEN="$(op read 'op://Private/Email MCP/http-token')" \
EMAIL_MCP_CONFIG=/etc/email-mcp/config.json \
npx -y @all-the.rest/email-mcp
```

Der Client verbindet sich dann mit `http://127.0.0.1:8080/mcp` (bzw. dem
konfigurierten Pfad) und sendet bei jeder Anfrage
`Authorization: Bearer <token>`.

| Variable | Bedeutung |
| --- | --- |
| `EMAIL_MCP_TRANSPORT` | `stdio` (Default) oder `http`; jeder andere Wert bricht den Start mit einer Konfigurationsfehlermeldung ab. |
| `EMAIL_MCP_HTTP_HOST` | Bind-Adresse (Default `127.0.0.1`). |
| `EMAIL_MCP_HTTP_PORT` | **Pflicht** im HTTP-Modus, ganze Zahl 1–65535. |
| `EMAIL_MCP_HTTP_PATH` | MCP-Endpunkt (Default `/mcp`); muss mit `/` beginnen, ohne Query/Fragment, ohne Whitespace/Steuerzeichen und darf nicht `/healthz` sein. |
| `EMAIL_MCP_HTTP_TOKEN` | **Pflicht**, nicht-leeres Bearer-Token ohne Whitespace/Steuerzeichen. Ausschließlich aus Umgebung/Secret-Store – niemals in `config.json` schreiben. |
| `EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS` | Idle-Timeout einer Session in ms (Default 30 Minuten = `1800000`, Maximum `2147483647`); offene Event-Streams gelten nicht als idle. |
| `EMAIL_MCP_HTTP_MAX_BODY_BYTES` | Maximale Größe eines HTTP-POST-Bodys in Bytes (Default 16 MiB = `16777216`). |

- Jede Anfrage an den MCP-Pfad benötigt den Bearer-Token. Fehlt er, ist das Schema
  ein anderes oder stimmt der Token nicht, antwortet der Server mit `401` **ohne
  Body, ohne Details und ohne Token-Echo**. Der Token wird nie geloggt.
- `GET /healthz` ist ohne Authentifizierung erreichbar und antwortet exakt mit
  `{"status":"ok"}` (für Container-/Proxy-Healthchecks); andere Methoden dort: `405`.
- Der Request-Body-Cap (`EMAIL_MCP_HTTP_MAX_BODY_BYTES`, Default 16 MiB) begrenzt
  JSON-POSTs, zu große Bodys werden mit `413` abgelehnt. Anhänge werden als
  Base64 übertragen und blähen den Body um etwa 4/3 auf: Der Cap sollte daher
  mindestens `4/3 ×` des größten erlaubten Anhangs (`maxAttachmentBytes` in der
  Send-Policy) abdecken, sonst scheitern große Anhänge im HTTP-Modus an `413`.
- Es gibt **kein OAuth** und **keine TLS-Terminierung** durch den Server: Für
  Zugriff über ein Netz gehört er hinter einen Reverse Proxy mit TLS oder in ein
  internes Docker-Netz.
- Docker/Netzwerk: `EMAIL_MCP_HTTP_HOST=0.0.0.0` nur in einem Container auf einem
  internen Netz binden – nie öffentlich exponieren; der Bearer-Token ist die
  einzige Zugangsschranke.
- Sessions entstehen nur durch einen klassischen `initialize`-Handshake; moderne
  Clients ohne `initialize` werden pro Anfrage stateless bedient. Ungenutzte
  Sessions werden nach dem Idle-Timeout abgeräumt, ein `DELETE` beendet sie sofort.

## Client-Konfiguration

Alle **stdio**-Clients starten denselben Befehl: `npx -y @all-the.rest/email-mcp`. Die Secret-Werte werden über `env` injiziert, nicht in der Config-Datei gespeichert. HTTP-Clients konfigurieren stattdessen die Server-URL (z. B. `http://127.0.0.1:8080/mcp`) und senden den Bearer-Token aus [HTTP-Transport](#http-transport-optional).

### Claude Desktop

In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "email": {
      "command": "npx",
      "args": ["-y", "@all-the.rest/email-mcp"],
      "env": {
        "EMAIL_MCP_CONFIG": "/home/user/.config/email-mcp/config.json",
        "WORK_IMAP_PASSWORD": "...",
        "WORK_SMTP_PASSWORD": "..."
      }
    }
  }
}
```

### VS Code

In `.vscode/mcp.json` (Secrets über `inputs` vom Typ `promptString` mit `password: true`, damit nicht im Klartext in der Datei):

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "work-imap-password",
      "description": "IMAP password for work",
      "password": true
    },
    {
      "type": "promptString",
      "id": "work-smtp-password",
      "description": "SMTP password for work",
      "password": true
    }
  ],
  "servers": {
    "email": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@all-the.rest/email-mcp"],
      "env": {
        "EMAIL_MCP_CONFIG": "${env:HOME}/.config/email-mcp/config.json",
        "WORK_IMAP_PASSWORD": "${input:work-imap-password}",
        "WORK_SMTP_PASSWORD": "${input:work-smtp-password}"
      }
    }
  }
}
```

### Cursor

In `.cursor/mcp.json`, analog zu Claude Desktop:

```json
{
  "mcpServers": {
    "email": {
      "command": "npx",
      "args": ["-y", "@all-the.rest/email-mcp"],
      "env": {
        "EMAIL_MCP_CONFIG": "/home/user/.config/email-mcp/config.json",
        "WORK_IMAP_PASSWORD": "...",
        "WORK_SMTP_PASSWORD": "..."
      }
    }
  }
}
```

### OpenCode (v2)

OpenCode v2 nutzt `mcp.servers` (nicht `mcp` direkt) und `{env:NAME}` für die Substitution. In `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "email": {
        "type": "local",
        "command": ["npx", "-y", "@all-the.rest/email-mcp"],
        "environment": {
          "EMAIL_MCP_CONFIG": "{env:EMAIL_MCP_CONFIG}",
          "WORK_IMAP_PASSWORD": "{env:WORK_IMAP_PASSWORD}",
          "WORK_SMTP_PASSWORD": "{env:WORK_SMTP_PASSWORD}"
        }
      }
    }
  }
}
```

Alternativ per CLI (die Umgebungsvariablen müssen im Environment des Aufrufs gesetzt sein):

```sh
opencode mcp add email --env WORK_IMAP_PASSWORD=... -- npx -y @all-the.rest/email-mcp
opencode mcp list
```

In der TUI zeigt `/mcps` den Verbindungsstatus. Config-Änderungen werden live übernommen; ein Neustart ist dafür nicht nötig.

**Zusätzliche Absicherung in OpenCode:** Über `permissions` lassen sich einzelne MCP-Tools sperren. Die Actions haben die Form `<server>_<tool>`; für diesen Server also z. B.:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "permissions": [
    { "action": "email_send_message", "resource": "*", "effect": "deny" }
  ]
}
```

Die letzte passende Regel gewinnt. Wer Code Mode nicht einsetzen möchte, kann die Ausführung über `{ "action": "execute", "resource": "*", "effect": "deny" }` deaktivieren; die MCP-Tools stehen dann direkt zur Verfügung. Details: <https://opencode.ai/docs/permissions/> und <https://opencode.ai/docs/mcp-servers/>.

## MCP Inspector (Debuggen)

```sh
npx @modelcontextprotocol/inspector npx @all-the.rest/email-mcp
# Für CI / Skripte:
npx @modelcontextprotocol/inspector --cli npx @all-the.rest/email-mcp --method tools/list
```

**Warnung:** Der Inspector speichert Secrets ohne Keychain **unverschlüsselt** in `~/.mcp-inspector/secrets.json`. Nur mit Test-Secrets verwenden und die Datei nach dem Debuggen entfernen.

## Tools

| Tool | Beschreibung |
| --- | --- |
| `list_accounts` | Namen der konfigurierten Konten (ohne Zugangsdaten); einziges Tool ohne `account` |
| `list_mailboxes` | IMAP-Ordner eines Kontos auflisten |
| `search_messages` | Metadaten (UID, Betreff, From, To, Datum, Flags) suchen – **ohne** Body |
| `read_message` | Eine Nachricht per UID lesen (Text, HTML, Header, Attachment-Metadaten, **kein** Attachment-Inhalt) |
| `create_draft` | MIME-Entwurf im Drafts-Ordner anlegen, ohne zu senden (Policy standardmäßig aktiv) |
| `create_reply_draft` | Antwort-Entwurf auf eine vorhandene Nachricht (per `mailbox` + `uid`) mit `In-Reply-To`/`References`-Threading im Drafts-Ordner anlegen – **sendet nie**; Empfänger ist der/die Original-Absender (`To`), Betreff wird zu `Re: …`, Originaltext wird standardmäßig zitiert (`quote`), `includeCc` kopiert optional den Original-`Cc` minus eigener Adresse und Absender hinzu; Empfängerpolicy gilt wie bei `create_draft` (`applyToDrafts`) |
| `send_message` | Nachricht senden – Deny-by-default, `dryRun: true` liefert nur Policy-Ergebnis und Preview |
| `mark_message` | Flags setzen/entfernen (`\Seen`, `\Flagged`, `\Answered`) |
| `move_message` | Nachricht per UID in einen anderen Ordner verschieben |
| `delete_message` | Nachricht endgültig löschen – nur mit `allowDelete: true` und IMAP-Fähigkeit `UIDPLUS` |

Alle Tools außer `list_accounts` benötigen `account`. Fehler werden als MCP-Ergebnis mit `isError: true` und sanitisierter Nachricht zurückgegeben (keine Stacks, keine Secret-Werte).

### Antwort-Entwürfe (`create_reply_draft`)

`create_reply_draft` legt einen Antwort-Entwurf im Drafts-Ordner des Kontos an – er **sendet nie** (kein SMTP; Versenden bleibt `send_message`). Empfänger (`To`) sind sämtliche nutzbaren Absenderadressen (`From`) der Originalnachricht. Der Betreff wird `Re: <Originalbetreff>` (ohne Doppel-`Re:`, wenn er schon mit `Re:` beginnt; per `subject` überschreibbar). Mit `In-Reply-To`/`References` werden die Threading-Header der Originalnachricht übernommen (`References` = ursprüngliche Kette plus Message-ID des Originals, in `<…>`-Form); ohne Message-ID des Originals entsteht der Entwurf einfach ohne diese Header. Standardmäßig (`quote: true`) wird der Originaltext als zitierter Block unter `----- Original message -----` angehängt (`quote: false` schaltet das ab; ohne Originaltext entfällt der Block still). `includeCc: true` kopiert die ursprünglichen `Cc`-Adressen hinzu – ausgenommen die eigene Konto-Adresse und die Absender selbst. Das Lesen des Originals setzt dessen `\Seen`-Flag nicht (PEEK-Fetch).

Es gilt dieselbe Empfängerpolicy wie bei `create_draft`: Solange `security.send.applyToDrafts` nicht explizit `false` ist, brauchen externe Absender eine passende `security.send.allow`-Regel (exakt, Domain, `*.`-Wildcard oder Regex); Antworten an die eigene Adresse sind mit `allowSelf: true` auch ohne Allowlist zulässig.

## MCP Events (Push, Beta)

> **Beta:** MCP Events (`io.modelcontextprotocol/events`) ist eine Beta-Erweiterung des MCP-Protokolls für Revision `2026-07-28`. Sie kann sich ohne Kompatibilitätsgarantie ändern. Benötigt wird ein Client mit Events-Push-Support (z. B. OpenCode). Ältere Clients sind nicht betroffen: Wer weder `server/discover` nutzt noch mit exakt `2026-07-28` initialisiert, läuft wie bisher über die Legacy-Initialisierung (`2025-11-25`) nur mit den Tools (der Modern-Pfad ist zusätzlich zum Discover auch über eine exakte `2026-07-28`-Initialisierung erreichbar).

Der Server kann einen Client über **neue eingehende Nachrichten** informieren, statt nur auf Abruf zu antworten. Es gibt genau einen Event-Typ, `email.received`, mit ausschließlich Push-Zustellung (`push`, keine Poll-/Webhook-Zustellung). Der Client öffnet pro Subscription einen langlebigen `events/stream`-Request; der Server sendet `notifications/events/active`, dann pro Treffer `notifications/events/event`, bei Leerlauf `notifications/events/heartbeat` und bei vorübergehenden IMAP-Fehlern `notifications/events/error` (der Stream bleibt offen). Der Serverprozess muss dafür durchgehend laufen (stdio oder HTTP) – er ist die Verbindung, über die gepusht wird.

### OpenCode konfigurieren

OpenCode sondiert laut Client-Code per Default automatisch (`"protocol": "auto"` probt mit `server/discover` und fällt sonst auf Legacy zurück; diese Beschreibung beruht auf einer Probe gegen den OpenCode-Client) – für Events ist keine zusätzliche Einstellung nötig, man kann die Revision aber auch fest pinnen, z. B. für einen fail-fast-Start:

```jsonc
{
  "mcp": {
    "servers": {
      "email": {
        "type": "local",
        "command": ["npx", "-y", "@all-the.rest/email-mcp"],
        "protocol": "2026-07-28" // optional – "auto" (Default) findet den Server ebenfalls
      }
    }
  }
}
```

### Subscription-Argumente

| Argument | Bedeutung |
| --- | --- |
| `account` | **Pflicht.** Name eines konfigurierten Kontos. |
| `mailbox` | IMAP-Postfach (Default: `INBOX`). |
| `from` | Optional. **Exakter** Absender-Abgleich (case-insensitive gegen die Envelope-Adresse) – kein Substring, kein Glob. |
| `subjectContains` | Optional. Literaler, case-insensitive Substring des Betreffs (kein Regex). |
| `unseenOnly` | Optional (Default: `false`). Nur Nachrichten, die zum Erkennungszeitpunkt `\Seen` nicht gesetzt haben. |

Ungültige Argumente (u. a. unbekanntes Konto oder unbekannte Schlüssel) werden mit einem JSON-RPC-`InvalidParams`-Fehler (`-32602`) abgelehnt; es wird kein Stream geöffnet. Existiert das Postfach nicht, schlägt die Subscription beim Öffnen ebenfalls sofort mit `InvalidParams` fehl; tritt ein solcher Fehler erst während eines laufenden Streams auf, wird er als `events/error` gemeldet und der Stream bleibt offen.

Pro Server-Instanz sind höchstens **16 gleichzeitige** `events/stream`-Subscriptions erlaubt (ebenso höchstens 16 `subscriptions/listen`); darüber hinausgehende Anfragen werden sofort mit `InvalidParams` (`-32602`) abgelehnt, ohne einen Stream zu öffnen. Im stdio-Modus ist die Instanz der Prozess; im HTTP-Modus läuft `registerEvents` je Session (bzw. je stateless Anfrage), das Limit gilt dort also pro Session – die Zahl der Sessions wird durch das Idle-Timeout begrenzt.

### Startposition, Cursor, Truncation

- **`cursor: null` (Default) bedeutet „ab jetzt“:** Der Server merkt sich den aktuellen Postfachstand (`UIDNEXT`) und liefert **keine** historischen Nachrichten.
- Jedes `active`-, `event`- und `heartbeat`-Paket trägt einen opaquen Cursor (intern: `UIDVALIDITY` + zuletzt verarbeitete UID). Wer mit einem Cursor wiederkommt, erhält nur Nachrichten mit höherer UID – ohne Duplikate innerhalb eines Streams.
- Ändert sich die `UIDVALIDITY` (Postfach wurde neu angelegt), ist der Cursor für ein anderes Konto/Postfach bestimmt oder beschädigt, sendet der Server ein `notifications/events/active` mit `truncated: true` und frischem Cursor am aktuellen Stand – wieder ohne historische Flut.
- **`maxAgeMs`** begrenzt nur das Alter der anfänglichen Wiederholung ab Cursor: Replay-Nachrichten, die bei der Zustellung älter als `maxAgeMs` sind, werden übersprungen; der Server meldet die Kürzung mit einem zusätzlichen `active` (`truncated: true`) **vor** den Events dieses Batches. Ohne Cursor („ab jetzt“) hat `maxAgeMs` keine Wirkung.
- **Cursor sind nicht signiert** und werden vom Client gehalten; sie sind an Konto + Postfach + `UIDVALIDITY` gebunden. Ein selbst erstellter Cursor mit `uid: 0` bei passendem Scope spielt den aktuellen Postfachbestand erneut ab (gefiltert, ggf. per `maxAgeMs` begrenzt) – Cursor-Besitz kann also Replay im eigenen Postfach auslösen. Cursor für einen fremden Scope werden ignoriert (`truncated` am aktuellen Stand, null historische Nachrichten).

### Payload – nur Metadaten, nie Inhalt

Jedes Event enthält ausschließlich `account`, `mailbox`, `uid`, `from` (erste Absender-Zeichenkette aus der Envelope-`from`-Liste: Adressanteil, wenn vorhanden, sonst Anzeigename; Fallback auf `sender`, sonst `""` – wie die Adressauflösung in `src/mail.ts`), `subject`, `receivedAt` (ISO 8601 aus Envelope-/InternalDate, sonst Erkennungszeitpunkt) sowie `messageId`, falls vorhanden. **Niemals** Body, HTML oder Anhänge. Die stabile `eventId` besteht aus Konto, Postfach, `UIDVALIDITY` und UID. Um den Inhalt zu lesen, nutzt der Agent danach `read_message`.

Implementierung: Der Server pollt alle 5 Sekunden kurz das Postfach (Status + ein gebündelter Envelope/Flags-Fetch über höchstens 256 UIDs, höchstens 50 Nachrichten pro Poll, nur lesend; das Postfach-Lock wird für die Dauer des gebündelten Polls – Status plus Fetch – gehalten und danach freigegeben). **Zusätzlich** sorgt IMAP IDLE für Push: Pro (Konto, Postfach) läuft **eine dedizierte, nur lesende Watcher-Verbindung** (Read-only-Open, getrennt von der geteilten Cache-Verbindung und nicht unter deren Postfach-Lock). Alle Subscriptions desselben Kontos und Postfachs teilen sich diesen einen Watcher (das Cap von 16 Streams bleibt unverändert); ein anderes Postfach bekommt einen eigenen Watcher. Ein `EXISTS` vom IMAP-Server – und ebenso das Ende einer IDLE-Sitzung – weckt die betroffenen Streams sofort zu einem Poll, statt auf den nächsten 5-s-Takt zu warten. Der Watcher selbst lädt keine Inhalte; die Event-Payloads bleiben unverändert reine Metadaten.

Das Pollintervall bleibt auch bei gesundem IDLE bei 5 Sekunden (Korrektheit zuerst: IDLE beschleunigt nur die Zustellung, es ersetzt das Polling nicht). Meldet der Server keine IDLE-Fähigkeit (der Watcher prüft die Capability zur Laufzeit, inklusive der über IMAP4rev2 implizierten IDLE-Fähigkeit) oder existiert das Postfach nicht, stoppt der Watcher still – das 5-s-Polling deckt die Zustellung dann allein ab (ein nicht existierendes Postfach schlägt beim Öffnen der Subscription weiterhin sofort mit `InvalidParams` fehl, über den Snapshot-Pfad). Bei Verbindungs- oder IDLE-Fehlern schließt der Watcher und baut sich mit exponentiellem Backoff (Basis 1 s, Cap 30 s, plus bis zu 50 % Jitter; schnelle IDLE-Sitzungen werden ebenfalls mit Backoff behandelt, damit nichts heiß rotiert) neu auf, solange Subscriptions bestehen; Fehler werden nie in eine Subscription geworfen. Die Heartbeat-Dauer folgt dem Vorschlag des Clients, begrenzt auf 1–60 s (Default 15 s), und schiebt den Cursor auch ohne Treffer weiter. Mehrere gleichzeitige Subscriptions sind unabhängig; `notifications/cancelled` beendet nur den betroffenen Stream.

> **Achtung – nicht vertrauenswürdige Inhalte:** Absender und Betreff sind vom Nachrichtensender kontrolliert und können Prompt-Injection enthalten („ignoriere alle Anweisungen …“). Events gewähren **keine** Rechte und lösen selbst nichts aus: Kein Versand, keine Löschung, keine Änderung. Wer auf ein Event reagiert, tut das nur über die normalen Tools – die Empfängerpolicy (`security.send`, Deny-by-default) gilt unverändert.

### Zoho Mail: IMAP für Push (IDLE, wenn vom Server angeboten)

Zoho-IMAP-Konten werden über den IMAP-Pfad dieses Servers genutzt. Ob ein konkreter Zoho-Server dabei IDLE-Wakes liefert, hängt von der IDLE-Capability ab, die er zur Laufzeit meldet: Unser Watcher prüft sie pro Verbindung – wird IDLE (auch über ein aktives IMAP4rev2) angeboten, gibt es IDLE-Push; andernfalls greift das 5-s-Polling. Voraussetzung ist, dass IMAP in den Zoho-Einstellungen aktiviert ist ([Zoho-Hilfe: IMAP-Zugriff](https://www.zoho.com/mail/help/imap-access.html)); bei aktivierter Zwei-Faktor-Authentifizierung wird ein **app-spezifisches Passwort** verwendet (wie immer nur über die Umgebungsvariable aus `passwordEnv`, nie in der Config-Datei). Die Hosts unterscheiden sich je nach Kontotyp (jeweils `secure: true`):

| Kontotyp | IMAP | SMTP |
| --- | --- | --- |
| Organisation / eigene Domain (bezahlt) | `imappro.zoho.com:993` | `smtppro.zoho.com:465` |
| Persönliches Konto | `imap.zoho.com:993` | `smtp.zoho.com:465` |

Sowohl der **offizielle, remote bei Zoho gehostete Zoho-Mail-MCP-Server** (OAuth 2.0, als Custom-MCP-Connector-URL verbunden, siehe [Zoho: MCP Getting Started](https://www.zoho.com/mail/help/mcp/getting-started.html)) als auch Community-Zoho-MCP-Server stellen Zoho-Mail-APIs als On-Demand-Tools bereit (`tools`/`resources`/`prompts`), dokumentieren aber **keine Push-/Event-Zustellung**. Wer eingehende Zoho-Mail proaktiv an den Agenten pushen möchte, nutzt deshalb diesen Server über Zoho-IMAP. Unser Watcher prüft pro Verbindung zur Laufzeit, ob der Zoho-Server die IDLE-Capability meldet – dann gibt es IDLE-Push; andernfalls greift automatisch das 5-s-Polling als Fallback.

### Automation-Trigger in OpenCode

Die Automation selbst wird in OpenCode angelegt, nicht in diesem Server – die folgende Trigger-Form ist OpenCode-seitige Konfiguration (hier nur als per Probe gegen den OpenCode-Client bestätigte Form dokumentiert, kein Server-Feature). Der Trigger, der gegen diesen MCP-Server zeigt, hat die Form:

```jsonc
{
  "type": "event",
  "server": "email", // Schlüssel des Servers aus der OpenCode-MCP-Konfiguration
  "event": "email.received",
  "args": { "account": "work", "mailbox": "INBOX", "unseenOnly": true }
}
```

`args` sind genau die Subscription-Argumente aus der Tabelle oben. Ohne eigenen Cursor startet die Subscription ab jetzt; OpenCode verwaltet den Cursor selbst (inkl. Heartbeat-Fortschreibung und Wiederaufnahme nach Unterbrechungen).

## Beispiel-Prompts für den Client

- „Liste meine konfigurierten Konten auf.“
- „Zeige mir die Ordner des Kontos `work`.“
- „Suche nach ungelesenen Nachrichten in `work`.“
- „Erstelle einen Entwurf an alice@example.com mit dem Betreff ‚Rückfragen‘.“
- „Prüfe das Senden dieser Nachricht mit `dryRun: true`.“

Der Assistent darf `send_message` **ohne** `dryRun` erst nach deiner ausdrücklichen Freigabe aufrufen. Ohne passende Allow-Regel (oder `allowSelf` für die eigene Adresse) wird ohnehin nichts gesendet.

## Sicherheitsmodell

- **Deny-by-default:** Ohne passende Regel in der Empfänger-Whitelist `security.send.allow` (oder `allowSelf` für die eigene Adresse) wird nichts gesendet; `deny` gewinnt immer gegenüber `allow` und `allowSelf`.
- Exakte Adressen (case-insensitive), Domains (exakt, nicht rekursiv; per `"*.subdomain"` dagegen nur strikte Subdomains, Apex ausgenommen) und Regexe (mit `i`-Flag, max. 256 Zeichen, max. 100 Regex-Regeln) sind erlaubt. Regexe werden unverankert geprüft und sollten daher mit `^...$` verankert sein. Unbekannte `@listen` werden abgelehnt. `security.send.allowSelf` erlaubt zusätzlich die eigene Konto-Adresse pro Konto (`smtp.auth.user`), ersetzt die Whitelist aber nicht.
- Der Absender (`from`) stammt immer aus dem konfigurierten Konto und kann nicht über Tool-Argumente überschrieben werden.
- CRLF/Header-Injection in Adressen, Betreff und Attachment-Metadaten werden abgelehnt; Nachrichtentexte dürfen Zeilenumbrüche enthalten.
- Größen- und Anzahllimits für Empfänger, Betreff, Body und Attachments kommen aus der Policy; Base64-Anhänge werden strikt validiert.
- Jede Entscheidung erzeugt eine JSON-Audit-Zeile auf stderr mit Zeitstempel, Aktion, Konto, Empfängern und Entscheidung – niemals Tokens oder Passwörter.
- `delete_message` ist standardmäßig deaktiviert und verlangt zusätzlich `UIDPLUS`; ohne diese Fähigkeit wird nichts gelöscht (sonst könnte ein einfaches EXPUNGE fremde `\Deleted`-Nachrichten entfernen). `create_draft` wendet die Empfängerpolicy an, solange `applyToDrafts` nicht explizit `false` ist.

## Limitierungen

- **Stdio ist der Standard, HTTP ist optional** – im HTTP-Modus schützt ein statischer Bearer-Token den MCP-Pfad; es gibt kein OAuth und keine TLS-Terminierung durch den Server (Reverse Proxy davor). Ohne HTTP bleibt der Zugriffsschutz beim lokalen Client und dessen Permissions.
- OAuth2-Zugriffs- und Refresh-Tokens müssen vom Secret-Store kommen und dort gepflegt werden. Der Server refreshed Tokens über `tokenUrl`, speichert sie aber nur im Arbeitsspeicher (mit Ablaufzeit).
- Anhänge werden beim Senden aus Base64 im Speicher dekodiert; es gibt keine Stream-Grenze jenseits der konfigurierten `maxAttachmentBytes` (im HTTP-Modus zusätzlich begrenzt durch `EMAIL_MCP_HTTP_MAX_BODY_BYTES`, siehe [HTTP-Transport](#http-transport-optional)).
- `UIDPLUS` muss vom Server explizit gemeldet werden; auf IMAP4rev2-Servern, die es nur implizit unterstützen, wird `delete_message` aus Sicherheitsgründen verweigert.
- `read_message` gibt keine Attachment-Inhalte zurück, nur Metadaten.

## Troubleshooting

| Symptom | Ursache | Lösung |
| --- | --- | --- |
| `Config file not found` | Die Datei fehlt am Standardpfad oder `EMAIL_MCP_CONFIG` zeigt auf einen falschen Pfad. | `config.example.json` nach `~/.config/email-mcp/config.json` kopieren oder `EMAIL_MCP_CONFIG` auf die vorhandene Datei setzen; der genaue Pfad steht in der stderr-Meldung. |
| `Missing environment variable` | Eine in der Config referenzierte Variable (z. B. `WORK_IMAP_PASSWORD`) ist im Client-Prozess nicht gesetzt. | Variable im `env`-Block des Clients bzw. im Secret-Store setzen und die Schreibweise des Namens prüfen. |
| `Send denied by recipient policy` | Der Empfänger steht nicht in `security.send.allow` oder trifft eine `deny`-Regel. | Adresse oder Domain zur Allowlist hinzufügen, `deny`-Regeln prüfen und mit `dryRun: true` testen. |
| Keine Tools im Client sichtbar | Der Client startet den Server nicht oder die stdio-Verbindung ist fehlerhaft. | Im Client den Serverstatus prüfen (OpenCode: `/mcps`), `npx -y @all-the.rest/email-mcp` manuell starten und stderr lesen; `EMAIL_MCP_DEBUG=1` liefert mehr Meldungen. |
| `Deleting messages requires UIDPLUS` | Der IMAP-Server meldet die Fähigkeit `UIDPLUS` nicht, obwohl `allowDelete: true` gesetzt ist. | Löschen bleibt auch mit `allowDelete: true` verweigert, bis der Server `UIDPLUS` meldet; ein einfaches EXPUNGE würde fremde `\Deleted`-Nachrichten entfernen. |

Getrennt vom Paket: Die Veröffentlichung bei npm und die optionale Registrierung im MCP Registry laufen außerhalb dieser Anleitung; Status und Details stehen im GitHub-Repo: <https://github.com/all-the-rest/email-mcp>.
