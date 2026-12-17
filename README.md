# compact-by-pruning

A Claude Code plugin that answers a compaction with the same conversation, pruned instead of
summarised. Every word you wrote and every word the assistant said to you stays, in place and
in order. What goes:

- thinking, all of it;
- the body of old, large tool results, cut to its first 300 characters plus a note that says the
  output is incomplete and where the rest is;
- old, large notices from background tasks and subagents, in a row of their own or inside the
  result of the tool that was running when they arrived, and old, long briefs and messages the
  assistant sent to subagents, cut the same way;
- only if you ask for it: the body of old documents the assistant wrote to prose files.

The full text of everything it cuts is saved to disk first.

What it carries across, because the engine would not: the body of every loaded skill, the
recent reports from background tasks and subagents, and anything you typed while the agent was
working.

The built-in compaction replaces the conversation with a summary written by a model. A summary
is a guess at what will matter later. This plugin removes only what can be fetched again or what
the API would not accept back, and leaves a note wherever it removed something.

**What this does to the model's reasoning is still being evaluated.** A prune removes all the
thinking the model had kept. So far that does not seem to change how the model works much: in
the sessions pruned to date it went on working well. That is what use has shown, not a
measurement. A more thorough benchmark is planned.

## Status

Early, and used by one person. It is unit-tested, checked against real transcripts and run end
to end on scratch sessions (`e2e/run.sh`). Ten real prunes on seven long sessions are measured
in [docs/evaluations/](docs/evaluations/), faults included. The first prune of a session freed
28 to 46% of its context; a second, third and fourth prune of one session freed less each time.
Since v0.3.1 none of them lost anything it was not meant to remove.

Not yet run on a real session: the setting that shortens the bodies of prose files, an
automatic compaction at the context limit, and a subagent's own compaction. Not tested at all:
the install on a personal plan (see below).

Developed and tested on Claude Code 2.1.328 to 2.1.335, on Windows. It depends on the plugin
hook for compaction (`session.compact`), which is a young API: a new Claude Code version can
break it.

- Why it works the way it does, with every measurement and every failed attempt:
  [docs/design.md](docs/design.md)
- What it reads, writes and sends: [SECURITY.md](SECURITY.md)
- What each version changed: [CHANGELOG.md](CHANGELOG.md)

## How it behaves

- Off unless the session's environment has `COMPACT_BY_PRUNING=on`. Without it the plugin passes
  every compaction through untouched.
- `/compact` then prunes. If pruning would free less than about 10% of the context, nothing is
  changed and it says so; a handoff to a new session frees more. A prune costs a rewrite of the
  prompt cache and all the thinking the model had kept, so it pays to prune rarely and a lot.
- At the context limit (an automatic compaction) it prunes, and falls back to the built-in
  summary only if pruning is not enough there. That path has never run.
- Never shortened: anything in the newest 30 messages, the newest 100,000 characters of tool
  output, anything under 1,500 characters, failed calls, and what a subagent returned as the
  result of its call.
- Of what the assistant passed to its tools, only briefs and messages to subagents are
  shortened. A file body passed to Write is often the only copy of that file left in context, and
  on real sessions the agent went back to one in three of them, mostly to rewrite code from what
  it had written. Prose files are the exception: one in ten is used again and none is rewritten
  from memory, so `COMPACT_BY_PRUNING_WRITE_BODIES=prose` shortens the body of a `.md`, `.mdx` or
  `.txt` file written more than about fifty API calls ago. The note says to read the file before
  changing it.
- Calls the model made together go back as one message with their results in the next, as the
  request had them.
- An image inside a tool result does not survive a prune: the engine only lets a rebuilt tool
  result through as text. The result then says an image was removed and, for a file, to read it
  again. If the newest messages hold such images, `/compact` refuses and says so.
- A tool loaded with ToolSearch is unloaded by a prune, for the same reason. Its result then
  names the tools and says to search again.
- If the request cannot be read, so that skills and messages typed mid-turn could not be carried
  across, `/compact` refuses.
- Saved texts go next to the transcript, in `<session id>/pruned/`, in clear text: one file for
  each thing shortened and one report for each prune. Nothing deletes them.

## Installing it

### On a personal plan

> [!WARNING]
> **This install is untested.** The plugin was developed and run on an organization account,
> where it is seated by an administrator (next section). Nobody has yet installed it on a
> personal plan. If you do, please open an issue saying whether `/compact` pruned: either
> answer is useful.

```
claude plugin marketplace add CiroVilmer/compact-by-pruning
claude plugin install compact-by-pruning@compact-by-pruning
```

This should be all it takes on a machine with no managed settings and a personal login. If
`/compact` still gives you a summary, run `claude --debug` and look for a line saying the
`session.compact` hook was bypassed.

### On a Team or Enterprise plan, or a machine with managed settings

There a built-in guard passes compaction over every plugin a user installs, so the commands above
install the plugin and it never runs. Only a plugin the organization seats answers a compaction.
That is an administrator's decision, not a workaround to apply on a work account without asking.

The administrator's managed settings have to enable the plugin, declare its marketplace and list
it in `appendPlugins`. With a copy of this repository's `.claude-plugin/` and `plugin/` folders in
a directory only administrators can write:

```json
{
  "extraKnownMarketplaces": {
    "compact-by-pruning": { "source": { "source": "directory", "path": "<that directory>" } }
  },
  "enabledPlugins": { "compact-by-pruning@compact-by-pruning": true },
  "appendPlugins": ["compact-by-pruning@compact-by-pruning"]
}
```

On one Windows machine, `scripts\seat-on-this-machine.ps1` does exactly that from an elevated
PowerShell: it copies the two folders under `C:\Program Files\ClaudeCode\mods\` and writes
`C:\Program Files\ClaudeCode\managed-settings.json`. It refuses to touch a managed-settings file
it did not write. `scripts\unseat.ps1` undoes it. Run the seat script again after any change to
the plugin code: the seated copy is what loads.

Before doing this, know that:

- a device-level settings file is ignored, silently, once the organization delivers managed
  settings from its admin console: the plugin then stops answering and the summary comes back;
- having any managed-settings file on a machine makes the guard load for every session on it;
- Claude Code's documentation gives the file's place as `/Library/Application Support/ClaudeCode/`
  on macOS and `/etc/claude-code/` on Linux. Only the Windows path has been used here.

## Turning it on

Set `COMPACT_BY_PRUNING=on` in the environment of the sessions that should use it. Per project,
in the `.claude/settings.local.json` of the folder the session starts in (a worktree needs its
own):

```json
{ "env": { "COMPACT_BY_PRUNING": "on" } }
```

Or for one session, in the shell that starts it. Start a new session afterwards, then run
`/compact` when the context is large. A toast gives the size before and after, and a dim row
on the screen holds the report: what was cut by kind, what was carried across, what has to be
done again, where the full texts are, and what the prune cost. The report is saved next to the
full texts as well. A prune rewrites the prompt cache: once the cache has expired (an hour
without a request, with the one-hour cache) that costs nothing extra, so the best moment to
prune is on coming back from a pause.

## Settings

All read from the session's environment.

| Variable | Effect |
|---|---|
| `COMPACT_BY_PRUNING=on` | Turns the plugin on |
| `COMPACT_BY_PRUNING_ALLOW_IMAGE_LOSS=on` | Prunes even when the newest messages hold images |
| `COMPACT_BY_PRUNING_ALLOW_INJECTED_LOSS=on` | Prunes even when the request cannot be read |
| `COMPACT_BY_PRUNING_CALLS=pair` | Hands every call back in its own message instead of in its batch |
| `COMPACT_BY_PRUNING_WRITE_BODIES=prose` | Also shortens the bodies of old documents written to prose files; `prose-small` only those under 12,000 characters |
| `COMPACT_BY_PRUNING_KEEP_MESSAGES`, `_KEEP_BODY_MESSAGES`, `_PROTECT_CHARS`, `_MIN_CHARS`, `_MIN_REDUCTION` | The tail, the newest messages in which no file body is shortened, the protected output, the smallest text worth shortening and the 10% floor; for tests on short sessions |

## Repository layout

| Path | Role |
|---|---|
| `plugin/src/prune.ts` | The pruning rules, as pure functions |
| `plugin/src/report.ts` | What the person is told: the report's text, the state of the prompt cache, what a rewrite costs |
| `plugin/hooks/register.ts` | The engine side: the `session.compact` hook |
| `tests/` | Unit tests: `node --test tests/prune.test.ts tests/report.test.ts`; the hooks module against a stand-in for the engine: `node --import ./tests/resolve-ts.mjs --test tests/hook.test.ts` |
| `e2e/run.sh` | End-to-end test on a scratch session, with the plugin seated |
| `e2e/chain.mjs`, `e2e/request.mjs`, `e2e/probe/` | Its checks: the transcript after a prune, and the request the model is really sent; the probe is a test-only plugin |
| `bench/` | Offline bench over local transcripts: `node bench/run.mjs`, `node bench/plugin-check.mjs`; `node bench/evaluate-prune.mjs <session-id>` measures one real prune |
| `scripts/` | The scripts that seat the plugin on one Windows machine, and the check a release has to pass |
| `spike/` | The throwaway experiment that proved the mechanism; not installed by anything |
| `docs/` | The design record, and the evaluation of every real prune measured |

Node 24 or later, no dependencies. The bench reads transcripts under `~/.claude/projects` and
writes reports to `bench/reports/`, which is not committed. Nothing in this repository makes a
network request.

## Prior art and credits

The idea of keeping the conversation verbatim and deleting tool output instead of summarising it
is not new here.

- [fast-jev-compaction](https://github.com/tamaratran/fast-jev-compaction) and its forks do it by
  asking a hosted model what to delete. This project measured that approach as a judge and
  dropped it: it ranked what would be used again no better than recency did.
- [verbatim-compaction](https://github.com/alexkohinor/verbatim-compaction) does it by rules and
  without a model, like this plugin. Going by its README in November 2026, it removes superseded
  reads whole and trims long tool inputs, which this plugin does not do. This plugin saves every
  output it cuts, drops thinking everywhere, and carries skills, background reports and
  mid-turn messages across; whether that project does the same has not been checked.
- OpenCode, Gemini CLI, Cline and OpenHands each prune or mask old tool output in their own
  harness; the design record lists what each one protects.

The papers and the Anthropic documentation the design rests on are cited in
[docs/design.md](docs/design.md).

## Licence

MIT. See [LICENSE](LICENSE).

This is an independent project. It is not made, endorsed or supported by Anthropic.
