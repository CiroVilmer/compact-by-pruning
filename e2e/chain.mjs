#!/usr/bin/env node
// The decisive check after a pruned compaction: does the conversation the engine will send still
// reach back into the rows from before the compaction?
//
// A transcript is a chain of rows linked by parentUuid; what is sent is the chain from the newest
// row back. After a clean prune no row before the boundary is on it. If one is, some kept row
// stayed attached to the original conversation and nothing was really removed.
//
//   node e2e/chain.mjs <session-id> [boundary-number, 1 = first, default last]
// Prints one summary line; exits 1 when the chain crosses the boundary, or when a result was
// sent as missing.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const id = process.argv[2]
const root = path.join(os.homedir(), '.claude', 'projects')
let file = null
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name === `${id}.jsonl`) file = p } }
walk(root)
if (!file) { console.log(`transcript of ${id} not found`); process.exit(2) }
const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
const byUuid = new Map(rows.filter((j) => j.uuid).map((j) => [j.uuid, j]))
const index = new Map(rows.map((j, i) => [j.uuid, i]))
const boundaries = rows.map((j, i) => (j.subtype === 'compact_boundary' ? i : -1)).filter((i) => i >= 0)
if (!boundaries.length) { console.log('no compaction in this transcript'); process.exit(2) }
const n = Number(process.argv[3] ?? boundaries.length)
const boundary = boundaries[n - 1]
const end = boundaries[n] ?? rows.length
const leaf = [...rows.slice(0, end)].reverse().find((j) => j.type === 'assistant' || j.type === 'user')
const chain = []
const seen = new Set()
for (let cur = leaf; cur && !seen.has(cur.uuid); cur = byUuid.get(cur.parentUuid)) { seen.add(cur.uuid); chain.push(index.get(cur.uuid)) }
const textOf = (c) => (typeof c === 'string' ? c : (c ?? []).map((x) => x.text ?? '').join(''))
const blocks = chain.flatMap((i) => (Array.isArray(rows[i].message?.content) ? rows[i].message.content : []))
const results = blocks.filter((b) => b.type === 'tool_result').map((b) => textOf(b.content))
const before = chain.filter((i) => i < boundary)
const crossing = chain.filter((i) => i > boundary && (index.get(rows[i].parentUuid) ?? Infinity) < boundary)
// A result the engine replaced: the rows on the chain hold the real text, and only the request,
// stored by hash, shows "[Tool result missing due to internal error]" in its place.
const placeholders = rows.slice(boundary, end).filter((j) => j.type === 'api-request-blob' && JSON.stringify(j.message ?? '').includes('Tool result missing due to internal error')).length
console.log(JSON.stringify({
  compaction: n,
  rowsBeforeBoundaryStillSent: before.length,
  resultsSentAsMissing: placeholders,
  attachedBy: crossing.map((i) => `${rows[i].type}:${(Array.isArray(rows[i].message?.content) ? rows[i].message.content.map((b) => b.type).join('+') : 'text')}`),
  resultsSent: results.length,
  shortened: results.filter((t) => t.includes('[compact-by-pruning:')).length,
  whole: results.filter((t) => !t.includes('[compact-by-pruning:')).length,
  wholeChars: results.filter((t) => !t.includes('[compact-by-pruning:')).reduce((a, t) => a + t.length, 0),
  thinkingBlocksSent: blocks.filter((b) => b.type === 'thinking').length,
  toolCallsSent: blocks.filter((b) => b.type === 'tool_use').length,
}))
process.exit(before.length || placeholders ? 1 : 0)
