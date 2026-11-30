# @all-the.rest/email-mcp

[![CI](https://github.com/all-the-rest/email-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/all-the-rest/email-mcp/actions/workflows/ci.yml)

Ein **stdio-MCP-Server** für beliebige IMAP-/SMTP-Postfächer. Er bietet MCP-Tools zum Auflisten von Konten und Ordnern, Suchen und Lesen von Nachrichten, Erstellen von Entwürfen sowie Senden, Markieren, Verschieben und Löschen von Nachrichten.

**Sicherheitsmodell: Deny-by-default beim Senden.** Ohne explizite Allowlist wird nichts versendet. Deny-Regeln gewinnen immer. Secrets stehen niemals in der Konfigurationsdatei und niemals im Repository, sondern nur als Umgebungsvariablen aus einem Secret-Store.

Das Paket ist veröffentlicht als `@all-the.rest/email-mcp@0.1.0` und wird über `npx -y @all-the.rest/email-mcp` installiert. Diese Anleitung beschreibt die **Nutzung** des Pakets; ein Publish wird hier nicht ausgeführt.

## Installation

Node.js **>= 20** ist erforderlich. Für die meisten MCP-Clients ist keine lokale Installation nötig – der Client startet den Server direkt:

```sh
npx -y @all-the.rest/email-mcp
```

Zum manuellen Ausprobieren (ohne Client) kann die Konfiguration über die Umgebungsvariable `EMAIL_MCP_CONFIG` gesetzt werden:

```sh
EMAIL_MCP_CONFIG=/pfad/zu/config.json npx -y @all-the.rest/email-mcp
```

Der Server kommuniziert ausschließlich über **stdin/stdout** (MCP stdio). Alle Logs und Audit-Zeilen gehen nach **stderr** und stören damit das Protokoll nicht.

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
| `security.send.allow` / `.deny` | Erlaubte bzw. gesperrte Empfänger; `deny` gewinnt, ohne `allow` wird nichts gesendet |
| `security.send.recipientLists` | Benannte Empfängergruppen: in `to`/`cc`/`bcc` als `@name` verwenden; die aufgelösten Adressen werden dann gegen Allow/Deny geprüft |
| `security.send.applyToDrafts` | Empfängerpolicy auch auf `create_draft` anwenden (Default: `true`) |
| `EMAIL_MCP_CONFIG` | Pfad zur Config-Datei (Default: `~/.config/email-mcp/config.json`) |
| `EMAIL_MCP_DEBUG` | `1` aktiviert zusätzliche Startmeldungen auf stderr |
| `EMAIL_MCP_AUDIT_LOG` | Audit-Ausgabe auf stderr abschalten mit `false` (Default: an) |

## Client-Konfiguration

Alle Clients starten denselben stdio-Befehl: `npx -y @all-the.rest/email-mcp`. Die Secret-Werte werden über `env` injiziert, nicht in der Config-Datei gespeichert.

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
| `send_message` | Nachricht senden – Deny-by-default, `dryRun: true` liefert nur Policy-Ergebnis und Preview |
| `mark_message` | Flags setzen/entfernen (`\Seen`, `\Flagged`, `\Answered`) |
| `move_message` | Nachricht per UID in einen anderen Ordner verschieben |
| `delete_message` | Nachricht endgültig löschen – nur mit `allowDelete: true` und IMAP-Fähigkeit `UIDPLUS` |

Alle Tools außer `list_accounts` benötigen `account`. Fehler werden als MCP-Ergebnis mit `isError: true` und sanitisierter Nachricht zurückgegeben (keine Stacks, keine Secret-Werte).

## Beispiel-Prompts für den Client

- „Liste meine konfigurierten Konten auf.“
- „Zeige mir die Ordner des Kontos `work`.“
- „Suche nach ungelesenen Nachrichten in `work`.“
- „Erstelle einen Entwurf an alice@example.com mit dem Betreff ‚Rückfragen‘.“
- „Prüfe das Senden dieser Nachricht mit `dryRun: true`.“

Der Assistent darf `send_message` **ohne** `dryRun` erst nach deiner ausdrücklichen Freigabe aufrufen. Ohne Allowlist wird ohnehin nichts gesendet.

## Sicherheitsmodell

- **Deny-by-default:** Ohne `security.send.allow` wird nichts gesendet; `deny` gewinnt immer gegenüber `allow`.
- Exakte Adressen (case-insensitive), Domains (exakt, nicht rekursiv) und Regexe (mit `i`-Flag, max. 256 Zeichen, max. 100 Regex-Regeln) sind erlaubt. Unbekannte `@listen` werden abgelehnt.
- Der Absender (`from`) stammt immer aus dem konfigurierten Konto und kann nicht über Tool-Argumente überschrieben werden.
- CRLF/Header-Injection in Adressen, Betreff und Attachment-Metadaten werden abgelehnt; Nachrichtentexte dürfen Zeilenumbrüche enthalten.
- Größen- und Anzahllimits für Empfänger, Betreff, Body und Attachments kommen aus der Policy; Base64-Anhänge werden strikt validiert.
- Jede Entscheidung erzeugt eine JSON-Audit-Zeile auf stderr mit Zeitstempel, Aktion, Konto, Empfängern und Entscheidung – niemals Tokens oder Passwörter.
- `delete_message` ist standardmäßig deaktiviert und verlangt zusätzlich `UIDPLUS`; ohne diese Fähigkeit wird nichts gelöscht (sonst könnte ein einfaches EXPUNGE fremde `\Deleted`-Nachrichten entfernen). `create_draft` wendet die Empfängerpolicy an, solange `applyToDrafts` nicht explizit `false` ist.

## Limitierungen

- **Kein HTTP-Transport und keine Server-Authentifizierung** – bewusst, nur stdio. Zugriffsschutz erfolgt über den lokalen Client und dessen Permissions.
- OAuth2-Zugriffs- und Refresh-Tokens müssen vom Secret-Store kommen und dort gepflegt werden. Der Server refreshed Tokens über `tokenUrl`, speichert sie aber nur im Arbeitsspeicher (mit Ablaufzeit).
- Anhänge werden beim Senden aus Base64 im Speicher dekodiert; es gibt keine Stream-Grenze jenseits der konfigurierten `maxAttachmentBytes`.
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
