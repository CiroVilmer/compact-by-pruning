# Compact by pruning: design record

Verbatim compaction for long Claude Code sessions.

A note on names. Until it was published the plugin was called `context-pruner`: its settings
started with `CONTEXT_PRUNER_`, its notes in a conversation with `[context-pruner:`, the seat
scripts lived in `spike/` and the bench wrote its reports to `bench/corridas/`. Sections written
before the rename keep those names, log lines and toasts included. Today the plugin is
`compact-by-pruning`, the settings start with `COMPACT_BY_PRUNING_`, the seat scripts are in
`scripts/` and the reports go to `bench/reports/`.

Status: implemented as v0.2 on 2026-11-19. This document is a record in the order things were
found: a later section replaces an earlier one where it says so, and the earlier one is left
as it was written. "Implementation v0.2" is the current state.

## Problem

Sessions run for days and reach 400K-900K tokens of context, with auto-compact off because the
built-in summary makes the agent drift from the work in progress. Every API call re-reads the
whole context. The goal is to bound context growth without ever replacing the conversation with a
summary.

## What the context is made of

Measured on 18 sessions above 400K that were never compacted. Thinking is not stored in clear
text, so its size is estimated as billed output minus visible output; the split below closes at
about 2.6 characters per token for visible content.

| Part | Share | Prunable |
|---|---|---|
| Thinking from earlier API calls | ~25% | Yes, by rule |
| Tool results | ~22% | Partly, needs judgement |
| Tool inputs (Write bodies, shell scripts, subagent briefs) | ~19% | Partly, goes with a dropped call |
| Session start (system prompt, tools, CLAUDE.md, skills) | ~12% | No |
| Injected notices (hooks, reminders, notifications) | ~10% | Not in v1 |
| User text | ~8% | Never |
| Assistant text | ~4% | Never |

Thinking is kept for the whole session: all 730 API requests recorded in three sessions carry
`context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] }`.

Consequence: a plugin that only prunes tool results (fast-jev-compaction and its forks) reaches
about a fifth of the context. The largest single part is thinking.

## Bench results (rules-v1)

`bench/` simulates one prune per session at a trigger and then checks, with hindsight, whether
the agent later reused content the prune removed. Three judges handle what the rules leave
undecided: keep everything (`rules`), drop everything (`mask`), drop only what was never reused
(`oracle`, a perfect judge). The bench writes its reports to `bench/corridas/`, which is not
committed: a report lists the projects of the machine it ran on.

| Trigger | Sessions | rules | mask | oracle |
|---|---|---|---|---|
| 300K | 21 | 14.0% (1.6-21.9) | 26.2% (9.2-46.5) | 25.7% (9.2-39.3) |
| 500K | 17 | 23.2% (9.8-30.2) | 39.1% (20.5-52.6) | 37.4% (19.8-47.9) |

Median reduction of the context at the cut, with the range in parentheses.

What the runs showed:

- Old thinking is about half of everything a prune can save (790K of 1.6M tokens at 300K under
  the oracle, 1.59M of 3.1M at 500K).
- The other half is the judge's: 12 candidates per session at 300K, 30 at 500K. Reads are 64% of
  those tokens, shell output 31%.
- Only 8.6% of candidates at 300K (22 of 256) and 7.6% at 500K (39 of 510) were reused afterwards.
  Dropping all of them costs about one wrongly dropped item per prune.
- Reuse is almost all Reads: 19 of the 22 reused items at 300K. Shell output was reused verbatim
  in 3 of 114 cases.
- Content rules are not worth having as rules. "Read superseded by a later read or rewrite",
  "command run again later" and "Write body" together save 22K tokens at 300K (1.3% of savings),
  and they are not safe: 2 of 3 stale reads and 9 of 51 Write bodies (500K) were reused.
- A prune at 300K removes about a quarter even with a perfect judge. At 500K it removes more
  than a third.

### Jev as the judge (jev-v1)

The code of this experiment (the request builder, the client and the redaction of secrets) was
removed from the repository before it was published: the judge was rejected, and nothing left in
the bench sends anything anywhere. The numbers stay as the record of why.

Run on a subset of the sessions (16 at 300K, 14 at 500K): 124 requests, about 530K
tokens, about $0.02, no failures, 225 ms median per request. Model `jev-1.13.0`, the block
protocol of section 4 below.

| Trigger | Candidates | Reused later | rules | mask | oracle | jev |
|---|---|---|---|---|---|---|
| 300K | 152 | 15 | 14.3% | 27.2% | 25.8% | 26.8% |
| 500K | 362 | 24 | 23.6% | 37.8% | 37.1% | 37.4% |

- With the thresholds of section 4 Jev drops almost everything, so it behaves like `mask`.
- Its keep probabilities sit in a narrow band: median 0.22, 90% of candidates below 0.29-0.35.
- It does not rank reuse well: AUC 0.69 at 300K and 0.59 at 500K. "Newer items are needed"
  scores 0.68 and 0.60; "larger items are needed" scores 0.76 and 0.74.
- The safest cut it offers is "drop below 0.2": a third of the candidates and a quarter of the
  tokens, with 3 and 4 reused items among them.

What this does and does not show: the label is verbatim reuse, which favours large items and
misses paraphrase, so it cannot prove Jev's judgement is wrong. It does show that this protocol
buys nothing measurable over dropping every old large result, at the price of sending session
content to a third party. Jev is therefore out of v1 (see section 4).

Limits of the bench: reuse is detected only as verbatim lines, so paraphrased reuse is missed and
the reuse counts are lower bounds; dropped thinking cannot be checked at all; one prune per
session, so repeated prunes are not simulated; attachments and images are not modelled.

## Design

A Claude Code mod on the `session.compact` event that returns an edited message list. User and
assistant text is never rewritten, reordered or removed.

### 1. Trigger

- Prune when the session resumes with a cold prompt cache (idle longer than the cache TTL) and the
  context is above a floor, default 250K. The cache has to be rewritten anyway, so the prune
  costs nothing extra.
- Otherwise prune at a ceiling, default 450K.
- A prune rewrites history, so the whole remaining context is written to the cache again. At list
  price ratios (cache write 1.25x-2x input, cache read 0.1x), a prune that removes a quarter of
  300K pays for itself after roughly 35-55 further API calls. Prune rarely and in large steps.
- Never trigger from `turn.complete` in a loop. One attempt per crossing; the next attempt needs
  the context to have grown by at least 20% since the last one.

### 2. Never touched

- All user and assistant text. Constraints and decisions live there; two 2026 papers report that
  summarising compactors keep 17% of injected constraints and drop about a third of rules at the
  first compaction.
- Everything from the newest 10 API calls, and the newest 40K tokens of tool output.
- Subagent reports (Agent tool results).
- Any item smaller than 1,500 characters.

### 3. Rule: drop old thinking

Thinking older than the newest 10 API calls is dropped. In the mods API a message is either
handed back with the engine's `handle` (kept whole) or rebuilt from `role`, `text` and tool
blocks; `SessionMessage` has no thinking field, so a rebuilt assistant message carries none.

