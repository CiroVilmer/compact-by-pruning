# Evaluation: the second real prune

One long working session on a front-end project (Fable 5.2), pruned once by hand on 2026-11-24
at 17:30 UTC with v0.2 of the plugin, seated under its new name. It was started with the
permission to lose images, since its newest 30 messages held five. Measured from its transcript
with `node bench/evaluate-prune.mjs <session-id> 1`, state as of the session's API call of 17:37
UTC, 20 calls after the prune. The measurement is local.

## Verdict

Every fault of the first real prune is gone, and one is not fully fixed: three of the four
subagent reports were lost again. The cause was found, reproduced on a scratch session and
fixed the same day; that fix has not yet run on a real session.

| What the first prune got wrong | This prune |
|---|---|
| 8 results sent as "tool result missing" | 0 |
| Loaded skills lost (5 of 5) | all 5 kept, 52,252 characters |
| ToolSearch result labelled as an image | named the tools and said to search again |
| Thinking kept in the tail, dropped by the engine | none handed back, nothing for the engine to drop |
| Parallel calls flattened to one per message | 80 responses with several calls before, 80 after; the largest has 9 either way |
| Subagent reports lost (3 of 4) | **3 of 4 lost again** (21,021 of 27,648 characters) |

## Numbers

| | Before | After |
|---|---|---|
| Context reported by the API | 711,920 | 383,157 |
| Assistant text, characters | 15,472 | 15,472 |
| Tool calls / input characters | 284 / 403,411 | 284 / 403,411 |
| Tool result text, characters | 477,283 | 159,769 |
| Images in tool results | 44 | 0 |
| Thinking blocks | 116 | 0 |
| Skill bodies | 5 | 5 |

328,763 tokens freed, 46.2%. Of the 284 results, 195 were left whole, 45 shortened and saved
(358,015 characters down to 32,035) and 44 had their image replaced by a note.

On the request the engine sent next, as the transcript stores it: no reply twice, no thinking
block, no result sent as missing. Nothing from before the compaction is still on the chain.

Where the freed tokens came from, with weights fitted on this session (152 steps, R² 0.993):

| Part | Tokens | Share of the context |
|---|---|---|
| Tool result text (2.33 characters per token) | 136,220 | 19.1% |
| Thinking (0.93 per billed thinking token, 108,974 billed) | 101,550 | 14.3% |
| Images (1,289 tokens per megapixel) | 71,727 | 10.1% |
| Injected text not carried: hook output, reminders, notices of edited files, and the three lost reports | 14,522 | 2.0% |
| Unloaded tool schemas | 2,831 | 0.4% |
| Unexplained | 4,589 | 0.6% |

The weights agree with the first session's (1.03, 2.23 and 1,329). The hook's own estimate was
20.8%, since it sizes only the results it shortens.

## The reports that were lost

Four subagents reported back while the agent was working. One report survived; three did not.

The request does not carry such a notice as a block of its own when it arrives while a tool is
running: it appends it to that tool's result, after the tool's output. The rows a hook is handed
hold the output alone. The pruner looked for injected text only in blocks that follow a result,
which is where a skill's body sits and where the one surviving report happened to be. What sat
inside a result it never saw, and the result it rebuilt from the row had the output and nothing
else.

A message typed while the agent works is delivered the same way, so the same fault would have
dropped the user's own words.

Reproduced on a scratch session: two background commands report while a third runs, and the
request shows one tool result of 1,937 characters where the row has 78. Fixed in
`plugin/src/prune.ts`: the reader compares each result in the request with its row and takes
what the engine appended; the pruner puts it back at the end of the rebuilt result. On that
scratch session the rebuilt result is identical, character for character, to the one the request
held. A later prune sizes and shortens the tool's output only, so a report riding on a result
is neither cut nor added twice. `e2e/run.sh` now has a turn with a background notice and
`e2e/request.mjs` counts them.

## Cost

The session had been idle for 75 minutes, longer than the one-hour life of its prompt cache. The
next call would have written the whole context to the cache either way: 711,920 tokens unpruned,
383,155 pruned. In units of one uncached input token (one-hour write 2x, read 0.1x):

- The prune made that first call 657,530 cheaper instead of costing a rewrite.
- Every later call is 32,876 cheaper. After 20 calls the session is 1,315,056 ahead.

This is the case the design called "prune when the cache is already cold". The first real prune,
on a warm cache, needed 21 calls to pay for itself.

## After the prune

20 API calls and 45 tool calls: PowerShell 18, Edit 15, Read 6, Write 4, Grep 2. No tool error.

- One Read targeted a file whose earlier result had been shortened. No command was run again
  and nothing was read from the `pruned/` folder.
- 7,569 characters of removed content came back in later results, from 8 of the 89 cut results.
  That is more than in the first session (3,013 from 2), in fewer calls.
- No skill was loaded again, and none needed to be.
- The context grew by 51,891 tokens, 2,595 per call against 4,784 before the prune.

## What is left

Of the 383,157 tokens after the prune, the assistant's text and tool calls are 192,270, half of
it. Write bodies alone are 282,186 characters in 38 calls. 4 of those calls (43,711 characters)
were replaced by a later Write of the same file, and 13 (150,599) were followed by a Write or an
Edit of it. In the first session the same part was 46%. It is the largest thing the plugin does
not touch.

## Limits

- 20 calls after the prune is a short look. Whether the work suffered is not measured.
- What the person saw is not in the transcript: the debug line of the hook is not stored there.
- The fix for the reports is verified by unit tests, on a scratch session and, since
  2026-11-25, end to end with the plugin seated. It has not yet run on a real session.
