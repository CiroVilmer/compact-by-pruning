#!/usr/bin/env bash
# End-to-end check of the seated compact-by-pruning on a scratch session. Needs the plugin seated
# (scripts/seat-on-this-machine.ps1) and the stop-slop skill installed. About thirty short calls on
# Sonnet. Run against a seat older than v0.2 it shows the faults that version fixed: results
# sent as missing, the skill gone.
#
# A base session loads a skill with the Skill tool and again as a slash command, loads a tool
# with ToolSearch, gets a notice from a background command while another tool runs, sends a
# subagent a brief and gets its report, writes a plan to a prose file, and reads six files of
# random records and one image, every batch as parallel calls, then solves a puzzle. It is forked from that same state and each fork is compacted
# differently:
#   small   pruned with a 4-message tail, the default settings;
#   pair    the same, every call handed back in its own message instead of in its batch;
#   cuts    the same as small with the size limit lowered, so that the brief to the subagent
#           and its notice, both short here, are old and large enough to be shortened, and with
#           file bodies asked for, so that the plan it wrote is shortened too; it is then asked
#           for a sentence of that plan, which it has to read from the file;
#   wide    pruned with a 12-message tail that holds calls, results and the image;
#   guard   the wide tail without permission to lose its image: the prune must refuse;
#   native  compacted by the built-in summary, for comparison.
# Two checks decide a pruned fork. e2e/chain.mjs, on the transcript: nothing from before the
# compaction is still sent and no result went out as missing. e2e/request.mjs, on the request
# as e2e/probe wrote it: every call has its result next to it, both skill bodies and the
# background notice are there, no reply is sent twice. Every turn here resumes the session in a new process, which is the case
# that sent kept replies twice. The small fork is then asked for the skill's first rule (it must
# still know it), for a record that was cut (it has to read the file again), and is pruned a
# second time.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd -W 2>/dev/null || pwd)"
work="$(cygpath -m "$(mktemp -d)" 2>/dev/null || mktemp -d)"
cd "$work"
# Random values: a record that was cut cannot be worked out from the ones still visible.
node -e "const c=require('crypto'); for (let f = 1; f <= 6; f++) require('fs').writeFileSync('file-' + f + '.txt', Array.from({ length: 140 }, (_, k) => 'file ' + f + ' record ' + (k + 1) + ': ' + c.randomBytes(12).toString('hex')).join('\n') + '\n'); require('fs').writeFileSync('pixel.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))"
ctx() { node -e "const u=JSON.parse(require('fs').readFileSync('$1.json','utf8')).usage??{}; console.log((u.input_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0))"; }
sid() { node -e "console.log(JSON.parse(require('fs').readFileSync('$1.json','utf8')).session_id)"; }
said() { node -e "console.log(String(JSON.parse(require('fs').readFileSync('$1.json','utf8')).result).replace(/\s+/g,' ').trim().slice(0,160))"; }
ask() { # ask <label> <session args...> -- <prompt>
  local label="$1"; shift
  local args=(); while [ "$1" != "--" ]; do args+=("$1"); shift; done; shift
  # The probe writes the conversation as it stands before this prompt: after a prune, the pruned one.
  PROBE_OUT="$work/$label.request.json" MSYS_NO_PATHCONV=1 claude -p "$*" "${args[@]}" --plugin-dir "$here/probe" --model sonnet --effort high \
    --allowedTools Read Write Skill ToolSearch Bash Agent --output-format json --debug-file "$work/$label.log" < /dev/null > "$label.json"
  node -e "const j=JSON.parse(require('fs').readFileSync('$label.json','utf8')); console.log('$label'.padEnd(15), JSON.stringify({error:j.is_error, calls:j.num_turns, result:String(j.result??'').replace(/\s+/g,' ').slice(0,60)}))"
}
ask turn1 -- "In ONE response, call these tools in parallel: Skill with skill 'stop-slop', ToolSearch with query 'select:NotebookEdit', and Read on file-1.txt, file-2.txt and file-3.txt. Then reply with record 7 of each file, nothing else."
base="$(sid turn1)"
ask slash --resume "$base" -- "/stop-slop Rewrite in six words: 'It is important to note that we are very excited about this.'"
ask notice --resume "$base" -- "Do exactly this, in order. 1) With the Bash tool and run_in_background true, run: sleep 3; echo e2e-background-done. 2) Then, in a separate response, run with the Bash tool in the foreground: sleep 12; echo waited. 3) Reply with only OK."
ask brief --resume "$base" -- "Do exactly this. 1) Call the Agent tool once, with run_in_background true, description 'Echo test', and a prompt of at least twenty full sentences (well over 1,500 characters: spell out the task, the format, what not to do and why) telling the subagent to use no tools and to reply with the word PONG followed by three sentences about why the sky is blue. 2) Reply with only LAUNCHED. If a notice about that agent arrives afterwards, reply with only RECEIVED."
ask plan --resume "$base" -- "Use the Write tool once to create the file plan.md in the current directory. Its content: a plan for moving a database to a new server, as twenty numbered full sentences, one per line, each naming a different concrete step (well over 1,500 characters in all). Then reply with only WRITTEN."
ask turn2 --resume "$base" -- "In ONE response, call Read in parallel on file-4.txt, file-5.txt, file-6.txt and pixel.png. Then reply with record 7 of each text file, nothing else."
ask turn3 --resume "$base" -- "No tools. Six people A to F sit in a row. A is left of B. C is not at either end. D is immediately right of E. F is not next to A. How many arrangements are valid? Check carefully and answer in two lines."

