# Security

## Reporting a problem

Report a vulnerability privately, through "Report a vulnerability" under this repository's
Security tab. Please do not open a public issue for it. Fixes land on `main`; there are no
maintained older versions.

## What this project touches

Read this before you install it. A tool that rewrites your conversation and reads your
transcripts should say exactly what it does.

**The plugin** (`plugin/`):

- Runs only inside Claude Code, on a compaction, and only when the session's environment has
  `COMPACT_BY_PRUNING=on`.
- Reads the conversation Claude Code hands it and the same conversation as the next request
  would carry it.
- Reads the last megabyte of the session's own transcript file, to find when the last request
  was sent and how long its prompt cache lives. Nothing from it is kept but those two facts.
- Writes the full text of everything it shortens (tool results, notices from background tasks,
  briefs and messages to subagents and, if you turn that on, the bodies of prose files) to
  `<transcript folder>/<session id>/pruned/`, in clear text, so the agent can read it again,
  and one report for each prune, with its counts. These files hold whatever your tools printed,
  secrets included, and nothing deletes them: remove the folder yourself when the session is no
  longer needed.
- Makes no network request and starts no process.

**The bench** (`bench/`), which you run by hand:

- Reads every transcript under `~/.claude/projects`.
- Writes reports to `bench/reports/`. A report names the projects of your machine and holds
  session ids, which is why that folder is not committed. Do not commit it in a fork.
- Makes no network request.

**The end-to-end test** (`e2e/`), which you run by hand: it starts about thirty short Claude
Code calls on your account, and its probe plugin writes each request to a file in a temporary
folder.

**The seat scripts** (`scripts/seat-on-this-machine.ps1`, `scripts/unseat.ps1`): they write
machine-wide managed settings for Claude Code and need administrator rights. That is a decision
for whoever administers the machine and the organization's Claude Code policy, not a step to
run on a work account without asking.
