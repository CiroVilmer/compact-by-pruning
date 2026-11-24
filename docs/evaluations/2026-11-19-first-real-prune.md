# Evaluation: the first real prune

One long working session on a front-end project (Fable 5.2, effort high), pruned once by hand on
2026-11-19 at 18:51 UTC by the first version of the plugin. Measured from its transcript with
`node bench/evaluate-prune.mjs <session-id> 1`, state as of the session's API call of 19:58 UTC.
The measurement is local: nothing leaves the machine. The plugin was called `context-pruner` at
the time, and its notes and its toast are quoted here as they read then.

## Verdict

The prune did its job: 237,201 tokens freed (43%), the conversation chain is clean, and in the 51
API calls that followed the agent went back for one of the 76 results that were cut. It paid for
its own cache rewrite after 21 calls.

It also removed things nobody decided to remove. The notes written right after the session knew
about one of the four:

1. All five loaded skills (52,252 characters), never reloaded afterwards.
2. Three of the four research subagent reports (23,411 characters).
3. Eight tool results, replaced in the request by `[Tool result missing due to internal error]`.
4. Three ToolSearch results, labelled as images, which unloaded four tools.

About 5 of the 43 points are that unintended loss. The toast said "all text kept".

## Numbers

| | Before | After |
|---|---|---|
| Context reported by the API | 549,755 | 312,554 |
| Messages in the request | 268 | 520 |
| Prompt rows (3 typed, 1 notification) | 4 | the same 4, plus `/compact` and the next prompt |
| Assistant text, characters | 17,052 | 17,052 |
| Tool calls / input characters | 243 / 281,807 | 243 / 281,807 |
| Tool result text, characters | 399,706 | 159,680 on the chain, 156,530 sent |
| Images in tool results | 22 | 0 |
| Thinking blocks | 94 | 6 on the chain, 2 sent |
| Skill bodies | 5 (52,252 chars) | 0 |
| Queued notifications | 4 (24,099 chars) | 1 (688 chars) |
| Hook context rows | 33 (13,798 chars) | 2 (6,960 chars) |
| Instruction files | 1 (29,154 chars) | 2 (52,629 chars), re-read by the engine |
| Tools with a loaded schema | 24 | 20 |

What happened to each of the 243 tool results:

| Fate | Results | Characters before | After |
|---|---|---|---|
| Left whole | 167 | 122,793 | 122,793 |
| Shortened, full text saved in `pruned/` | 43 | 273,418 | 31,237 |
| Image replaced by a note | 22 | 22 images | 3,964 |
| Sent as "tool result missing" | 8 | 3,494 | 344 |
| Empty, labelled as an image | 3 | 1 | 441 |

Shortened by tool: Read 24, Bash 14, Grep 3, Glob 1, WebSearch 1. The plugin shortened 44; the
44th is a WebSearch result that then went out as a placeholder.

An earlier count of the same session (396,211 characters, 3 skills) came from walking the
`parentUuid` chain, which misses the results of some parallel calls. Before the prune every row
counts; the script reads them all.

## The open questions

### 1. Skills

Five skills were loaded before the prune: two for research and note-taking (5,069 and 5,157
characters), one for writing (2,470) and two for design (27,964 and 11,592).
After it the request holds no skill body. The agent did not reload any of them, with or without
being told: there is no Skill call after the prune. The five Skill rows first read as
reloads are the original calls rebuilt by the plugin, same ids, model `<synthetic>`, stamped with
the time of the compaction.

So the agent worked on without them: 51 API calls, 88 tool calls and 26 edits of design work,
with the writing skill and both design skills gone. Its context still said `Launching skill:`
and the skill's name, with nothing after it. Whether the work got worse cannot be read from a
transcript; whoever reviewed that work is the judge.

