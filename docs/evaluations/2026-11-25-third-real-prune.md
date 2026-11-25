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

## How often the agent used what a cut would remove

`node bench/experiment-inputs.mjs`, on every local session that reaches the trigger and goes on
for at least 30 API calls. Each kind is cut on top of what the plugin does today. An item counts
as used when two distinctive lines that only its removed part held appear later in the
assistant's own output before anything put them back.

| Kind | At 300K: items, used | At 500K: items, used | Characters used, 300K / 500K |
|---|---|---|---|
| Tool result, cut today | 994, 7% | 1,406, 4% | 10% / 6% |
| Write body | 87, 22% | 289, 31% | 30% / 41% |
| Brief to a subagent | 136, 2% | 354, 2% | 4% / 2% |
| Long shell command | 75, 1% | 166, 4% | 1% / 4% |
| Notice from a background task | 84, 0% | 268, 0% | 0% / 0% |

43 sessions at 300K and 35 at 500K.

- Briefs and notices are used less than the results the plugin already cuts. Not one of 268 old
  notices had a line reused. The measure is blind to paraphrase, which is how prose is reused,
  so for notices it is weak evidence; what supports it is that the assistant restates what it
  takes from a report in its own text, and that text is never touched.
- Write bodies are used four to seven times as often as old results, mostly by a later Write:
  the agent rewrites a file from its memory of what it wrote before. Cutting them would give
  back about 40% of the saving as files read again, and an agent that does not read first would
  rewrite a file from its first 300 characters.

What others found, read through research summaries and not checked against the sources:

- Anthropic's own clearing of old tool uses can clear the inputs too (`clear_tool_inputs`), off
  by default, with no warning attached. Its documentation treats old file contents as safe to
  clear once processed.
- No study isolates cutting an agent's own actions. The Complexity Trap and CORVUS keep them
  whole; AgentDiet shortens call arguments together with results at no loss in pass rate, but
  its plain-deletion baseline lost seven points and ran 13% longer.
- CORVUS reports that an outdated copy of a file left in context misleads edits: the agent edits
  from the old text, the edit fails, and the run gets longer.
- The project closest to this one cuts long inputs to a head and a tail. Its own benchmark shows
  the middle of a written file is then forgotten, in every run.

## Fifty-three calls later

The session went on. Measured again the same way, state as of 14:57 UTC.

- **Nothing the prune cut was fetched again.** 45 results were shortened. In 74 tool calls
  afterwards no file behind one of them was read again, no shortened command was run again, no
  saved copy was opened, and no line that only a removed part held came back in a later result.
- **One tool had to be loaded again.** The prune unloaded two tools that a search had loaded;
  the agent searched for one of them again and then used it.
- One skill whose body was kept was called again. That says nothing about the prune: the skill
  is one an agent calls at the start of each new piece of work.
- **The context is back above where it started**: 876,493 tokens against 831,270 before the
  prune. It grew 274,483 tokens in 53 calls, 5,179 a call against 3,584 before. About 98,000 of
  that is the assistant's own text and tool calls, 80,000 is injected text, mostly the notices
  of ten new subagents, 45,000 is tool results, 42,000 is thinking and 7,000 is images.
- Over those calls the prune saved 1,673,602 input-token units, the cold cache included.

On an orchestrating session, then, a prune of 28% bought about fifty calls, and most of what
grew back is what v0.2 does not touch. Counted on the conversation as it stands, not run: a
v0.3 prune now would shorten 47 notices (355,000 characters) and 41 briefs (153,000), about
180,000 of the 270,000 tokens it would free, 31%.

The v0.3 estimate, rebuilt from the plugin's constants on the state before this prune, is
26.0% against the 27.6% freed. The estimate of the code that ran was 10.7%.

## Limits

- Not checked: whether the agent reopened a conclusion whose reasoning went with the thinking.
- The savings in the last section are counted, not run: no prune has cut a tool input or a
  notice. Whether the engine accepts a rebuilt call with a shortened input is not known.