This is the largest saving and the least verified step. See Verification.

### 4. Old large tool output: mask in v1, judge later

Candidates are tool calls outside the protected windows with a result or input of 1,500
characters or more: Reads, shell output, search results, Write bodies, large shell scripts.

v1 drops all of them and relies on section 5 to make every drop recoverable. The bench puts the
cost at about one reused item per prune, nearly always a file read that one extra Read restores,
and the first Jev run did not reduce that cost. The judge stays a pluggable interface (it is one
in the bench). It comes back when it beats masking on a better label: the live regret counter of
section 6, or a redesigned question.

The protocol that was tested, kept here as the starting point for that redesign:

- A block is one episode: the items between two user prompts, split further if it exceeds about
  20K tokens.
- Each request carries the goal (the last three user prompts, verbatim), the ledger (section 5),
  a one-line digest of the other blocks, and this block in full fidelity except the candidate
  results, which appear as a 600-character head-and-tail preview.
- Two `noul` questions per candidate, as upstream: should the call stay, should its result stay
  verbatim.
- Facts go in the question rather than in a rule: the file was read again later, the file was
  edited later, the command was run again later, the result is an error, age in API calls.
- Thresholds differ by how recoverable the content is. A Read of a file on disk is dropped below
  0.5: a wrong drop costs one extra Read. Shell output, web fetches and MCP results are dropped
  only below 0.3: they may not be reproducible, and the bench cannot see paraphrased reuse of them.
- Answers are cached per tool call and only asked again once the item is 50 API calls older.
- Model pinned to a fixed Jev version; thresholds are calibrated per version.
- Cost: about 30 candidates and under 150K input tokens per prune, below one cent at $0.042 per
  million tokens.
- Privacy: user text, assistant text, tool inputs and result previews of the session go to
  TypeSafe. Secrets are redacted first (ported from the smart-jev-compact fork). A per-project
  switch turns the judge off; the pruner then runs the thinking rule only.

### 5. What a removal leaves behind

- A dropped result keeps its first 300 characters and one line that says the content is
  incomplete and how to get it back: re-read the path, re-run the command, or open the saved copy.
- Dropped results are written to a local drawer (`.context-pruner/<session>/`) with an index, so
  nothing is unrecoverable.
- A dropped call leaves one ledger line. Tool inputs are never truncated in place: a shortened
  Write body in history would invite the model to write shortened files.
- The ledger is one message at the tail, replaced at each prune: files created or edited, with
  the last action on each; commands whose output was dropped; open tasks; the drawer path.

### 6. Outcome control

- Below 20% reduction the prune is not applied: the hook returns `{ skip }` and a toast suggests
  a handoff. It never falls back to the built-in summary. `/compact native` remains available.
- Every decision is logged with its layer, probabilities and tokens.
- Live regret counter: a Read or command repeated within 20 API calls of its result being dropped
  is recorded, to recalibrate thresholds from real use.

### 7. Subagents

`session.compact` also fires for a subagent's own transcript (`agentId`). The same pipeline
applies, with a lower ceiling (default 150K), once subagent definitions set `autoCompactWindow`.

## Ideas evaluated and not adopted

### Graded compression levels for tool output

Idea: assign each old result an importance level and compress it more or less with code rules.
Tested with `bench/experiment-levels.mjs`: for each old large result, how much of the text a
compressor keeps against how much of the later-reused lines it keeps.

| Compressor | Text kept (300K / 500K) | Reused lines kept (300K / 500K) |
|---|---|---|
| Note only, 300 chars | 4% / 5% | 1% / 7% |
| Head and tail, 1,500 chars | 18% / 21% | 19% / 32% |
| Head and tail, 4,000 chars | 42% / 47% | 42% / 64% |
| Skeleton (definitions, errors), 1,500 chars | 10% / 13% | 2% / 7% |
| Skeleton, 4,000 chars | 14% / 16% | 2% / 7% |

- Partial truncation keeps reused content roughly in proportion to the text it keeps. No level
  keeps most of the value for a small share of the size.
- A structural skeleton does worse than proportional: what gets reused is function bodies in
  Edit calls, not signatures or headings.
- Levels therefore only pay off with a signal that says which items deserve the gentle level.
  The signals available are weak: Jev's AUC is 0.59-0.69, recency 0.60-0.68.
- Reuse is rare to begin with: 22 of 256 old large results at 300K, 41 of 588 at 500K.

Adopted instead: two classes by recoverability, which code can decide exactly. Content that is
on disk or can be re-run is reduced to a note with its pointer. Content that may not be
reproducible (web fetches, MCP and browser results) is saved to the drawer before it is reduced.

### Summarising old thinking with a small model

Not possible: the client does not hold the thinking in readable form. Of 25,301 thinking blocks
in 731 transcripts, 97.3% have an empty `thinking` field and only an encrypted `signature`
(2,915 characters on average); the rest hold a short status line (median 203 characters). The
mods API's message shape has no thinking field either. A thinking block cannot be replaced by an
edited one, because the signature would no longer match, so a summary could only be inserted as
assistant text, which would put model-written prose into a record this design keeps verbatim.

The choice for old thinking is keep or drop.

## Spike result (2026-11-18): blocked by the organization guard

`spike/thinking-drop/` is a throwaway mod that answers `session.compact` with the same messages,
old assistant messages rebuilt without their handle. Run headless on a scratch session
(Claude Code 2.1.326, `--plugin-dir`, `/compact`).

- The mod loads and validates: `hooks module thinking-drop-spike@inline loaded (worker,
  environment 2, tier user); events: session.start,session.compact`.
- Its compaction hook never runs. The debug log says why:
  `cc-plugin-sec-default@builtin seated outermost: the organization is team`, then
  `thinking-drop-spike: session.compact bypassed by cc-plugin-sec-default (tier user); beneath runs`.
  The built-in summary ran instead.
- The same log shows another user mod's `prompt.compose` hook bypassed the same way: the guard
  covers more than compaction.

Consequences:

- On a Team or Enterprise plan a user-installed mod cannot replace compaction. This holds for
  this design and for fast-jev-compaction and its forks, which would fall back to the built-in
  summary with a toast.
- The mod reference says a mod the organization does not seat is in the `user` tier, and that a
  Team or Enterprise plan sets aside `prependPlugins`/`appendPlugins` from user settings. The
  remaining road is an organization-seated plugin: managed settings that enable it from a remote
  marketplace and list it in `appendPlugins`. Not tested; whether a hook in that tier reaches
  `session.compact` is unknown.
- The core question (does a rebuilt message lose its thinking, does the API accept it) is still
  open. The same spike should run unchanged on a personal plan, where the security plugin is not
  seated.
- A probe of API-side context editing through `CLAUDE_CODE_EXTRA_BODY` (`clear_thinking` with
  `keep` of one turn) was inconclusive: no error, but the request record did not show the
  override and per-call context sizes on resumed headless turns were too noisy to read.

### The organization road

From the mods admin and managed-settings documentation (read through a research summary) and
this build's type definitions:

- The guard bypasses user-tier hooks on `session.compact`, `prompt.compose`, `prompt.section`,
  `prompt.context`, `prompt.attachment`, `skill.prompt`, `attribution.text`, `settings.read`,
  the classic events, and some `session.append` rows. Only a plugin that counts as the
  organization's own runs hooks on those events.
- A plugin counts as the organization's when managed settings enable it in `enabledPlugins`,
  declare its marketplace in `extraKnownMarketplaces`, and list it in `prependPlugins` or
  `appendPlugins`. The marketplace is a remote source, or a directory at an absolute path that
  only administrators can write, listing the plugin by relative path.
- Managed settings on Windows: server-managed (claude.ai admin, owner only, applies to every
  member of a Team), then `HKLM\SOFTWARE\Policies\ClaudeCode`, then
  `C:\Program Files\ClaudeCode\managed-settings.json`. The first source that delivers a policy
  key wins. The test machine had none of them.
- `appendPlugins` runs after every user mod and leaves the guard outermost.

Chosen for the spike: a device-level `managed-settings.json` with a directory marketplace. It
affects this machine only, publishes nothing and is undone by deleting one file and one folder.
`spike/seat-on-this-machine.ps1` and `spike/unseat.ps1` do it; they need an elevated shell and
are run by the owner of the machine, not by an agent. `spike/run.sh` then runs the measurement.
The spike is inert unless `THINKING_DROP_MODE` is set, so seating it changes no other session.

Not yet known: whether a hook in the `append` tier is handed `session.compact`. The
documentation implies it and the run will show it (`tier append` in the debug log, and no
`bypassed` line).

## Spike result (2026-11-19): works once seated by the organization

Seated with `spike/seat-on-this-machine.ps1` and measured with `spike/run.sh` (Claude Code
2.1.326, Sonnet, effort xhigh).

- The plugin loads in the organization tier:
  `hooks module thinking-drop-spike@jev-context-pruner loaded (worker, environment 3, tier append)`.
- Its hook answers the compaction and nothing bypasses it:
  `thinking-drop-spike (append) answered session.compact without next(); nothing beneath it ran`.
- A rebuilt assistant message loses its thinking. In the transcript after the compaction the
  rebuilt rows carry the model name `<synthetic>`, the same text, and no thinking block or
  signature; a row that held only thinking becomes the text `(no content)`.
- The API accepts the conversation: the next turn answers normally on both forks.
- Measured effect, from one base session of five reasoning turns forked twice at the same state:
  context after the control fork 78,501 tokens, after the drop-all fork 73,361. Dropping the
  thinking of five turns removed 5,140 tokens.

What the measurement changes:

- Billed output minus visible output put the thinking of those five turns at 11,689 tokens. Back
  in context it weighed 5,140, about 44%. The estimate used everywhere above overstated thinking
  by roughly a factor of two. One session, one model, so this is a first correction, not a
  constant.
- With that weight (`rules-v2` reports), thinking is about 7% of the context at 300K and 9% at
  500K, not 25%. Old large tool output is the larger part of what a prune can remove.

| Trigger | Sessions | Thinking only | Thinking and all old output | Perfect judge |
|---|---|---|---|---|
| 300K | 24 | 6.8% (0.7-12.7) | 23.4% (5.1-37.3) | 22.3% |
| 500K | 21 | 10.6% (5.5-20.9) | 32.9% (16.1-45.3) | 30.3% |

  These replace the `rules-v1` table. The share table under "What the context is made of" is
  superseded as well: its thinking row is too high and its visible-content rows too low.

What the spike showed about building on this event:

- Handing back every message with its handle is not neutral: the context after a control
  compaction was 1,700 to 4,400 tokens below the context before it, for reasons outside the
  message list (the engine re-injects its own attachments).
- After a hook-answered compaction the next compaction is handed a doubled message list
  (15, then 30, then 56 messages in one run). Messages with handles collapse again when the
  request is built; rebuilt ones do not, so their text is duplicated. The pruner has to
  de-duplicate what it is handed before it rebuilds anything.
- A failed hook is skipped and the built-in summary runs. The hook must carry a `.catch` that
  answers `{ skip }`.
- The spike is inert unless `THINKING_DROP_MODE` is set, and stays seated until
  `spike/unseat.ps1` is run.

## Implementation v0.1 (2026-11-19)

`plugin/` holds the first version. It is narrower than the design above, on purpose:

- It answers `session.compact` and nothing else. It does not trigger compactions: a plugin's own
  `$.session.compact()` skips that plugin's hook, so self-triggering needs a second plugin or the
  engine's own threshold (`autoCompactWindow`). For now the person runs `/compact`.
- It drops old thinking and shortens old large results. It does not drop whole calls, so Write
  bodies and long shell scripts stay; the bench found them a small and risky saving.
- Failed calls are never shortened.
- No ledger: every shortened result keeps its call and carries its own note.
- No judge.
- Duplicate assistant rows are removed by key within one assistant run, and the protected tail
  is moved back to the start of a run so a row and its duplicate are never split.

Checked so far:

- 13 unit tests of the pruning rules (`tests/prune.test.ts`).
- The same code over real sessions cut at the trigger (`bench/plugin-check.mjs`): on 26 sessions
  at 300K and 22 at 500K the text is unchanged and in order, no call appears twice, no result
  loses its call and the tail is untouched. It frees a median 20.8% of the context at 300K
  (17.6% results, 4.7% thinking) and 26.8% at 500K (18.3% and 7.8%).
- The hook sizes only what it shortens, so its floor is 10%: at 15%, half of those sessions
  would have been skipped.

### First end-to-end run (2026-11-19): a bug that left everything in context

The seated plugin loaded in the `append` tier and answered both compactions without an error,
but the first prune freed nothing: the context after it was 90,781 tokens against 87,234 before.

Cause: a tool result kept with its handle stays attached to the call row it answered. The
transcript is a chain of rows linked by `parentUuid`, and what is sent is the chain back from
the newest row. The tail started at a tool-result row whose call had been rebuilt, so that one
kept row pointed at the original call row and pulled the whole original conversation back in:
36 rows from before the compaction were still sent, five of them whole file results, and the
rebuilt rows were not on the chain at all. The agent then answered a recall question from
content it should no longer have had.

Fix (in `plugin/src/prune.ts`, with tests):

- A call and its result are always on the same side of the tail.
- The tail starts only at a user prompt or right after tool results, and never while a call is
  still waiting for its result.
- Before the tail every tool-result row is rebuilt, shortened or not, because its call row is.
- Duplicate result rows are dropped by tool call id, like duplicate call rows.

`e2e/chain.mjs` is now the decisive check: it walks that chain and fails when a row from before
the compaction is still on it. On the buggy run it reports 36 such rows for the first prune.

Still open after this run:

- The fix has not run in a session; the seated copy predates it.
- Whether a tail that holds complete call/result pairs, all kept with their handles, chains
  cleanly. The `wide` fork of `e2e/run.sh` tests it.