Why they vanish is not established. A skill body is a user row marked `isMeta`, tied to its Skill
call by `sourceToolUseID`. Either the engine does not hand those rows to the hook, or it drops them
when the result row next to them is rebuilt. The plugin does not log the shape of what it is
handed, so one instrumented run is needed before choosing a fix.

### 2. Regret

After the prune: 88 tool calls (Edit 26, Read 32, Bash 13, PowerShell 11, Grep 2, Write 2,
ToolSearch 1, TaskStop 1), not the 121 Reads first counted.

- 24 of the 32 Reads are new screenshots. Of the 8 text Reads, one targets a file whose earlier
  result was shortened (one source file, 13,931 characters).
- No command was run again, and nothing was read from the `pruned/` folder.
- 3,013 characters of removed content came back in later results, from 2 of the 76 cut results.
- 26 edits, none failed. One tool error after the prune, a refused Bash command, unrelated.

The edits worked without reading the files again because the bodies of the earlier Write calls
are tool inputs, which the plugin never touches.

### 3. Why 43% and not 21-27%

Weights fitted on this session: the growth of the context from one call to the next against what
was added in between, 165 steps, R² 0.988.

| Content | Weight |
|---|---|
| Thinking, per billed thinking token | 1.03 |
| Visible output, per token | 1.00 |
| Tool result text | 2.23 characters per token |
| Injected text (reminders, skills, notifications) | 2.82 characters per token |
| Images | 1,329 tokens per megapixel |

The split of the 237,201 tokens:

| Part | Tokens | Share of the context |
|---|---|---|
| Tool result text | 108,805 | 19.8% |
| Thinking | 72,072 | 13.1% |
| Images, upper bound | 40,185 | 7.3% |
| Skill bodies | 18,557 | 3.4% |
| Subagent reports, hook context, reminders, minus the re-read instructions | 4,344 | 0.8% |
| Unloaded tool schemas | 3,410 | 0.6% |
| Sum | 247,373 | |
| Over-explained | 10,172 | |

The parts add up to 4% more than was freed. The likely place is the images: six of them are over
2 megapixels and the API scales large images down, which the fit over smaller ones does not see.

Against the bench at 500K (26.8%: results 18.3%, thinking 7.8%):

- Results match: 19.8% measured.
- Thinking is 13.1%, not 7.8%. The bench's weight of 0.44 is wrong for this session: thinking
  comes back at full weight. The usage rows also carry the exact count
  (`output_tokens_details.thinking_tokens`, 69,657 before the prune), so the bench no longer has
  to estimate it from billed output minus visible characters.
- Images, 5 to 7 points, are not in the bench.
- Unintended loss, 4.8 points, is not in the bench and should not exist.

The hook's own estimate was 20%, since it only sizes the results it shortens.

### 4. Regrowth

From 312,554 to 444,451 in 51 calls: 131,897 tokens, 2,586 per call against 4,120 before.

| Added after the prune | Tokens | Share |
|---|---|---|
| Tool result text (96,023 chars) | 42,964 | 33% |
| Thinking | 38,153 | 29% |
| Assistant text and tool calls | 34,406 | 26% |
| 24 new screenshots | 14,352 | 11% |
| Injected text | 3,815 | 3% |

Content read again is about 1,350 tokens, 1% of the regrowth. The rest is new work.

### 5. What the user saw

- The command printed `Compacted (ctrl+o to see full summary)`, the engine's own line. There is no
  summary to see.
