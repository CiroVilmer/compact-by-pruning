// Checks the bench itself on a synthetic session whose right answers are known.
// Run: node bench/selftest.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { simulate } from './lib/simulate.mjs'
import { loadSession } from './lib/transcript.mjs'

let n = 0
const uuid = () => `u${++n}`
const lines = []
const user = (text) => lines.push({ type: 'user', uuid: uuid(), message: { role: 'user', content: text } })
const asst = (id, content, ctx, out = 50) =>
  lines.push({ type: 'assistant', uuid: uuid(), message: { id, role: 'assistant', content, usage: { input_tokens: ctx, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: out } } })
const result = (id, text) =>
  lines.push({ type: 'user', uuid: uuid(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })
const call = (id, name, input) => ({ type: 'tool_use', id, name, input })
const fileBody = (tag) => Array.from({ length: 60 }, (_, k) => `export function ${tag}_handler_${k}(request, response) { return ${k} }`)
const numbered = (body) => body.map((l, k) => `${String(k + 1).padStart(6)}→${l}`).join('\n')
const testOutput = (run) => Array.from({ length: 60 }, (_, k) => `FAIL run ${run} suite parser case number ${k} expected token but got end of input`).join('\n')

const A = fileBody('alpha')
const B = fileBody('beta')

user('Fix the parser in a.ts and b.ts')
asst('m1', [call('t1', 'Read', { file_path: 'src/a.ts' })], 1000, 5000)
result('t1', numbered(A))
asst('m2', [call('t2', 'Read', { file_path: 'src/b.ts' })], 3000)
result('t2', numbered(B))
asst('m3', [call('t3', 'Bash', { command: 'npm test' })], 5000)
result('t3', testOutput(1))
asst('m4', [call('t4', 'Edit', { file_path: 'src/a.ts', old_string: A[3], new_string: 'export const patched = true' })], 7000)
result('t4', 'ok')
asst('m5', [call('t5', 'Bash', { command: 'npm test' })], 8000)
result('t5', testOutput(2))
asst('m5b', [call('t6', 'Read', { file_path: 'src/a.ts' })], 8500)
result('t6', numbered(A))
for (let k = 0; k < 5; k++) {
  user(`Follow-up question number ${k} about something unrelated to the files`)
  asst(`f${k}`, [{ type: 'text', text: `Short answer number ${k} that reads nothing and edits nothing.` }], 9000 + k * 100)
}
// A lone spike above the trigger must not count as reaching it.
asst('spike', [{ type: 'text', text: 'One call that reports a doubled context and nothing else.' }], 600_000)
asst('calm', [{ type: 'text', text: 'Back to the normal size on the very next call here.' }], 9_600)
// The cut lands here: this call reports a context at the trigger, and so do the next ones.
asst('m6', [{ type: 'text', text: 'Continuing with the remaining edits to both files now.' }], 300_000)
// After the cut: b.ts is edited from memory (its read is what a mask would have dropped) ...
asst('m7', [call('t7', 'Edit', { file_path: 'src/b.ts', old_string: `${B[10]}\n${B[11]}\n${B[12]}`, new_string: 'export const replaced = 1' })], 300_500)
result('t7', 'ok')
// ... while a.ts is read again before it is edited.
asst('m8', [call('t8', 'Read', { file_path: 'src/a.ts' })], 301_000)
result('t8', numbered(A))
asst('m9', [call('t9', 'Edit', { file_path: 'src/a.ts', old_string: `${A[20]}\n${A[21]}`, new_string: 'export const again = 2' })], 302_000)
result('t9', 'ok')

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pruner-selftest-')), 'session.jsonl')
// Every line twice: resumed sessions repeat lines and the loader must not double count them.
fs.writeFileSync(file, [...lines, ...lines].map((l) => JSON.stringify(l)).join('\n'))

const session = await loadSession(file)
assert.equal(session.steps.length, 17, 'one step per API call, duplicates ignored')
const sim = simulate(session, { protectTailTokens: 10, protectSteps: 2, thinkingKeepSteps: 3 })
assert.ok(sim, 'the session reaches the trigger')
assert.equal(sim.cut.ctx, 300_000)
assert.ok(sim.calibration.charsPerToken >= 2 && sim.calibration.charsPerToken <= 4.5)

const find = (run, id) => sim.detail[run].decisions.find((d) => d.e.id === id)
const hits = (run, id) => sim.detail[run].report.get(find(run, id))

assert.equal(find('rules', 't1').layer, 'rule:stale-read', 'a read superseded by a later full read is stale')
assert.equal(find('rules', 't1').action, 'drop_result')
assert.equal(find('rules', 't3').layer, 'rule:rerun', 'output of a command run again later is superseded')
assert.equal(find('rules', 't5').action, 'keep', 'the latest run of a command stays')
assert.equal(find('rules', 't2').action, 'keep', 'rules alone do not touch an unrevisited read')
assert.equal(find('rules', 't2').layer, 'judge')

assert.equal(find('mask', 't2').action, 'drop_result')
assert.ok(hits('mask', 't2').hits >= 2, 'editing b.ts from memory reuses lines only the dropped read had')
assert.ok(hits('mask', 't2').kinds.has('edit'))
assert.equal(hits('mask', 't1').hits, 0, 'a.ts was read again before it was edited')
assert.equal(hits('mask', 't1').refetched, true)
assert.equal(sim.results.mask.byLayer.judge.needed, 1)
assert.equal(sim.results.mask.byLayer['rule:stale-read'].needed, 0)

assert.equal(find('oracle', 't2').action, 'keep', 'a perfect judge keeps what is reused')
assert.equal(sim.results.oracle.byLayer.judge.needed, 0)

const thinking = sim.detail.rules.decisions.find((d) => d.e.kind === 'thinking' && d.e.tokens > 2000)
assert.equal(thinking.layer, 'rule:old-thinking', 'thinking from old turns is dropped')
assert.ok(sim.results.rules.saved > 2000)
assert.ok(sim.results.mask.saved > sim.results.oracle.saved && sim.results.oracle.saved > sim.results.rules.saved - 1)

fs.rmSync(path.dirname(file), { recursive: true })
console.log('selftest ok')
