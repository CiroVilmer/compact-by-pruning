# Changelog

What changed in the plugin, newest first. The reasons and the measurements behind each change
are in [docs/design.md](docs/design.md) and [docs/evaluations/](docs/evaluations/).

## Unreleased

Nothing yet.

## 0.6.0 — 2026-12-03

Prompted by three prunes with v0.5 read against their saved reports: all clean, 42 to 46%
freed, and each report a few points too generous.

- **Thinking is sized block by block.** The report, the cost line and the 10% floor divided the
  signatures of the thinking blocks by one ratio. A signature is about 900 characters whatever
  its block holds, plus 3.5 for each token, so on sessions that think in many short blocks the
  ratio ran 19 to 30% over and the reports said 1.5 to 4.9 points more than was freed. Block by
  block the figure is within 7% of what was billed on nine real prunes.
- **Old notices inside tool results are shortened.** A notice that arrives while a tool runs is
  carried inside that tool's result. It was carried whole by every prune from then on, where the
  same notice in a row of its own was shortened. Old and over 1,500 characters, it now becomes
  the same note, in the wrapper the engine gave it, once its full text is saved. A message typed
  mid-turn travels the same way and is still never touched.

## 0.5.0 — 2026-11-26

Prompted by four prunes of one long session: the toast said too much in one line and was gone
in fifteen seconds, and nothing said what a prune on a warm cache costs.

- **A prune leaves a report on the screen.** A dim row the model is not sent: the size
  before and after, what was cut by kind in tokens, what was carried across, what has to be done
  again, and where the full texts are. The toast is now one line, the size before and after.
- **The report says what the prune cost.** If the prompt cache had expired, nothing extra: the
  context was going to be written again anyway. If it was warm, how many later calls it takes to
  pay for the rewrite. Measured on real prunes, one that freed 32% paid back in 36 calls, one
  that freed 12% needed 129.
- **Removed images are sized.** A read image comes with the size it is shown at; width times
  height over 750 is its weight in tokens. The first real prune with this version removed 58
  images, a quarter of what it freed, and its report left them out: it said 34% where 43% was
  freed. They now count in the size, in the cost and in the 10% floor.
- **A context still over 80% full after a prune gets a line saying so**, and that a handoff to
  a new session frees more.
- **The report is saved too**, as `prune-<time>.txt` next to the full texts, with the counts
  behind it: the row on the screen is not in the transcript file.
- **Refusals carry figures and reasons**: how much a prune under the floor would have freed, and
  why the hook failed when it did.

## 0.4.0 — 2026-11-25

Prompted by what the first real prune with v0.3 left: 45% of it was what the assistant had
passed to its tools, and half of that was file bodies.

- **Old messages to subagents are shortened**, like briefs: over 1,500 characters and before the
  newest 30 messages, a message sent to a running subagent keeps its first 300 characters and a
  note. On real sessions no line of one was used again.
- **The bodies of prose files can be shortened, off by default.** With
  `COMPACT_BY_PRUNING_WRITE_BODIES=prose`, the body of a `.md`, `.mdx` or `.txt` file written
  more than about fifty API calls ago keeps its first 300 characters and a note that says to
  read the file before changing it. `prose-small` does the same only under 12,000 characters.
  On real sessions the agent used one prose body in ten again and never rewrote one from memory.
- Not changed, on purpose: the bodies of code files, which the agent rewrites from what it wrote
  before, Edit strings and shell commands.
- No model decides any of this. Measured on real sessions, cutting every body frees the same as
  a judge that knows which ones will be needed, because a wrong cut costs one read of the file.

## 0.3.1 — 2026-11-25

Prompted by the first real prune with v0.3, which lost one subagent's report.

- **A notice inside a result that is not plain text is carried across.** When a tool's result
  is an image, or a subagent's launch, the engine appends a notice as a block of its own inside
  that result. The plugin looked for a blank line before it and found none, so a report that
  arrived while an image was being read was left behind.

## 0.3.0 — 2026-11-25

Prompted by the third real prune, on a session that ran 38 subagents: it freed 28% where the
first two had freed 43% and 46%, because most of what was left was not tool output.

- **Old notices from background tasks are shortened.** A notice that arrives as a user row,
  is over 1,500 characters and sits before the newest 30 messages becomes a note: whose words
  it held, the task's summary, the first 300 characters of its report and where the full text
  is saved.
- **Old briefs to subagents are shortened.** The `prompt` passed to the Agent or Task tool,
  under the same conditions, keeps its first 300 characters plus a note. Nothing else of the
  call changes, and no other tool input is touched.
- **The 10% floor counts thinking.** The estimate sized only the results it shortened and came
  within a point of refusing a prune that freed 28%. It now adds the thinking that is dropped,
  sized from the signatures of the thinking blocks, and what is cut from notices and briefs.
- **Notices the engine appends inside a tool result are carried across.** A notice that arrives
  while a tool runs is not a block of its own: it sits at the end of that tool's result. The
  second real prune lost three of four subagent reports this way. A message typed while the
  agent works travels the same way.
- New setting for tests: `COMPACT_BY_PRUNING_MIN_CHARS`.
- A running session keeps the plugin code it loaded when it started: start a new session after
  seating a new version.

Not changed, on purpose: Write bodies stay whole. On real sessions the agent went back to one
in three of them, mostly to rewrite the file from what it had written.

## 0.2.0 — 2026-11-24

Prompted by the first real prune, which freed 43% and lost four kinds of content nobody had
decided to lose. Published under the name `compact-by-pruning`; until then the plugin was
`context-pruner` and its settings began with `CONTEXT_PRUNER_`.

- **Every result goes out right after its call**, and the calls of one response go back as one
  message. Left in the order the engine hands them, a batch of parallel calls lost every result
  but the last to `[Tool result missing due to internal error]`.
- **Injected text is carried across**: the body of every loaded skill, reports from background
  tasks, and what the user typed mid-turn. The hook is never handed any of it, so it is read
  from the request. If the request cannot be read, a prune asked for by hand refuses.
- **No thinking is handed back, in the newest messages either**, and no assistant row keeps its
  handle. A kept thinking block fails the API's prefix check once older messages are rebuilt,
  and a kept reply is sent twice when the session is resumed.
- **A ToolSearch result is no longer called an image.** Its note names the tools and says to
  search again.
- **The toast says what happened**: what went, what has to be done again, what was carried.
- Removed: the setting that kept thinking in the tail, and the experiment that asked a hosted
  model what to delete, which ranked no better than recency.

## 0.1.0 — 2026-11-19

The first version, never published. It answered a compaction with the same conversation: old
thinking dropped, old large tool results cut to a 300-character head plus a note, their full
text saved to disk first. Off unless its switch was set in the session's environment.