- Each hook-answered compaction re-injects session material (hook output, deferred tool
  listings): 20K characters more than before in this run. On a short session that outweighs
  what a prune frees; on a long one it is a fixed cost the bench does not model.
- The recall test of that run proved nothing: the file contents were a formula the model could
  extend. The files are random now.

### Second end-to-end run (2026-11-19): it works with a short tail, and the rule is stricter

With the fix seated, three forks of one base session (95,707 tokens before compacting):

| Fork | Rows from before the compaction still sent | Context after |
|---|---|---|
| Pruned, 4-message tail | 0 | 74,965 |
| Built-in summary | n/a | 86,889 |
| Pruned, 12-message tail holding call/result pairs | 37 | 97,965 |
| The first fork, pruned a second time | 62 | 79,836 |

- The short-tail prune is the first clean one: six results shortened, nothing from before the
  compaction on the chain, 20,742 tokens freed (22%), and less context than the built-in summary
  left. Asked for a record that had been cut, the agent read the file again and answered
  correctly; the six full outputs were in the drawer.
- The other two failed the same way as before. A kept tool-result row stays attached to the
  original row of its call even when that call row is kept as well. The engine gives a kept row
  a new id but leaves a result's link pointing at the old one.

So the rule is absolute: no tool-result row keeps its handle, anywhere, and neither does a call
row. `plugin/src/prune.ts` now rebuilds every tool row, in the tail too. In the tail nothing is
shortened; prompts, assistant text and thinking keep their handles.

What that costs:

- A rebuilt tool result is text only, so an image in a tool result does not survive a prune.
  4.7% of tool results in the transcripts hold one (2,098 of 44,729), most of them a Read of an
  image file. The rebuilt result says an image was removed and, for a file, to read it again.
- Images in the newest messages are the ones still in use. A prune asked for by hand stops and
  says so when the tail holds any, unless `CONTEXT_PRUNER_ALLOW_IMAGE_LOSS=on`. On real sessions
  cut at the trigger that is 3 of 27 at 300K and 4 of 23 at 500K.
- In the tail, a thinking row now sits next to a rebuilt call row instead of its original.
  Whether the API accepts that is untested; `CONTEXT_PRUNER_TAIL_THINKING=drop` removes those
  thinking rows instead, and the next run tries both.

### Third end-to-end run (2026-11-19): every variant behaves as designed

With every tool row rebuilt, five forks of one base session (94,901 tokens before compacting):

| Fork | Rows from before the compaction still sent | Context after |
|---|---|---|
| Pruned, 4-message tail | 0 | 74,806 |
| Pruned, 12-message tail holding calls, results and an image | 0 | 85,125 |
| The same, thinking next to calls dropped | 0 | 85,095 |
| The first fork, pruned a second time | 0 | 76,732 |
| Built-in summary | n/a | 86,601 |

- The chain is clean in all four pruned cases, including the two that failed before.
- The short tail frees 20,095 tokens (21%). The wide tail frees 9,776 (10%): half of the file
  results are inside it and stay whole. Both leave less context than the built-in summary.
- The guard fork refused, as it should: `Not compacted · context-pruner: the newest messages
  hold 1 image results that a prune cannot keep`.
- Recall: asked for a record that had been cut, the agent read the file again and gave the
  right value.
- A separate run put thinking next to a tool call inside the tail. Kept or dropped, the chain is
  clean and the API accepts the next turn. The context differs by 20 tokens between the two, so
  the kept thinking is probably not sent once its call row is rebuilt; `keep` stays the default
  because it costs nothing.

### First real session (2026-11-19)

Turned on for one long working session on a front-end project, pruned once by hand at 549,755
tokens.

- The next API call reported 312,554 tokens: 237,201 freed, 43%.
- `e2e/chain.mjs`: 0 rows from before the compaction still sent.
- User prompts and assistant text identical before and after. 44 results shortened and saved,
  25 image results replaced by a note, thinking blocks on the chain from 94 to 6.
- The text of the five skills loaded earlier in the session (52,252 characters) is not in the
  conversation after the prune, and the session never loaded them again. An earlier version of
  this note said three skills and that they were reloaded; both were misreadings of rebuilt rows.

The evaluation is `docs/evaluations/2026-11-19-first-real-prune.md`. What it changed is the next
section.

Still not checked:

- More than one real session.
- An automatic compaction at the context limit, and a subagent's compaction.
- Whether dropping thinking changes how well the agent keeps to the work.

## Implementation v0.2 (2026-11-19): what the first real prune changed

The evaluation found four kinds of content lost that nobody had decided to lose, and the research
that followed found one rule the first version broke without knowing. Each change below names
its evidence.

### What changed

1. **Every result goes out right after its call.** The engine hands some batches of parallel
   calls over as call, call, call, result, result, result (4 of 65 batches in the real session,
   and every batch in a headless run). Each rebuilt row becomes its own message, so every call
   but the last had no result after it and the engine sent
   `[Tool result missing due to internal error]` instead: 8 results in the real session, one of
   them a web search that cannot be repeated. `applyPrune` now sends each result directly after
   its call wherever its row stood.
2. **A ToolSearch result is not an image.** Its content is a reference that loads a tool, with
   no text; the rule "no text means an image" matched it. It now gets its own note, which names
   the tools and says to search again, and it no longer counts for the image guard. The tools
   are still unloaded: a rebuilt result is text only.
3. **Injected text is carried across.** The rows a hook is handed hold no injected text, and a
   compaction answered by a hook does not put it back. Verified with a probe plugin on a scratch
   session: `$.session.messages()` shows a Skill call's result as 26 characters and no body;
   `$.session.messages({ as: 'api' })` shows the body as a text block after the results of the
   same user message. The hook now reads the request and hands back, whole and in the same
   place, three kinds of block: a skill's body, a background task's or subagent's report, and
   what the user typed while the agent was working. That last one travels the same way and
   would have broken the project's first rule the first time it met a prune. A skill run as a
   slash command is injected after its prompt instead of after a result; the engine keeps that
   one by itself, with the prompt's handle, so the pruner leaves it alone.
4. **No thinking is handed back, in the tail either.** See the research below.
5. **The toast says what happened.** "All text kept" was untrue on the first real prune. It now
   lists what went, what has to be done again and what was carried, and claims only that prompts
   and replies are untouched.
6. **The bench reads thinking instead of estimating it.** Usage rows report
   `output_tokens_details.thinking_tokens`. Fitted on the real session, one of those tokens
   costs 1.03 back in context, not the 0.44 that corrected the old estimate. With it the plugin
   frees a median 27.6% at 300K (14.4% results, 9.8% thinking, 31 sessions) and 33.9% at 500K
   (18.3% and 12.8%, 26 sessions).

### Approaches considered

For the parallel calls:

- *Batch*: the calls of one response in one message, their results in the next. This is the
  shape the API documents and the one the request had; the request says which calls went
  together. The end-to-end run showed the engine accepts it: the request after the prune has
  the same two messages with several calls as before it, five calls in the larger. The default.
