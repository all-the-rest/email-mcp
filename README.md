# @all-the.rest/email-mcp

[![CI](https://github.com/all-the-rest/email-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/all-the-rest/email-mcp/actions/workflows/ci.yml)

Ein **stdio-MCP-Server** für beliebige IMAP-/SMTP-Postfächer. Er bietet MCP-Tools zum Auflisten von Konten und Ordnern, Suchen und Lesen von Nachrichten, Erstellen von Entwürfen sowie Senden, Markieren, Verschieben und Löschen von Nachrichten.

**Sicherheitsmodell: Deny-by-default beim Senden.** Ohne explizite Allowlist wird nichts versendet. Deny-Regeln gewinnen immer. Secrets stehen niemals in der Konfigurationsdatei und niemals im Repository, sondern nur als Umgebungsvariablen aus einem Secret-Store.

Veröffentlichung und Betrieb: siehe [`PUBLISHING.md`](PUBLISHING.md) für den Owner. Diese Anleitung beschreibt die **Nutzung** des Pakets; ein Publish wird hier nicht ausgeführt.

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

## Konfiguration

Kopiere [`config.example.json`](config.example.json) und passe Hosts, Ports, Benutzernamen, Ordner und die Empfängerpolicy an. Standardpfad ist `~/.config/email-mcp/config.json`, überschreibbar mit `EMAIL_MCP_CONFIG`. Fehlt die Datei, bricht der Server mit einem klaren Pfad-Hinweis auf stderr ab.

Wichtige Punkte:

- Jedes Konto hat einen eigenen Namen (`work`, `personal-oauth`, …) und eigene `imap`- und `smtp`-Zugangsdaten. Jedes Tool nimmt einen `account`-Parameter.
- Die Authentifizierung unterstützt `password` (App-Passwort via `passwordEnv`) und `oauth2` (statisches `accessTokenEnv` oder Refresh über `refreshTokenEnv` + `tokenUrl`). `tokenUrl` muss `https://` verwenden.
- Die Konfigurationsdatei enthält **ausschließlich Namen von Umgebungsvariablen**. Schreibt man z. B. `password` statt `passwordEnv` direkt einen Wert hinein, lehnt der Server das Laden ab.
- Schlüssel die mit `_` beginnen (etwa `_comment`) werden ignoriert und können für Hinweise in der JSON-Datei genutzt werden.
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

In `.vscode/mcp.json` (Secrets über `inputs` vom Typ `promptString` mit `password: true`, thereby nicht im Klartext in der Datei):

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
Getrennt vom Paket: Die Veröffentlichung bei npm und die optionale Registrierung im MCP Registry sind in [`PUBLISHING.md`](PUBLISHING.md) beschrieben und werden **nicht** durch diese Installation ausgeführt.
