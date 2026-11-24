// Prints, per API call of one session transcript: context size, output tokens, visible output,
// estimated thinking, thinking blocks; and where compaction rows sit.
//   node inspect-session.mjs <session-id>
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const id = process.argv[2]
const root = path.join(os.homedir(), '.claude', 'projects')
let file = null
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.startsWith(id) && e.name.endsWith('.jsonl')) file = p } }
walk(root)
if (!file) { console.log('transcript not found'); process.exit(1) }
const seen = new Set()
const calls = new Map()
const order = []
const types = {}
let row = 0
for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
  if (!line) continue
  let j
  try { j = JSON.parse(line) } catch { continue }
  if (j.uuid) { if (seen.has(j.uuid)) continue; seen.add(j.uuid) }
  row++
  types[j.type] = (types[j.type] ?? 0) + 1
  if (j.isCompactSummary || j.subtype === 'compact_boundary' || j.type === 'summary') order.push({ marker: `${j.type}${j.subtype ? ':' + j.subtype : ''}${j.isCompactSummary ? ' (compact summary)' : ''}`, row, meta: JSON.stringify(j.compactMetadata ?? j.compact_metadata ?? {}).slice(0, 200) })
  if (j.type === 'user' && typeof j.message?.content === 'string' && !j.isMeta) order.push({ prompt: j.message.content.replace(/\s+/g, ' ').slice(0, 70), row })
  if (j.type !== 'assistant' || !j.message) continue
  const mid = j.message.id ?? j.uuid
  let c = calls.get(mid)
  if (!c) {
    const u = j.message.usage ?? {}
    c = { row, model: j.message.model, ctx: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, out: 0, vis: 0, thinkingBlocks: 0, signature: 0, tools: [] }
    calls.set(mid, c)
    order.push(c)
  }
  c.out = Math.max(c.out, j.message.usage?.output_tokens ?? 0)
  for (const b of Array.isArray(j.message.content) ? j.message.content : []) {
    if (b.type === 'text') c.vis += b.text.length
    else if (b.type === 'tool_use') { c.vis += JSON.stringify(b.input ?? {}).length; c.tools.push(b.name) }
    else if (b.type === 'thinking') { c.thinkingBlocks++; c.signature += (b.signature ?? '').length }
  }
}
console.log(path.basename(file), '| row types:', JSON.stringify(types))
let n = 0
let thinkingTotal = 0
for (const o of order) {
  if (o.marker) console.log(`   --- ${o.marker} ${o.meta}`)
  else if (o.prompt) console.log(`   > ${o.prompt}`)
  else {
    const thinking = Math.max(0, Math.round(o.out - o.vis / 3))
    thinkingTotal += thinking
    console.log(`#${String(++n).padStart(2)} ctx ${String(o.ctx).padStart(7)} (read ${String(o.cacheRead).padStart(7)}, write ${String(o.cacheWrite).padStart(6)})  out ${String(o.out).padStart(5)}  est.thinking ${String(thinking).padStart(5)}  blocks ${o.thinkingBlocks} sig ${o.signature}  ${o.tools.join(',') || 'text'}  ${o.model?.replace('claude-', '') ?? ''}`)
  }
}
console.log('estimated thinking tokens so far:', thinkingTotal)
