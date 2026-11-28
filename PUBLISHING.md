# Veröffentlichung – Schritte für den Owner

Dieses Dokument beschreibt die **vorbereitete** Veröffentlichung. **Aktuell wird nichts veröffentlicht, kein Tag gesetzt und kein Push durchgeführt.** Die Schritte sind ausschließlich für den Owner gedacht, der die Freigaben in npmjs.com und GitHub einrichtet und anschließend bewusst einen Tag setzt.

## Voraussetzung: Trusted Publishing (OIDC) – kein NPM_TOKEN

Es gibt **keinen `NPM_TOKEN`** und es darf keiner angelegt oder in ein Repository/Secret geschrieben werden. Die Veröffentlichung läuft ausschließlich über OIDC (npm Trusted Publishing).

1. Auf <https://www.npmjs.com> beim Paket `@all-the-rest/email-mcp` anmelden und unter **Publishing settings → Trusted publishers** einen neuen Trusted Publisher anlegen.
2. Angaben:
   - **Repository:** `all-the-rest/email-mcp`
   - **Workflow:** `.github/workflows/publish.yml`
   - **Environment:** `npm-publish`
3. Die Angaben müssen exakt mit dem Workflow und dem GitHub Environment übereinstimmen (Groß-/Kleinschreibung beachten).

Das GitHub-Environment `npm-publish` wird in **Settings → Environments** des Repos angelegt und erhält **Required reviewers** (vom Owner zu benennende Personen). Damit ist eine manuelle Freigabe vor dem Publish erforderlich. Das OIDC-Token wird vom Workflow über `id-token: write` angefordert; `npm publish --provenance --access public` nutzt es automatisch.

## Ablauf der Veröffentlichung (später)

1. Sicherstellen, dass CI für den zu veröffentlichenden HEAD grün ist: `.github/workflows/ci.yml` läuft bei `push` und `pull_request` auf `main` mit Node 20 und 22 (`npm ci`, `npm test`, `npm run build`).
2. Lokal prüfen: `npm ci && npm test && npm run build && npm pack --dry-run`.
3. Erst **nach** grünem CI den Tag setzen und pushen:

   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```

4. Der Push des Tags `v*` triggert `.github/workflows/publish.yml`. Der Workflow nutzt Node 22, installiert `npm@latest` (Trusted Publishing benötigt npm >= 11.5.1), führt `npm ci`, `npm test`, `npm run build` aus und publiziert mit `npm publish --provenance --access public`.
5. Das Environment `npm-publish` muss den Lauf freigeben; danach das Ergebnis auf npmjs.com prüfen.

Der Publish-Workflow triggert **nur** auf Tags `v*` – nicht auf Pushes nach `main`.

## Optional: MCP Registry (späterer Schritt, hier nicht ausführen)

Die Registrierung im MCP Registry ist ein separater, späterer Schritt und **nicht** Teil des initialen Publishes.

- `mcpName` ist bereits in `package.json` vorbereitet: `io.github.all-the-rest/email-mcp` (GitHub-Org-Namespace).
- `server.json` ist später anzulegen (nicht Teil dieses Repos) und beschreibt das Paket mit `registryType: npm` und `transport: stdio`.
- Veröffentlichung mit `mcp-publisher init` bzw. `mcp-publisher publish` – erst nach dem npm-Publish und nur mit OIDC aus dem GitHub-Repo.
- Hinweis: Das Registry akzeptiert **keine privaten Server** und hostet nur **Metadaten** (keine Paketdateien); die Software selbst bleibt bei npm.