- *Pair*: every call its own message, followed by its result. 235 of the 243 results of the
  real session went out in this shape and arrived, and it is what the pruner does when the
  request cannot be read. It shows the model a history with no parallel calls. Kept behind
  `COMPACT_BY_PRUNING_CALLS=pair`.
- Rejected: leaving the rows in the order handed over. It is the bug.

For the injected text:

- *In place, as text of the result row it followed.* The request had it there, as a text block
  after the tool results of one user message. The end-to-end run showed the engine keeps the
  text of a rebuilt result row. Chosen.
- *In place, as a user message of its own.* It works too; built, tried in the same run and
  removed, since the first reproduces the request exactly and this one adds a message.
- Rejected: inside the tool result's own text. It is certain to survive, but it changes what
  the model was shown, and a notice or a typed message has no tool result of its own.
- Rejected: at the end of the conversation, the way the built-in compaction re-attaches skills.
  That is where the reported failures come from: text re-attached after a compaction read as a
  new request and acted on again.
- Rejected: a note telling the agent to load the skill again. The real session shows an agent
  does not notice that a skill is gone.

What is carried is chosen by how the engine opens the block (`INJECTED_KEPT` in `prune.ts`),
which depends on the engine's wording. If a new version rewords them the blocks are lost as
before, and the hook's log counts every injected block it left behind, so a jump there shows it.
Not carried, on purpose: listings and instructions, which the engine sends again by itself, and
hook output and reminders, which are notes about one moment.

### Research: can this break the model?

Four questions, each with a web researcher, the sources the answers rest on then read first
hand.

- **Thinking.** On Claude 4.5 and later every thinking block is bound to everything sent before
  it. A request fails the check if an earlier message was changed, inserted, moved or deleted
  after the block was produced; on Fable 5.2 and Mythos 5.x that is a 400 error, on Opus,
  Sonnet and Haiku 5.5 either a 400 or stale reasoning reaching the model. Anthropic's rule for
  a client that cuts older turns: "remove the kept turns' thinking", and "cut rarely, in large
  steps", since each cut invalidates the kept thinking again. Leaving thinking out is allowed
  when it is the oldest, the newest or all of it, never one in between. The first version kept
  thinking in the tail; it did not fail only because Claude Code drops such blocks itself (the
  transcript of the real session records two dropped for `prefix_mismatch`). Thinking the model
  produces after a prune is valid.
  [Prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks),
  [Change tools or instructions](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/change-tools-or-instructions).
- **Parallel calls.** Results of calls made together belong in one user message; splitting
  them across user messages "teaches" the model to stop calling in parallel. The shape the
  plugin produced, one call and one result per message pair, is not the documented wrong shape,
  and the docs do not describe it. Measured on the real session: 58.6% of tool-using responses
  made several calls before the prune, 52% after, inside the spread between quarters of the
  session (46% to 64%). No effect seen, in 51 calls.
  [Parallel tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use).
- **Clearing results.** Anthropic's own mechanism (`clear_tool_uses_20250919`) replaces old
  results with placeholder text, keeps the calls, keeps the last three pairs by default, and
  takes a minimum amount to clear so that a clear is worth its cache write. The same page says a
  client that shortens something it already sent invalidates the thinking after it. The plugin
  does the same thing from the client side, with more left in place: a 300-character head, a
  path to the full text, and about ten calls of tail.
- **Papers.** Masking old observations matched summarising on solve rate at about half the
  cost on SWE-bench Verified with SWE-agent; a tail of the last 10 turns did better than 20
  (The Complexity Trap, arXiv 2508.21433). One thinking model lost 10% under masking and 22%
  under summarising. AgentDiet (2509.23586) found the best threshold for what to reduce at 500
  tokens, against 0 and 2,000. Deleting an agent's reasoning was neutral on code tasks and hurt
  where state lived only in the reasoning (2609.29875). The plugin's settings sit where these
  point: 1,500 characters is about 670 tokens, 30 messages is about ten calls. These numbers
  came through a fetch model's summary and were not checked against the papers' tables.
- **Skills.** OpenCode never prunes the output of its `skill` tool, and a fork of it also
  protects the subagent tool. Claude Code's own compaction re-attaches skills under a budget,
  reported as 5,000 tokens a skill and 25,000 in all, from secondary sources.

What the research did not settle: no study measures a 300-character head against a bare
placeholder, the wording of a placeholder, or dropping Claude's own thinking on a coding
benchmark.

### Checked so far

- 34 unit tests. Each new one was seen failing first, and the ones for injected text were also
  run against the code with the guarded line removed.
- The plugin's own code over real sessions cut at the trigger (`bench/plugin-check.mjs`), 31
  sessions at 300K and 26 at 500K: text unchanged and in order, no call twice, every call
  followed by its result, no tool row with a handle, no thinking handed back.
- `e2e/chain.mjs` now fails the first real prune, on its 8 results sent as missing.
- The new end-to-end script run against the v0.1 seat, as a baseline. It reproduces what the
  real session showed, on a scratch session of 98,477 tokens: in every pruned fork 5 of the 9
  results went out as missing, no skill body was sent, and asked for the skill's first rule the
  agent answered `LOST`. Headless, every parallel batch arrives as calls then results, so the
  fault that hit 4 of 65 batches in the real session hits all of them here.

### Fourth end-to-end run (2026-11-19): the new code, and one more fault

Seated and run on a scratch session of 98,750 tokens, five pruned forks.

| | v0.1 seat | v0.2 |
|---|---|---|
| Results sent as missing, per fork | 5 of 9 | 0 |
| Skill bodies in the request after the prune | 0 | all |
| Asked for the skill's first rule | `LOST` | the rule, word for word |
| Record that was cut | read again, right | read again, right |

What the run decided:

- The engine accepts a rebuilt message with several calls, and keeps text on a rebuilt result
  row. Batch became the default; the separate-message carrier was removed.
- A rebuilt result that carries the record the transcript stored does not get its image back:
  0 images either way. The experiment (`keepRecords`) was removed, and the image guard stays.
- A skill run as a slash command came back twice: once kept by the engine with its prompt, once
  by the pruner. The pruner no longer carries text injected after a prompt.
- **Kept replies are sent twice when the session is resumed.** An assistant row handed back
  with its handle keeps the id of the response it came from. A resumed session gathers every
  stored block with that id, the ones before the compaction too: the two kept replies went out
  as `text, text`, and the last with its thinking in front (which the engine then dropped for
  `prefix_mismatch`). The v0.1 seat does the same; the real session did not show it because it
  was never resumed after its prune. The pruner now rebuilds every assistant row. Only prompts
  keep their handle.
- The context sizes of the forks are not comparable to within several thousand tokens: each
  process loads a different set of tool listings. Two forks with the same conversation, to the
  character, reported 69,989 and 79,428. Earlier statements in this document that a pruned
  fork left less context than the built-in summary rest on the same kind of number. The script
  now prints the characters of the conversation itself.

### Fifth end-to-end run (2026-11-19): the code as it stands

Seated again and run on a scratch session of 100,410 tokens: three pruned forks (the defaults
with a 4-message tail, the same with `pair`, the defaults with a 12-message tail), a second
prune of the first, the guard and the built-in summary. Every turn resumes the session in a new
process.

