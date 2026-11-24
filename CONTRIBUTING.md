# Contributing

Issues and pull requests are welcome. This is a small project with one maintainer, so a short
issue describing the problem before a large change saves work on both sides.

## Running the checks

Node 24 or later. There are no dependencies and nothing to install.

```
node --test tests/prune.test.ts
node bench/selftest.mjs
```

CI runs both on every pull request. The end-to-end test (`e2e/run.sh`) needs the plugin seated
on the machine and makes paid calls; say in the pull request whether you ran it.

## What a change needs

- A change to the pruning rules (`plugin/src/prune.ts`) comes with a test in
  `tests/prune.test.ts` that fails without it.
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
