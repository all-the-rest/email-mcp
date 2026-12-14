# Projektregeln

- Keine Secrets oder echten Zugangsdaten im Repo. Secret-Felder in der
  Config-Datei enthalten nur Namen von Umgebungsvariablen; normale Werte wie
  Host, Port und Benutzername dürfen dort stehen.
- Jede Änderung an der Empfängerpolicy benötigt einen Test in
  `tests/security.test.ts`.
- Bei Änderungen an Tools die Tool-Tabelle in `README.md` aktualisieren.
- Vor der Abgabe lokal grün: `npm run build`, `npm test`,
  `npm pack --dry-run` (CI: `npm ci`, Test + Build auf Node 20/22; Publish
  nur per `v*`-Tag).
