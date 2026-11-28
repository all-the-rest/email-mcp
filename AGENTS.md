# Projektregeln

- Keine Secrets oder echten Zugangsdaten im Repo und keine Secrets in der Config-Datei – dort stehen nur Namen von Umgebungsvariablen.
- Jede Änderung an der Empfängerpolicy benötigt einen Test in `tests/security.test.ts`.
- Bei Änderungen an Tools die Tool-Tabelle in `README.md` aktualisieren.
- Build, Tests und `npm pack --dry-run` müssen lokal grün sein, bevor Änderungen abgegeben werden.
