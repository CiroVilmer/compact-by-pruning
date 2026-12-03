#!/usr/bin/env node
// Runs the plugin's own pruning code over real sessions, cut where they first reach the trigger.
// It checks the invariants on real data and sizes what the plugin would free.
//
//   node bench/plugin-check.mjs [--trigger 300000] [--since 2026-10-01] [--bodies prose|prose-small]
// Local only: reads transcripts, sends nothing, prints aggregates.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS, applyPrune, planPrune } from '../plugin/src/prune.ts'
import { calibrate, findCut } from './lib/policy.mjs'
import { loadSession } from './lib/transcript.mjs'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1] }
const trigger = Number(arg('trigger', 300000))
const since = new Date(arg('since', '2026-10-01')).getTime()
// File bodies are cut only when asked, as in the plugin.
const OPTIONS = { ...DEFAULTS, writeBodies: arg('bodies', DEFAULTS.writeBodies) }
const root = path.join(os.homedir(), '.claude', 'projects')

/** The message rows a compaction hook would be handed for the events before the cut. */
function toMessages(session, cut) {
  const messages = []
  const thinkingTokens = []
  // Calls of one API call went out together: what the hook reads from the request.
  const batchOf = new Map()
  session.events.slice(0, cut.at).forEach((e) => {
    if (e.kind === 'user') messages.push({ role: 'user', text: e.text, toolUses: [], handle: `h${e.i}` })
    else if (e.kind === 'asst') messages.push({ role: 'assistant', text: e.text, toolUses: [], handle: `h${e.i}` })
    else if (e.kind === 'thinking' && e.tokens > 0) { thinkingTokens[messages.length] = e.tokens; messages.push({ role: 'assistant', text: '', toolUses: [], handle: `h${e.i}` }) }
    else if (e.kind === 'call') {
      const arrived = e.resultAt != null && e.resultAt <= cut.at
      batchOf.set(e.id, e.step)
      messages.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: e.id, tool: e.name, input: e.input, ...(arrived ? { text: e.resultText } : {}) }], handle: `h${e.i}` })
      if (arrived) messages.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: e.id, text: e.resultText, isError: e.isError }], handle: `r${e.i}` })
    }
  })
  return { messages, thinkingTokens, batchOf }
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== 'subagents') yield* walk(p) } else if (e.name.endsWith('.jsonl') && !e.name.startsWith('agent-')) yield p
  }
}
const rows = []
const broken = []
for (const file of walk(root)) {
  const st = fs.statSync(file)
  if (st.mtimeMs < since || st.size < 500_000) continue
  const session = await loadSession(file)
  const cut = findCut(session, trigger)
  if (!cut) continue
  const cal = calibrate(session, cut)
  if (cal.fitted < 1.5) continue
  const { messages, thinkingTokens, batchOf } = toMessages(session, cut)
  const plan = planPrune(messages, OPTIONS)
  const saved = new Map([...plan.truncations.keys(), ...[...plan.notices.values(), ...plan.briefs.values(), ...plan.messages.values(), ...plan.bodies.values(), ...plan.carried.values()].map((c) => c.key)].map((key) => [key, `/pruned/${key}.txt`]))
  const { messages: out, stats } = applyPrune(messages, plan, saved, OPTIONS, { batchOf })

  const id = path.basename(file).slice(0, 8)
  // A notice from a background task is the one text a prune may shorten: it is left out of the
  // comparison on both sides and checked on its own.
  const SHORT_NOTICE = '[compact-by-pruning: a background task reported here'
  const texts = (list) => list.filter((m) => m.text).map((m) => `${m.role}:${m.text}`)
  // A planned notice is shortened, or handed back as it was when its note would not be shorter.
  const shortened = new Set([...plan.notices.keys()].filter((k) => !out.includes(messages[k])))
  const a = texts(messages.filter((m, k) => !shortened.has(k)))
  const b = texts(out.filter((m) => !m.text.startsWith(SHORT_NOTICE)))
  if (out.filter((m) => m.text.startsWith(SHORT_NOTICE)).length !== shortened.size || shortened.size !== stats.noticesShortened) broken.push(`${id}: the notices shortened are not the ones planned`)
  const before = new Map(messages.flatMap((m) => m.toolUses.map((t) => [t.tool_use_id, t.input])))
  for (const m of out) for (const t of m.toolUses) {
    const was = before.get(t.tool_use_id)
    const planned = (k) => (k === 'prompt' && plan.briefs.has(t.tool_use_id)) || ((k === 'message' || k === 'content') && plan.messages.has(t.tool_use_id)) || (k === 'content' && plan.bodies.has(t.tool_use_id))
    const same = Object.keys(was).every((k) => t.input[k] === was[k] || planned(k))
    if (!same) broken.push(`${id}: a tool input other than a planned brief, message or file body changed`)
    if (plan.bodies.has(t.tool_use_id) && (t.tool !== 'Write' || !/\.(md|mdx|txt)$/i.test(String(was.file_path)))) broken.push(`${id}: a file body that is not prose was planned`)
  }
  if (a.length !== b.length || a.some((t, k) => t !== b[k])) broken.push(`${id}: text changed`)
  const calls = out.flatMap((m) => m.toolUses.map((t) => t.tool_use_id))
  const results = new Set(out.flatMap((m) => (m.toolResults ?? []).map((r) => r.tool_use_id)))
  if (new Set(calls).size !== calls.length) broken.push(`${id}: a tool call appears twice`)
  for (const r of results) if (!calls.includes(r)) broken.push(`${id}: a result lost its call`)
  const isTool = (m) => m.toolUses.length > 0 || (m.toolResults?.length ?? 0) > 0
  if (messages.some((m, k) => m.role === 'user' && !isTool(m) && !plan.notices.has(k) && !out.includes(m))) broken.push(`${id}: a prompt was not handed back as it was`)
  if (out.some((m) => m.role === 'assistant' && m.handle !== undefined)) broken.push(`${id}: an assistant row kept its handle`)
  if (out.some((m) => m.role === 'assistant' && !m.text && !isTool(m))) broken.push(`${id}: a thinking row was handed back`)
  // A rebuilt call is its own message: without its result right after it, the engine sends
  // "[Tool result missing due to internal error]" in the result's place.
  out.forEach((m, k) => {
    if (m.role !== 'assistant' || m.toolUses.length === 0) return
    const next = new Set((out[k + 1]?.toolResults ?? []).map((r) => r.tool_use_id))
    if (m.toolUses.some((t) => messages.some((x) => x.toolResults?.some((r) => r.tool_use_id === t.tool_use_id)) && !next.has(t.tool_use_id))) broken.push(`${id}: a call is not followed by its result`)
  })
  if (out.some((m) => isTool(m) && m.handle !== undefined)) broken.push(`${id}: a tool row kept its handle`)
  const whole = new Map(messages.slice(plan.tail).flatMap((m) => (m.toolResults ?? []).filter((r) => r.text.trim()).map((r) => [r.tool_use_id, r.text])))
  for (const m of out) for (const r of m.toolResults ?? []) if (whole.has(r.tool_use_id) && whole.get(r.tool_use_id) !== r.text) broken.push(`${id}: a protected result changed`)
  const kept = new Map()
  for (const m of out) for (const t of m.toolUses) kept.set(t.tool_use_id, m.handle !== undefined)
  for (const m of out) for (const r of m.toolResults ?? []) if (kept.has(r.tool_use_id) && kept.get(r.tool_use_id) !== (m.handle !== undefined)) broken.push(`${id}: a call and its result are on different sides`)

  // Thinking goes everywhere, the protected tail included.
  const thinking = thinkingTokens.reduce((sum, t) => sum + (t ?? 0), 0)
  const results2 = Math.round(stats.charsRemoved / cal.charsPerToken)
  // Notices and briefs are prose: 2.5 characters per token on the real prunes.
  const text2 = Math.round(stats.textCharsRemoved / 2.5)
  rows.push({ id, ctx: cut.ctx, results: results2, thinking, text: text2, share: (results2 + thinking + text2) / cut.ctx, hookEstimate: (stats.charsRemoved / 2.2 + stats.textCharsRemoved / 2.5 + thinking) / cut.ctx, stats, batches: out.filter((m) => m.toolUses.length > 1).length })
}
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0
const pct = (x) => `${(x * 100).toFixed(1)}%`
console.log(`trigger ${trigger}: ${rows.length} sessions`)
console.log(`invariants: ${broken.length ? broken.join('; ') : 'all hold (text unchanged and in order, no call twice, no orphan result, every call followed by its result, prompts handed back as they were, only planned notices shortened, no tool input changed but a planned brief, message or file body, protected results unchanged, no assistant or tool row keeps a handle, no thinking handed back)'}`)
console.log(`freed, median: ${pct(median(rows.map((r) => r.share)))} of the context (range ${pct(Math.min(...rows.map((r) => r.share)))} to ${pct(Math.max(...rows.map((r) => r.share)))})`)
console.log(`  from shortened results: ${pct(median(rows.map((r) => r.results / r.ctx)))}   from dropped thinking: ${pct(median(rows.map((r) => r.thinking / r.ctx)))}   from notices and what tools were passed: ${pct(median(rows.map((r) => r.text / r.ctx)))} (up to ${pct(Math.max(...rows.map((r) => r.text / r.ctx)))}; ${rows.reduce((n, r) => n + r.stats.noticesShortened, 0)} notices and ${rows.reduce((n, r) => n + r.stats.briefsShortened, 0)} briefs, ${rows.reduce((n, r) => n + r.stats.messagesShortened, 0)} messages and ${rows.reduce((n, r) => n + r.stats.bodiesShortened, 0)} file bodies in all)`)
console.log(`what the hook itself would estimate (results, notices, briefs and thinking): median ${pct(median(rows.map((r) => r.hookEstimate)))}; sessions at or above its 10% floor: ${rows.filter((r) => r.hookEstimate >= 0.1).length} of ${rows.length}`)
console.log(`images: ${rows.filter((r) => r.stats.imagesRemovedInTail > 0).length} of ${rows.length} sessions hold image results in the protected tail (a prune asked for by hand stops there); median images removed elsewhere: ${median(rows.map((r) => r.stats.imagesRemoved - r.stats.imagesRemovedInTail))}`)
console.log(`per session, median: ${median(rows.map((r) => r.stats.resultsShortened))} results shortened, ${median(rows.map((r) => r.stats.thinkingRowsDropped))} thinking rows dropped, ${median(rows.map((r) => r.stats.messagesBefore))} messages in, ${median(rows.map((r) => r.stats.messagesAfter))} out, ${median(rows.map((r) => r.batches))} messages with several calls`)