| Check | Before any compaction | After a prune |
|---|---|---|
| Messages with several calls, and the most calls in one | 2, 5 | 2, 5 (0 and 1 with `pair`) |
| Calls without their result in the next message | 0 | 0 |
| Results sent as missing | 0 | 0 |
| Replies sent twice | 0 | 0 |
| Thinking blocks sent | 2 | 0, and nothing left for the engine to drop |
| Skill bodies (one loaded by the tool, one by a slash command) | 2 | 2 |
| Tool result text, characters | 46,997 | 4,571 with the short tail, 21,974 with the wide one |

- The same numbers hold on the requests stored in the transcripts, not only in what the probe
  reads: no reply twice, no thinking, no missing result, in all four prunes.
- The body of the skill loaded by the tool sits where it was: after the five results of its
  batch, in the same user message.
- The ToolSearch result reads `this ToolSearch result had loaded NotebookEdit`, and says to
  search again; the image result says to read the file again.
- Asked for the skill's first rule the agent quoted it. Asked for a record that was cut it read
  the file again and gave the right value.
- The second prune found nothing to remove twice and added no text twice.
- The guard refused, as it should.

The run was repeated on 2026-11-24 after the plugin was renamed and seated under its new name,
with the same results on every line of the table.

### Second real session (2026-11-24): v0.2 at work, and where notices really sit

A long session on a front-end project, pruned by hand at 711,920 tokens. The next call reported
383,157: 46.2% freed. The evaluation is `docs/evaluations/2026-11-24-second-real-prune.md`.

- No result sent as missing, no reply twice, no thinking handed back, the five loaded skills
  kept whole, and the 80 responses that made several calls are 80 after the prune, the largest
  with nine calls either way.
- The cache was cold (75 minutes idle), so the prune made the next call cheaper by 657,530
  input-token units instead of costing a rewrite.
- Three of the four subagent reports were lost again. A notice that arrives while a tool is
  running is not a block of its own in the request: the engine appends it to that tool's
  result, after the tool's output. The reader only looked at blocks that follow a result. A
  probe on a scratch session showed it plainly: one result of 1,937 characters in the request,
  78 in the row. A message typed mid-turn is delivered the same way.

The fix: `readRequest` is handed the rows too, takes what each result in the request holds past
its row's text, and keeps the blocks `INJECTED_KEPT` names; `applyPrune` appends them to the
rebuilt result, a blank line before each, which on the probe's session reproduces the request's
result character for character. `splitInjected` tells a tool's output from what rides on it, so
a later prune sizes, saves and shortens the output alone.

Seated and run end to end on 2026-11-25, with a turn in which a background command reports while
another tool runs: the notice is in the request before the prune and after it in all three
forks, once, and still once after a second prune. The result that carries it is the same,
character for character, before and after.

### Open

- Not checked in a real interactive session: a prune followed by a resume, a notice or a typed
  message inside a result (fixed after the second real session, checked on a scratch session
  and by unit tests), and what the person sees in the interface.
- Not checked at all: an automatic compaction, a subagent's compaction.
- A prune costs the model its thinking and a cache write, so pruning often is worse than pruning
  once. A trigger has to respect that; none is built.
- Tool call inputs are the largest part of what a prune leaves (46% of the context after the
  first real prune, 50% after the second) and the plugin does not touch them. The 26 edits after that prune worked
  without reading the files again because the Write bodies were still there.

## Implementation v0.3 (2026-11-25): notices, briefs and a floor that counts thinking

The third real session (`docs/evaluations/2026-11-25-third-real-prune.md`) was an orchestrating
one: 38 subagents, no images. The prune freed 27.6% where the first two had freed 43% and 46%.
What it left was 39% tool call inputs and 16% notices from subagents, neither of which v0.2
touched.

### What changed

1. **Old notices from background tasks are shortened.** A task that ends between turns reports
   as a user row that begins `<task-notification>`. The words are the task's, not the user's.
   Before the tail, one over 1,500 characters becomes a note that says whose words it held,
   quotes the task's summary and the first 300 characters of its report, and names the saved
   copy. It is handed back as a built user message; the row it replaces had a handle.
2. **Old briefs to subagents are shortened.** The `prompt` passed to the Agent or Task tool,
   before the tail and over 1,500 characters, keeps its first 300 and gets the same kind of
   note. Nothing else of the call changes, and no other tool's input is touched.
3. **The floor counts thinking.** The hook sized only the results it shortened and came within a
   point of refusing the third session's prune (10.7% estimated, 27.6% freed). Thinking cannot be
   read, but its signature grows with it: 4.35, 4.45 and 4.53 characters per billed token on the
   three sessions. The estimate now adds the signatures of every thinking block, divided by
   4.45, and what is cut from notices and briefs.

Neither a notice nor a brief is shortened unless its full text was saved first.

### Why these and not the rest

`bench/experiment-inputs.mjs` cuts each kind on top of today's cut of old results, on every
local session that reaches the trigger and runs for 30 more API calls, and counts the items
whose removed lines the assistant used afterwards.

| Kind | Used later, at 300K / 500K |
|---|---|
| Tool result, already cut | 7% / 4% |
| Write body | 22% / 31% |
| Brief to a subagent | 2% / 2% |
| Long shell command | 1% / 4% |
| Notice from a background task | 0% / 0% |

- *Notices and briefs*: used less than what is already cut. Chosen.
- *Write bodies*: the agent goes back to one in three, mostly to rewrite the file from what it
  wrote before. With old Read results already cut, a Write body is often the only copy of the
  file in context. Rejected. Cutting only the bodies a later Write replaced would be safe, and
  is small: none to 44,000 characters a session.
- *Long shell commands*: they are the record of what ran, and they are small. Left alone.
- *Skill bodies*: 6% of what the third prune left. Left alone by decision: a loaded skill is
  what the user asked never to lose, and the first real session showed an agent does not notice
  when one is gone.

The measure sees only lines reused word for word, so for notices, which are prose, it is weak.
What supports it is how an agent works: what it takes from a report it restates in its own
text, and that text is never touched.

Outside evidence, read through research summaries: Anthropic's own clearing of old tool uses can
clear inputs too, off by default and with no warning attached; no study isolates the effect of
cutting an agent's own actions; AgentDiet shortens call arguments together with results at no
loss in pass rate while its plain-deletion baseline lost seven points; and the project closest
to this one cuts long inputs and reports that the middle of a written file is then forgotten.

### Checked so far

- 45 unit tests, each new one seen failing first.
- The plugin's own code over real sessions: all invariants hold on 44 sessions at 300K and 39 at
  500K, now including that only planned notices are shortened and that no tool input changes
  but a planned brief. Median freed 31.2% and 39.2%; notices and briefs add 0.7 and 2.7 points
  at the median and up to 24.9 on an orchestrating session. The hook's own estimate is now
  within two points of the bench's.

