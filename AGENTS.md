# AGENTS.md

A Claude Code plugin that answers a compaction with the same conversation, pruned instead of summarised. `docs/design.md` says why it works this way; `CONTRIBUTING.md` has the rules for a change and the release steps.

- **Setup:** Node 24 or later. There are no dependencies and nothing to install.
- **One test:** `node --test --test-name-pattern="<part of its name>" tests/prune.test.ts`
- **Everything CI runs:**
  - `node --test tests/prune.test.ts tests/report.test.ts`
  - `node --import ./tests/resolve-ts.mjs --test tests/hook.test.ts` (the hook tests fail without that import)
  - `node bench/selftest.mjs`
  - `node scripts/check-release.mjs`
- **`e2e/run.sh` makes paid calls** and needs the plugin seated on the machine: ask first.
- **The plugin never rewrites, reorders or removes what the user or the assistant wrote.** A change that does is out of scope.
- A claim about what the engine does needs evidence: a run, a transcript reading or the documentation.
- A change in behavior comes with a test that fails without it and a line under "Unreleased" in `CHANGELOG.md`.
- **Installs take the plugin from `main`:** its code changes there only together with its version.
- Never commit bench reports, text from real sessions or keys. Test fixtures are invented.
