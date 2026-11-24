#!/usr/bin/env bash
# Runs the thinking-drop spike end to end on a scratch session and prints the evidence.
#
#   bash spike/run.sh             the plugin is already seated by the organization
#   bash spike/run.sh --local     load it from this checkout with --plugin-dir (user tier)
#
# Five reasoning turns build up thinking in one base session. The base is then forked twice from
# the same state: one fork is compacted with every message handed back whole (control), the other
# with assistant messages rebuilt (drop-all). Each fork gets a one-word turn. Both forks pay the
# same compaction overhead, so the difference between their context sizes is the rebuild's effect.
#
# Earlier protocols compacted the same session repeatedly; that does not work, because a
# hook-answered compaction changes the context for other reasons and doubles the message list
# the next compaction is handed.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -W 2>/dev/null || pwd)"
plugin=()
[ "${1:-}" = "--local" ] && plugin=(--plugin-dir "$here/thinking-drop")
work="$(cygpath -m "$(mktemp -d)" 2>/dev/null || mktemp -d)"
cd "$work"
field() { node -e "const j=JSON.parse(require('fs').readFileSync('$1.json','utf8')); const u=j.usage??{}; console.log(({id:j.session_id, ctx:(u.input_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0)})['$2'])"; }
ask() { # ask <label> <mode> <session args...> -- <prompt>
  local label="$1" mode="$2"; shift 2
  local args=(); while [ "$1" != "--" ]; do args+=("$1"); shift; done; shift
  THINKING_DROP_MODE="$mode" MSYS_NO_PATHCONV=1 claude -p "$*" "${args[@]}" "${plugin[@]}" \
    --model sonnet --effort xhigh --output-format json --debug-file "$work/$label.log" > "$label.json"
  node -e "const j=JSON.parse(require('fs').readFileSync('$label.json','utf8')); const u=j.usage??{}; console.log('$label'.padEnd(18), JSON.stringify({error:j.is_error, ctx:(u.input_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0), out:u.output_tokens, result:String(j.result??'').replace(/\s+/g,' ').slice(0,50)}))"
}
rules="No tools. Check each case carefully before answering, and answer in at most three lines."
ask turn1 control -- "$rules Six people A to F sit in a row. A is left of B. C is not at either end. D is immediately right of E. F is not next to A. B is not next to D. How many arrangements are valid? Give one example."
base="$(field turn1 id)"
ask turn2 control --resume "$base" -- "$rules Same six people at a round table, same constraints read clockwise. How many arrangements up to rotation?"
ask turn3 control --resume "$base" -- "$rules How many 5-digit numbers use each of the digits 1 to 5 once, have no two consecutive digits adjacent (like 2 next to 3), and are divisible by 3? List them."
ask turn4 control --resume "$base" -- "$rules A 4x4 grid is filled with the numbers 1 to 4 so every row and column has each number once, the main diagonal is 1,2,3,4 in order, and the top-right cell is 2. How many fillings exist?"
ask turn5 control --resume "$base" -- "$rules Five tasks T1 to T5 run on two machines. T1 before T3. T2 and T4 never on the same machine. T5 after both T2 and T3. Each task takes 1 hour and a machine runs one task at a time. What is the minimum total time, and how many distinct optimal schedules are there?"
for mode in control drop-all; do
  rm -f thinking-drop-report.json
  ask "compact-$mode" "$mode" --resume "$base" --fork-session -- "/compact"
  [ -f thinking-drop-report.json ] && cp thinking-drop-report.json "report-$mode.json"
  ask "after-$mode" "$mode" --resume "$(field "compact-$mode" id)" -- "Reply with only the word OK."
done
echo "--- what the hook saw ---"
for r in control drop-all; do printf '%s: ' "$r"; tr -d '\n ' < "report-$r.json" 2>/dev/null || printf 'no report: the hook did not run'; echo; done
echo "--- how the engine treated the hook ---"
grep -h -E "thinking-drop-spike.*(loaded \(|bypassed|answered session.compact|skipped)" ./*.log | sed 's/^[^ ]* \[DEBUG\] //' | sed 's/ in [0-9.]*ms//' | sort | uniq -c | cut -c1-190
echo "--- result ---"
c="$(field after-control ctx)"; d="$(field after-drop-all ctx)"
echo "context after control fork: $c | after drop-all fork: $d | difference: $((c - d)) tokens"
echo "--- base session ---"
node "$here/inspect-session.mjs" "$base" | grep -E "^#|estimated" | cut -c1-150
echo "--- drop-all fork after its compaction ---"
node "$here/inspect-session.mjs" "$(field compact-drop-all id)" | grep -E "^#|boundary" | cut -c1-120 | tail -16
echo "scratch folder: $work"