- Seated and run end to end on 2026-11-25, on a scratch session of about 114,000 tokens with a
  turn that sends a subagent a brief of 2,261 characters in the background and gets its notice
  as a user row. The engine accepts a rebuilt call whose input was shortened: in every pruned
  fork the brief is 584 characters in the next request, the other fields of the call are as
  they were, and the model answers. With the size limit lowered the notice is replaced by its
  note, sent as a user message. No result sent as missing, no reply twice, no thinking, both
  skill bodies in place; a second prune shortens nothing twice.
- One thing to watch, seen twice in eight one-word turns after a prune in those runs: asked only
  to reply OK, the model added a correction to the puzzle it had answered before the prune. Its
  reasoning for that answer was gone with the thinking. The forks compacted by the built-in
  summary did not do it. Two cases are not a finding, and the puzzle's answer did vary between
  runs, but it is what the literature describes: a conclusion whose reasoning is no longer in
  context gets worked out again.

### Open

- A running session keeps the plugin code it loaded when it started. The third session was
  pruned by the code from before the fix for notices inside results, and lost four reports. A
  session has to be started again after a seating.

## Implementation v0.4 (2026-11-25): messages to subagents, and prose file bodies on request

The first real prune with v0.3 (`docs/evaluations/2026-11-25-first-v0.3-prune.md`) freed 32.4%
and left 661,406 tokens, 45% of them what the assistant had passed to its tools: Write bodies
about 152,000, shell commands 64,000, messages to subagents 29,000. v0.3.1 fixed the one fault
that prune showed: a notice inside a result that is a list of blocks was not found.

### What changed

1. **Old messages to subagents are shortened.** The `message` of a SendMessage call, before the
   tail and over 1,500 characters, keeps its first 300 and gets a note, as a brief does. The
   engine keeps a second copy of the text in the same call; both are shortened.
2. **The bodies of prose files are shortened when asked.** With
   `COMPACT_BY_PRUNING_WRITE_BODIES=prose`, the `content` of a Write to a `.md`, `.mdx` or `.txt`
   file, over 1,500 characters and older than the newest 150 messages (about fifty API calls),
   keeps its first 300 and a note. The note says the body is what was written then, not what the
   file holds now, and to read the file before changing it. `prose-small` leaves a body of
   12,000 characters or more whole. Off by default.

Neither is shortened unless its full text was saved first. No other tool input changes.

### Which inputs, and why a rule

`bench/experiment-input-rules.mjs` scores every old, long tool input on the sessions that reach
the trigger (44 at 300K, 36 at 500K) by what is known at the cut, against whether the agent used
its removed part afterwards.

| Input | Used later, 300K / 500K | How |
|---|---|---|
| Message to a subagent | 0% / 0% (5 and 39 items) | |
| Shell command | 4% / 3% | |
| Edit strings | 7% / 6% | |
| Write body, prose file | 16% / 10% | never by a later Write of the file |
| Write body, code file | 29% / 47% | mostly by a later Write of the file |

- *Messages to subagents*: not one used. Chosen, on by default.
- *Prose bodies*: used about twice as often as the results already cut, and never to rewrite
  the file from memory, which is the use that loses content. A recent one is still being worked
  from: at 300K the newer half is used 27% of the time and the older half 5%; past about fifty
  calls age stops mattering (10% and 10% at 500K). Large documents are used more than small ones
  (29% and 23% from 12,000 characters, 5% and 3% under), in part because a longer text has more
  lines that can match. Chosen as a setting, off until real prunes show how often a cut file is
  read again.
- *Code bodies*: up to one in two is used, by rewriting the file. Left whole.
- *"Written again later" and "read again later"*: almost never true on these sessions (1 and 14
  bodies; none read whole again). Not rules.
- *Shell commands and Edit strings*: left alone, as decided for v0.3.

A model was not given the decision. Cutting every Write body frees, net of the files read
again, the same as cutting exactly the ones never used: 69% against 70% of their characters at
300K, 58% against 58% at 500K, because a wrong cut costs one read of the file. A judge can avoid
those reads; it cannot free more. The signals a judge would use rank later use weakly (age 0.66
to 0.69, size 0.66, code against prose 0.60 to 0.69), no better than the hosted judge did for
results. A summary was not used either: it would put text the assistant did not write into a
call it made, and the file on disk is the whole copy.

Outside evidence, sources opened:

- Gemini CLI is the one harness found that cuts inputs in the live history: any string in a
  call's arguments over 8,000 tokens is replaced by a pointer to a saved file, the other
  arguments untouched. OpenCode clips inputs only in the transcript it hands its summariser;
  Roo Code never does.
- AgentDiet lets a small model rewrite old steps, arguments included, and reports no breakdown
  for arguments. On its tuning set the model reflectors pass 60 to 65 of 100, deleting 75% at
  random passes 64, deleting everything passes 58 and the unreduced agent 65.
- Anthropic's `clear_tool_inputs` clears call parameters with the results. Off by default.

### Checked so far

- 52 unit tests, each new one seen failing first.
- The plugin's own code over 40 real sessions at 500K, with file bodies off and on: all
  invariants hold, now including that no tool input changes but a planned brief, message or
  file body, and that only prose bodies are planned. 39 messages and 87 bodies shortened in
  all; the median freed goes from 39.4% to 41.9% with bodies on.
- Seated and run end to end on 2026-11-25, on a scratch session of about 115,000 tokens that
  also writes a plan of 2,601 characters to a prose file. In the fork that asks for file bodies
  the Write call goes out with 732 characters, the path untouched, and the saved copy holds the
  2,601. Asked afterwards for step 17 of the plan, the model read the file and answered with
  the sentence the file holds. In the other forks the body is whole. Every pruned fork: nothing
  from before the compaction sent, no result sent as missing, no reply twice, both skill bodies
  there; the fork with images in its newest messages refused.

### Open

- Not run on a real session. The end-to-end run has no message to a running subagent, and no
  notice arriving inside an image result or a subagent's launch: those two are covered by the
  unit tests alone, the second against the shape a real request showed.
- The 10 to 16% for prose is a lower bound: the measure sees lines reused word for word, and a
  plan being carried out is used without being copied. `bench/evaluate-prune.mjs` counts the
  files whose body was cut and that were read again afterwards; that count decides whether the
  setting becomes the default.

## Implementation v0.5 (2026-11-26): a report that stays, and what a prune costs

Four prunes of one long session (`docs/evaluations/2026-11-25-first-v0.4-prune.md`) showed two
things the toast did not say. A prune rewrites the prompt cache, and whether that pays depends
on the cache: the one made after 14 idle hours cost nothing, since the context was going to be
written again anyway, and of the three made on a warm cache only the one that freed 32% paid
for itself before the next. And the session's floor kept rising, to 855,038 tokens.

### What changed

1. **The report is a row on the screen**, written with `$.ui.log`, which the model is not
   sent. The row is not in the transcript file, so the report is also saved next to the full
   texts as `prune-<time>.txt`, followed by the counts behind it. The toast is one line: the size before and after. Where someone is watching, the row is
   written a moment after the hook returns, since a row written during a compaction lands above
   it; with nobody watching it is written at once.