- The toast, rebuilt from the plugin's wording: `context-pruner: 44 tool results shortened
  (~111,105 tokens), thinking dropped from N older steps, 25 images removed, all text kept`. N is
  not recoverable: the debug log of that session was not kept.
- The engine recorded 550,782 tokens before and estimated 144,298 after. The next API call
  reported 312,554. Which of those the interface showed is unknown; ask the user.

## Cost

The cache was warm (439 seconds since the last call, one-hour entries). The first call after the
prune wrote 274,471 tokens to the cache and read 38,081. In units of one uncached input token,
with the public multipliers (one-hour write 2x, read 0.1x):

- Extra paid for the rewrite: 497,775.
- Saved on every later call: 23,720.
- Break-even: 21 calls. The session made 51, a net saving of 711,951.

On a cold cache the rewrite costs nothing extra and the saving starts at the first call.

## What is left in the context

Of the 312,554 tokens after the prune:

| Part | Tokens | Share |
|---|---|---|
| Assistant text and tool calls | 142,423 | 46% |
| Tool results | 70,037 | 22% |
| Injected text | 50,474 | 16% |
| System prompt and tool schemas | 38,081 | 12% |
| Rest (message overhead, thinking still sent) | 11,539 | 4% |

Tool calls are now the largest part. By input characters: Write 164,400 (26 calls), Edit 63,662
(59), Bash 31,398 (58), everything else 22,347. Of the Write bodies, 3 calls and 24,014
characters were replaced by a later Write of the same file; 12 calls and 112,049 characters were
followed by a Write or an Edit of it.

## Found beyond the questions

### Parallel calls lose their results

Eight tool results reached the model as `[Tool result missing due to internal error]`: Bash 3,
Skill 2, Grep 1, PowerShell 1, WebSearch 1 (2,902 characters, not reproducible). They are the
results of parallel calls whose rows the engine handed over as call, call, call, result, result,
result. The plugin rebuilds every row in that order; each rebuilt row becomes its own message, so
a call is no longer followed by its result, and the engine fills the gap with a placeholder and
drops the real result. In the first batch of five calls, four results were lost and the last
survived.

The rebuilt rows on the chain still hold the real text, so `e2e/chain.mjs` reports nothing. The
placeholders exist only in the request, which the transcript records by hash.

### Results with no text are called images

`holdsImage` treats a result with no text as an image. Three ToolSearch results matched: their
content is the reference that loads a tool. They became `this ToolSearch result held an image`,
and EnterWorktree, ExitWorktree, WebFetch and WebSearch lost their loaded schemas. The count of
"25 images removed" is 22 images and these three.

### Injected context is lost

Besides the skills: three of the four research reports had arrived as queued notifications in
the middle of a turn, and none of the three is in the request after the prune. The fourth arrived
between turns as a user row and survived. `keepTools: ['Agent', 'Task']` protects the result of
the call, which for a background agent is only "launched". Also gone: 31 hook context rows, 24
turn reminders and 5 notices of files edited outside the session.

### Thinking kept in the tail is mostly not sent

The plugin kept 6 thinking blocks. The engine's own record of the next request says 2 were sent
and 2 were dropped for `prefix_mismatch`.

## Corrections to the first notes

- The session never called the Skill tool again. Five skills were lost, not three.
- 32 Read calls after the prune, not 121.
- 25 "images" are 22 images and 3 ToolSearch results.
- The bench's thinking weight is not confirmed: it is 1.0 here, not 0.44.

## Limits

- One session, one model. The weights are a fit, not a constant.
- The image share is an upper bound.
- Quality of the work after the prune is not measured.
- Still untested: an automatic compaction, a subagent's compaction, a second prune of a real
  session.

## Changes, agreed in this order on 2026-11-19

Items 1 to 5 are built; the design document's section "Implementation v0.2" says how, and what
the research found. The cause left open under question 1 is settled there too: the rows a hook
is handed never hold injected text, and the request does.

1. Keep each rebuilt call next to its result, so parallel batches survive. Add a placeholder
   check to the end-to-end test.
2. Stop calling empty results images; give a ToolSearch result a note that says to search again.
3. Carry injected context across the prune: skill bodies and subagent reports first. Needs one
   instrumented run to see what the hook is handed.
4. Make the toast true: say what was lost, and stop claiming all text was kept.
5. Recalibrate the bench: exact thinking tokens at full weight, images per megapixel, injected
   text.
6. Later: a trigger, pruning on a cold cache, stale Write bodies (24,014 characters here, small).
