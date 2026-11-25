# Evaluation: the third real prune, and what a prune leaves behind

One long working session on a front-end project (Fable 5.2), pruned once by hand on 2026-11-25
at 13:41 UTC. Unlike the first two it was an orchestrating session: 38 subagents, no images.
Measured with `node bench/evaluate-prune.mjs <session-id> 1`, state as of 13:44 UTC, 8 calls
after the prune. The measurement is local.

## Verdict

The prune was clean and freed 229,260 tokens, 27.6%, against 43% and 46% in the first two
sessions. It did what it is built to do. This session's weight was somewhere else: in tool call
inputs and in reports from subagents, neither of which the plugin touches.

| | Before | After |
|---|---|---|
| Context reported by the API | 831,270 | 602,010 |
| Tool result text, characters | 393,291 | 198,644 |
| Thinking blocks | 137 | 0 |
| Tool calls / input characters | 320 / 531,861 | the same |
| Skill bodies | 9 (97,397 characters) | 9 |

No result sent as missing, nothing from before the compaction still on the chain, all nine
skills kept. The cache was cold (14 hours idle), so the prune made the next call cheaper by
458,524 input-token units.

Where the freed tokens came from (217 steps, R² 0.992): thinking 132,157 (billed 127,474, at
1.04 each) and tool result text 86,229 (2.26 characters per token).

## Two faults

- **Four subagent reports were lost** (43,742 characters). This session had started before the
  fix for notices inside tool results was seated, and a running session keeps the plugin code
  it loaded at its start. A session has to be started again after a seating.
- **The floor nearly refused this prune.** The hook estimated 10.7% against its floor of 10%,
  because it sizes only the results it shortens; the prune freed 27.6%. With a little less tool
  output it would have said "not worth it" on a session where thinking alone was 16% of the
  context. The request holds what it takes to size thinking: across the three real sessions a
  thinking block's signature is 4.35 to 4.53 characters per billed thinking token.

## What is left

Of the 602,010 tokens after the prune:

| Part | Characters | Tokens, about | Share |
|---|---|---|---|
| Tool call inputs | 531,861 | 235,000 | 39% |
| Notices from background tasks and subagents that arrive as user rows | 245,000 | 96,000 | 16% |
| Tool results | 198,644 | 88,000 | 15% |
| What the engine injects (instructions, listings), partly twice after a compaction | 143,000 | 56,000 | 9% |
| System prompt and tool schemas | | 47,000 | 8% |
| Skill bodies | 97,401 | 38,000 | 6% |
| Assistant text | 86,358 | 38,000 | 6% |
| Typed prompts | 10,000 | 4,000 | 1% |

Tool inputs by tool: Write 210,583 characters in 30 calls, Bash 118,917 in 89, Agent 116,237 in
38 (the briefs), Edit 44,140 in 47, SendMessage 25,278 in 6.

The tool results that stayed whole are mostly small: 212 of them are under 1,500 characters and
add up to 76,000. Lowering that threshold would buy nothing, since a shortened result keeps 300
characters and a note.

## What could be cut, and what it would cost

Old and long only: outside the newest 30 messages, over 1,500 characters, counted beyond a
300-character head.

| Candidate | Characters | Tokens, about | Recoverable from |
|---|---|---|---|
| Notices that are user rows (37) | 220,000 | 86,000 | a saved copy |
| Write bodies (21) | 184,000 | 81,000 | the file, for 15 of them; a saved copy for the rest |
| Agent briefs (30) | 90,000 | 40,000 | a saved copy |
| Long shell commands (22) | 52,000 | 23,000 | a saved copy |
| Messages to subagents (6) | 22,000 | 10,000 | a saved copy |

Together about 240,000 tokens: the same prune would have left about 362,000, a cut of 56%
instead of 27.6%.

The cost of cutting Write bodies can be read off the first two sessions, which kept working for
a long time after their prune. The agent edited files whose body would have been cut, and some
of those edits were made without reading the file first:

| Session | Bodies that would be cut | Edits afterwards on such a file | Files it would have had to read again | Net saving |
|---|---|---|---|---|
| First | 19, 136,000 chars | 14 of 41 | 4, 37,000 chars back | 73% of the cut |
| Second | 26, 240,000 chars | 15 of 34 | 3, 44,000 chars back | 82% of the cut |

So about a quarter of the saving comes back as files read again, each at the cost of one Read.

## Limits

- Eight calls after the prune: nothing can be said yet about what the agent needed again.
- The savings in the last section are counted, not run: no prune has cut a tool input or a
  notice. Whether the engine accepts a rebuilt call with a shortened input is not known.
