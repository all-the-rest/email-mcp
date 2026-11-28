# Hand-off: Veröffentlichung auf einem anderen PC

Dieses Dokument ist der fertige Prompt für einen Agenten auf dem anderen PC. **Auf diesem PC wurde nichts veröffentlicht, kein Tag gesetzt und kein `NPM_TOKEN` angelegt.**

## Prompt zum Kopieren

```text
Du veröffentlichst das bereits fertige Paket @all-the-rest/email-mcp aus dem GitHub-Repo
all-the-rest/email-mcp (Branch main). Auf dem Entwicklungs-PC wurden alle Checks ausgeführt:
37 Vitest-Tests, TypeScript-Build und `npm pack --dry-run` sind grün. Es gibt noch KEINEN
Tag und KEINE Veröffentlichung. Ich möchte, dass du die Veröffentlichung vorbereitest und
erst nach meiner ausdrücklichen Bestätigung durch einen Tag auslöst.

Regeln:
- Kein NPM_TOKEN anlegen, keine Tokens in Dateien, Logs oder Antworten schreiben.
- Kein `npm publish` lokal ausführen. Publishing läuft ausschließlich über GitHub Actions
  mit npm Trusted Publishing (OIDC) bei einem Push des Tags v0.1.0.
- Keine Änderungen am Code; wenn du etwas findest, melde es statt es zu fixen.

Schritte:
1. `git clone https://github.com/all-the-rest/email-mcp.git` (oder fetch), `git checkout main`,
   `git rev-parse HEAD` notieren. Prüfe mit `gh run list --repo all-the-rest/email-mcp --branch main --limit 5`,
   dass der CI-Workflow "CI" für genau diesen HEAD grün ist (Node 20 und 22).
2. Lokal nachprüfen: `npm ci && npm test && npm run build && npm pack --dry-run`.
3. Manuelle Freigaben, die nur ich als Owner im Browser vornehmen kann – bitte alles exakt prüfen
   und mir die Links/Fehler melden, falls etwas fehlt:
   - npmjs.com → Paket @all-the-rest/email-mcp → Publishing settings → Trusted publishers:
     Repository `all-the-rest/email-mcp`, Workflow `.github/workflows/publish.yml`,
     Environment `npm-publish`.
   - GitHub → Repo → Settings → Environments → `npm-publish`: Required reviewers setzen
     (Person benennen) und Deployment-Branches/-Tags auf `v*` beschränken. Wichtig: Das
     Environment wird bei einem Workflow-Lauf sonst ungeschützt automatisch angelegt.
4. Erst nachdem ich die Freigaben bestätigt habe: `git tag v0.1.0 && git push origin v0.1.0`.
   Der Tag darf NUR auf den grünen main-HEAD gesetzt werden.
5. `gh run watch` (Publish-Workflow), Freigabe im Environment abwarten, danach prüfen:
   `npm view @all-the-rest/email-mcp version dist.integrity` und die Provenance auf
   npmjs.com. Mir die Run-URL und die Package-URL zurückmelden.
6. Optional später: Registrierung im MCP Registry mit `mcp-publisher publish`
   (`mcpName` ist vorbereitet: `io.github.all-the-rest/email-mcp`). Nicht jetzt ausführen.

Stoppe sofort und frage nach, wenn CI rot ist, das Environment fehlt, die Trusted-Publisher-
Konfiguration abweicht oder ein Token angefordert wird.
```

## Kurz-checkliste für den Owner

- [ ] CI auf `main` grün (`.github/workflows/ci.yml`, Node 20 + 22).
- [ ] Trusted Publisher auf npmjs.com exakt wie oben konfiguriert; **kein `NPM_TOKEN`**.
- [ ] GitHub-Environment `npm-publish` mit Required Reviewern und Tag-Regel `v*`.
- [ ] `git tag v0.1.0 && git push origin v0.1.0` erst nach Bestätigung.
- [ ] Publish-Run freigeben und `npm view @all-the-rest/email-mcp version` prüfen.

Details stehen in [`PUBLISHING.md`](PUBLISHING.md).
