# Contributing

Issues and pull requests are welcome. This is a small project with one maintainer, so a short
issue describing the problem before a large change saves work on both sides.

## Running the checks

Node 24 or later. There are no dependencies and nothing to install.

```
node --test tests/prune.test.ts tests/report.test.ts
node --import ./tests/resolve-ts.mjs --test tests/hook.test.ts
node bench/selftest.mjs
node scripts/check-release.mjs
```

CI runs all four on every pull request. The end-to-end test (`e2e/run.sh`) needs the plugin seated
on the machine and makes paid calls; say in the pull request whether you ran it.

## What a change needs

- A change to the pruning rules (`plugin/src/prune.ts`) comes with a test in
  `tests/prune.test.ts` that fails without it; a change to what the person is told
  (`plugin/src/report.ts`, `plugin/hooks/register.ts`), with one in `tests/report.test.ts` or
  `tests/hook.test.ts`.
- A change to what the plugin does is written under "Unreleased" in `CHANGELOG.md`.
- The plugin never rewrites, reorders or removes what the user or the assistant wrote. A change
  that does is out of scope, however much it saves.
- A claim about what the engine does (what a hook is handed, what a rebuilt message keeps) needs
  evidence: a run, a transcript reading, or the documentation. The design document records what
  was found that way, including what turned out wrong.

## What must stay out of the repository

- Bench reports and anything else derived from your own transcripts. `bench/reports/` is
  ignored for that reason.
- Text copied from real sessions. Test fixtures are invented.
- Keys. `.env*` files are ignored.

Code, comments and documents are in English.

## Releasing

Versions follow `0.minor.patch`: a new minor when what is cut, carried or shown changes, a patch
for a fix. Installs take the plugin from `main`, so `main` always holds a state that passed the
checks above, and the plugin's code changes there only together with its version.

1. Run the end-to-end test on the seated plugin.
2. In one commit: set the version in `plugin/.claude-plugin/plugin.json`, and in `CHANGELOG.md`
   turn "Unreleased" into `## <version> — <date>`, leaving a new empty "Unreleased" above it.
3. Tag that commit `v<version>` and push the tag. The release workflow checks that the tag, the
   manifest and the changelog agree, runs the tests, and publishes a GitHub release whose notes
   are that version's section of the changelog.