2. **The cut is given by kind, in tokens**: thinking, tool results, notices, briefs and messages,
   file bodies. The stats count what is removed from each apart.
3. **The cost line.** The hook reads the last megabyte of the transcript for the last request of
   the main conversation and the lifetime of its cache. Past that lifetime the prune cost nothing
   extra. Within it, the calls to pay the rewrite back are
   (write price × size after − 0.1 × size before) ÷ (0.1 × freed): 39, 88 and 135 where 36, 83
   and 129 were measured. Left out when the transcript does not say.
4. **A floor line** when the context is still at 80% of the window or more after the prune.
5. **The sizes are handed back** (`tokensBefore`, `tokensAfter`) for any hook above this one.
   The engine's own record of a compaction keeps its own figures all the same: 375,473 after a
   prune that sent 855,038, and in the end-to-end run 26,959 where about 87,000 went out.
6. **Refusals say more**: the tokens a prune under the floor would have freed, and why a failed
   hook failed.

Nothing is refused on cost. At the limit something has to be done, and the floor of 10% is
there for whoever wants a stricter rule.

### Checked so far

- 11 more unit tests of the report, and 6 of the hooks module against a stand-in for the
  engine, which answers the hook's calls with the shapes the engine's types give. The first 5
  were written after the code and fail when the hook is broken on purpose.
- Seated and run end to end on 2026-11-26. Every pruned fork is clean as before, and the debug
  log of each holds the report as written: in the fork with every cut, the size before and
  after, `tool results 16K (6) · thinking 2K · file bodies 701 (1) · briefs and messages 549
  (1) · notices 149 (1) · 1 image`, what was carried and where the texts are. A fork is
  compacted before its transcript file exists, so there the cost line is left out; the second
  prune of the same session, which has one, got it.

- Run on a real session on 2026-11-26 (`docs/evaluations/2026-11-26-first-v0.5-prune.md`): a
  clean prune of 42.9%, and a report that read well on the screen and said 34%. It listed the 58
  images it removed as a count and left them out of the size. An image a tool read comes with
  the size it is shown at, and width times height over 750 gives its tokens: 79,814 for those
  58, where 78,584 were measured. Removed images are now sized that way, and counted as 1,400
  tokens each where no size is given.

- Seated again and run end to end on 2026-11-26 with the saved report and the sized images.
  Every pruned fork is clean, and each left its `prune-<time>.txt` next to the full texts: the
  report as shown, then the counts. The run's one image is a single pixel, so it weighs nothing
  there; the sizing rests on the unit test and on the 58 images of the real session.

### Open

- The saved report and the sized images have not run on a real session.

## Implementation v0.6 (2026-12-03): thinking sized by block, notices inside results

Three prunes with v0.5 on three projects (`docs/evaluations/2026-12-03-three-v0.5-prunes.md`)
were the first read against their saved reports. All clean, 42 to 46% freed, nothing lost,
nothing cut fetched again in 226 tool calls. Each report said 1.5 to 4.9 points more than was
freed.

### What changed

1. **Thinking is sized block by block.** The hook divided the signatures of all thinking blocks
   by 4.45, the ratio of the first sessions. Over 856 responses with one thinking block, a
   signature is about 870 characters plus 3.4 for each token: 17 characters a token under 100
   tokens, 3.7 from 2,000. `readRequest` now gives `thinkingTokens`, each block as
   (characters − 900) ÷ 3.5. On the nine real prunes on record that is within 7% of what was
   billed; the flat ratio runs from −6% to +30%, the worst on sessions of many short blocks.
2. **Old notices inside tool results are shortened.** A notice that arrives while a tool runs
   sits inside that tool's result, in the request at first and in the row once a prune has
   carried it. `planPrune` now takes what the request holds there, and plans the old ones over
   1,500 characters; `applyPrune` replaces each with the note a row-level notice gets, inside
   the `<system-reminder>` opening the engine gave it, so a later prune still tells it from
   the tool's own output and does not shorten it twice. After the three prunes above these
   notices were 15,049, 32,942 and 52,677 characters.

Left as they are, by the same evaluation: results under 1,500 characters, which average 350 and
would not get shorter; shell commands and Edit strings, 4,000 to 7,000 tokens a session; code
file bodies.

### Checked so far

- 74 tests, the new ones seen failing first: three of the rules, one of the hooks module.
- The plugin's own code over 62 real sessions at 500K: all invariants hold.
- Seated and run end to end on 2026-12-03. In the fork with the size limit lowered, the notice
  that had arrived while a shell command ran goes out inside that command's result as the note,
  in its `<system-reminder>` opening, and its 930 characters are saved next to the other full
  texts; the report counts it with the notice from the row of its own. In the other forks it is
  carried whole. Every pruned fork: nothing from before the compaction sent, no result sent as
  missing, no reply twice, both skill bodies there.

### Open

- Not run on a real session.
- The sizing of thinking was fitted and checked on the same nine prunes.
- The setting that shortens prose file bodies has still not run on a real session. It would
  have freed 6,000 to 29,000 tokens more on each of the last three.

## Verification before building

1. Done, see the spike result of 2026-11-19 above.
   A rebuilt assistant message really loses its thinking, and the API accepts the result, on the
   installed Claude Code version. Blocked on this account; see the spike result above.
2. Dropping old thinking does not hurt continuity. The bench cannot measure this. Run the thinking
   rule alone on real work for a week before adding the judge.
3. The time budget of a `session.compact` handler. One fork reports about 10 seconds, after which
   the engine falls back to the built-in summary, which this design must never reach.
4. Jev limits (64K per request, 32K per question) and data retention terms, from TypeSafe's own
   pages.
5. Whether a setting already controls thinking retention (`clear_thinking` with `keep` lower than
   `all`). If so, rule 3 needs no mod.

## Bench: next steps

- Classify reuse by cost: restorable from disk, re-runnable, not reproducible.
- Simulate repeated prunes over a whole session, with the cache cost of each.
- Model injected notices and images.

## Open decisions

- Fork fast-jev-compaction (MIT) or start a new plugin and port its pairing, token estimator and
  request code.
- Ceiling and floor values, once repeated prunes are simulated.

## Prior art

- fast-jev-compaction: verbatim pruning of tool results with Jev; falls back to the built-in
  summary; re-triggers at 60%.
- jev-compaction-plus: result previews in questions, `minDropChars` 1500, a drawer for dropped
  results.
- smart-jev-compact: secret redaction, answer cache.
- carryover, handoff-on-compact, segue: state ledgers and handoffs around the built-in compaction.
- OpenCode (protect the newest 40K tokens of tool output), Gemini CLI (protect 3 tool turns,
  collapse older output to 2 KB), Cline (keep only the last read of a file), OpenHands
  (mask observations outside the last 5 events).
- Papers: observation masking vs summarisation (arXiv 2508.21433), AgentDiet (2509.23586),
  SWE-Pruner (2601.16746), Lost in Compaction (2608.11242), Benchmarks Are Surprisingly
  Compaction-Friendly (2610.31778). Read through research summaries, not re-opened in full.