export COMPACT_BY_PRUNING=on COMPACT_BY_PRUNING_PROTECT_CHARS=0 COMPACT_BY_PRUNING_MIN_REDUCTION=0
fork() { # fork <label> <VAR=value...>: compact a fork of the base with those settings, then one more turn on it
  local label="$1"; shift
  ( for setting in "$@"; do export "$setting"; done; ask "$label-prune" --resume "$base" --fork-session -- "/compact" )
  ask "$label-ok" --resume "$(sid "$label-prune")" -- "Reply with only the word OK."
}
fork small COMPACT_BY_PRUNING_KEEP_MESSAGES=4
fork pair COMPACT_BY_PRUNING_KEEP_MESSAGES=4 COMPACT_BY_PRUNING_CALLS=pair
fork cuts COMPACT_BY_PRUNING_KEEP_MESSAGES=4 COMPACT_BY_PRUNING_MIN_CHARS=300 COMPACT_BY_PRUNING_WRITE_BODIES=prose COMPACT_BY_PRUNING_KEEP_BODY_MESSAGES=4
fork wide COMPACT_BY_PRUNING_KEEP_MESSAGES=12 COMPACT_BY_PRUNING_ALLOW_IMAGE_LOSS=on
COMPACT_BY_PRUNING_KEEP_MESSAGES=12 ask guard-prune --resume "$base" --fork-session -- "/compact"
small="$(sid small-prune)"
ask small-skill --resume "$small" -- "No tools. The stop-slop skill you loaded earlier lists core rules. Quote the bold sentence of rule 1, nothing else. If you no longer have the skill's text, reply only LOST."
ask small-recall --resume "$small" -- "What is record 40 of file-2.txt? Reply with the record only."
ask cuts-recall --resume "$(sid cuts-prune)" -- "What is step 17 of the plan you wrote in plan.md? Reply with that sentence only."
COMPACT_BY_PRUNING_KEEP_MESSAGES=4 ask small-prune2 --resume "$small" -- "/compact"
ask small-ok2 --resume "$small" -- "Reply with only the word OK."
unset COMPACT_BY_PRUNING
ask native --resume "$base" --fork-session -- "/compact"
ask native-ok --resume "$(sid native)" -- "Reply with only the word OK."

echo "--- how the engine treated the hook ---"
grep -h -E "compact-by-pruning.*(loaded \(|bypassed|answered session.compact|skipped|failed)" ./*.log | sed 's/^[^ ]* \[DEBUG\] //' | sed 's/ in [0-9.]*ms//' | sort | uniq -c | cut -c1-190
echo "--- what the pruner reported ---"
for l in small-prune pair-prune cuts-prune wide-prune guard-prune small-prune2; do printf '%-13s ' "$l"; grep -h -o 'compact-by-pruning: {.*}' "$l.log" | sort -u | sed 's/compact-by-pruning: //' | cut -c1-520; echo; done
echo "--- what the person is shown: the report of the cuts fork, as the debug log has it ---"
grep -h -A8 'compact-by-pruning · ' cuts-prune.log | cut -c1-220
echo "--- the request before any compaction, as it stood ahead of the puzzle turn ---"
node "$here/request.mjs" "$work/turn3.request.json"
echo "--- is anything from before the compaction still sent, or a result sent as missing? (chain.mjs) ---"
for l in small pair cuts wide; do printf '%-6s ' "$l"; node "$here/chain.mjs" "$(sid "$l-prune")" 1; done
printf 'small, second prune: '; node "$here/chain.mjs" "$small" 2
printf 'guard (must not have compacted): '; node "$here/chain.mjs" "$(sid guard-prune)" 1
echo "--- what the model is sent after each prune (request.mjs) ---"
for l in small pair cuts wide; do printf '%-6s ' "$l"; node "$here/request.mjs" "$work/$l-ok.request.json"; done
printf 'small, second prune: '; node "$here/request.mjs" "$work/small-ok2.request.json"
echo "--- context of the one-word turn after each compaction ---"
echo "These differ by several thousand tokens from run to run with the tools each process has loaded: compare the characters request.mjs prints."
echo "last turn before compacting: $(ctx turn3) | small: $(ctx small-ok) | pair: $(ctx pair-ok) | wide: $(ctx wide-ok) | built-in summary: $(ctx native-ok) | small, pruned twice: $(ctx small-ok2)"
echo "--- the skill after the prune ---"
echo "skill says:  $(grep -m1 -o '\*\*[^*]*\*\*' "$HOME/.claude/skills/stop-slop/SKILL.md" 2>/dev/null)"
echo "agent said:  $(said small-skill)"
echo "--- recall of a record that was cut ---"
echo "file says:   $(sed -n '40p' file-2.txt)"
echo "agent said:  $(said small-recall)"
echo "API calls in that turn (2 or more means it read the file again): $(node -e "console.log(JSON.parse(require('fs').readFileSync('small-recall.json','utf8')).num_turns)")"
echo "--- recall of a file body that was cut (the cuts fork) ---"
echo "file says:   $(sed -n '17p' plan.md)"
echo "agent said:  $(said cuts-recall)"
echo "API calls in that turn (2 or more means it read the file again): $(node -e "console.log(JSON.parse(require('fs').readFileSync('cuts-recall.json','utf8')).num_turns)")"
echo "--- saved outputs ---"
transcript="$(ls "$HOME"/.claude/projects/*/"$small".jsonl | head -1)"
echo "files in the drawer of the small fork: $(ls "${transcript%.jsonl}/pruned" 2>/dev/null | wc -l)"
echo "scratch folder: $work"
