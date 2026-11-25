#!/usr/bin/env node
// Experiment: which old tool-call inputs can a code rule cut safely, and how much would a perfect
// judge add over the best rule?
//
// experiment-inputs.mjs measured that the agent later reuses lines from a fifth to a third of old
// Write bodies, so the plugin leaves them whole. That is an average. This looks at WHICH bodies
// are reused, using only what is known at the cut (was the file written again, edited, read
// again, what kind of file, how old, how big), and scores candidate rules against the outcome.
//
// Same definitions as experiment-inputs.mjs: same sessions, same cut, old = older than the newest
// 10 API calls, long = at least 1,500 characters, a cut keeps a 300-character head, measured on
// top of today's cut of old large results. "Used" is the same signal: a distinctive line only the
// removed part held, appearing later in the assistant's own output before anything put it back
// in context; two such lines make an item "used". Paraphrase is invisible to it.
//
// Two ways of attributing a reused line are used:
//   all   the line counts for every cut item that held it (default; the line is lost only if
//         every holder is cut, so a rule that keeps one copy is not charged for it)
//   first the line counts for the first item that held it, as experiment-inputs.mjs does
//
//   node bench/experiment-input-rules.mjs [--trigger 300000] [--since 2026-10-01] [--limit N]
// Local only: reads transcripts, sends nothing, prints aggregates (no ids, projects or paths).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { keysOf } from './lib/hindsight.mjs'
import { calibrate, findCut, horizonOf } from './lib/policy.mjs'
import { loadSession } from './lib/transcript.mjs'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1] }
const trigger = Number(arg('trigger', 300000))
const since = new Date(arg('since', '2026-10-01')).getTime()
const limit = Number(arg('limit', 0))
const root = path.join(os.homedir(), '.claude', 'projects')
const MIN = 1500
const HEAD = 300
const PROTECT_STEPS = 10
const SPREAD_MAX = 3
const USED_LINES = 2
const LIMITS = [2, 5, 10, 15, 25]// used-character budgets (percent) for the union search
const PICK_LIMIT = 5

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== 'subagents') yield* walk(p) } else if (e.name.endsWith('.jsonl') && !e.name.startsWith('agent-')) yield p
  }
}

const norm = (p) => p.replace(/\\/g, '/').toLowerCase()
function fileKind(p) {
  const base = p.split('/').pop()
  const ext = (base.match(/\.([a-z0-9]+)$/) ?? [])[1] ?? ''
  if (['md', 'mdx', 'txt', 'rst'].includes(ext)) return 'prose'
  if (['json', 'jsonl', 'yaml', 'yml', 'toml', 'csv', 'tsv', 'env', 'ini', 'xml', 'lock', 'cfg', 'conf', 'properties'].includes(ext) || base.startsWith('.env')) return 'config/data'
  if (/test|spec/.test(base)) return 'test'
  return 'code'
}
const isScratch = (p) => /(^|[\\/._-])(tmp|temp|scratchpad)([\\/._-]|$)/.test(p)
const sizeBucket = (n) => (n < 3000 ? '1.5-3K' : n < 6000 ? '3-6K' : n < 12000 ? '6-12K' : '12K+')
const isAgent = (e) => e.name === 'Agent' || e.name === 'Task'

// What pooled evaluation needs, filled per session.
const ITEMS = [] // every old, long input
const KEYS = [] // reused lines held by at least one item's removed part: {ev, holders: [{id, head}]}
let sessionCount = 0
const stepsAfter = []

/** Old, long inputs of one session at the cut, with the features known at the cut. */
function analyse(session, cut, horizon, sIdx) {
  const evs = session.events
  const cutStep = evs[cut.at - 1].step
  const newest = cutStep - PROTECT_STEPS
  const arrived = (e) => e.resultAt != null && e.resultAt <= cut.at
  const resultCut = (e) => e.step <= newest && arrived(e) && !e.isError && !isAgent(e) && e.resultChars >= MIN

  const byPath = new Map()
  for (let i = 0; i < cut.at; i++) {
    const e = evs[i]
    if (e.kind === 'call' && e.file) { const p = norm(e.file); byPath.set(p, [...(byPath.get(p) ?? []), e]) }
  }

  const local = []
  const itemOfCall = new Map()
  const stringsOf = (input, fields) => fields.map((f) => input[f]).filter((v) => typeof v === 'string')
  for (let i = 0; i < cut.at; i++) {
    const e = evs[i]
    if (e.kind !== 'call' || e.step > newest || isAgent(e)) continue
    const input = e.input ?? {}
    const allFields = Object.keys(input).filter((f) => typeof input[f] === 'string')
    let kind
    let fields
    if (e.name === 'Write') { kind = 'Write'; fields = ['content'] }
    else if (e.name === 'Edit') { kind = 'Edit'; fields = ['old_string', 'new_string'] }
    else if (e.name === 'Bash' || e.name === 'PowerShell') { kind = 'command'; fields = ['command'] }
    else if (e.name === 'SendMessage') { kind = 'message'; fields = allFields }
    else { kind = `other: ${e.name.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '*')}`; fields = allFields }
    const text = stringsOf(input, fields).join('\n')
    if (text.length < MIN) continue
    const it = { kind, e, fields, text, chars: text.length - HEAD, session: sIdx, id: -1, hits: 0, types: 0, hitsFirst: 0 }
    if (kind === 'Write' && e.file) {
      const p = norm(e.file)
      const later = (byPath.get(p) ?? []).filter((x) => x.i > e.i)
      const reads = later.filter((x) => x.name === 'Read' && !x.partial && arrived(x) && !x.isError)
      const lastRead = reads[reads.length - 1]
      const writes = (byPath.get(p) ?? []).filter((x) => x.name === 'Write' && typeof x.input?.content === 'string')
      it.file = p
      it.fileId = `${sIdx}|${p}`
      it.superseded = later.some((x) => x.name === 'Write')
      it.edited = later.some((x) => x.name === 'Edit' || x.name === 'MultiEdit')
      it.read = !lastRead ? 'none' : resultCut(lastRead) ? 'cut' : 'whole'
      it.untouched = !it.superseded && !it.edited && it.read === 'none'
      it.fileKind = fileKind(p)
      it.scratch = isScratch(p)
      it.age = cutStep - e.step
      it.size = text.length
      it.latestLen = writes[writes.length - 1].input.content.length
    }
    local.push(it)
    itemOfCall.set(e.i, it)
  }
  if (!local.length) return

  // What is still in context after today's cut of results, apart from the items themselves.
  const common = new Set()
  const add = (t) => { for (const k of keysOf(t)) common.add(k) }
  for (let i = 0; i < cut.at; i++) {
    const e = evs[i]
    if (e.kind === 'user' || e.kind === 'asst') add(e.text)
    else if (e.kind === 'call') {
      const it = itemOfCall.get(e.i)
      for (const [f, v] of Object.entries(e.input ?? {})) if (typeof v === 'string' && !(it && it.fields.includes(f))) add(v)
      if (arrived(e)) add(resultCut(e) ? e.resultText.slice(0, HEAD) : e.resultText)
    }
  }
  for (const it of local) {
    it.head = new Set(keysOf(it.text.slice(0, HEAD)))
    it.tail = new Set(keysOf(it.text.slice(HEAD)))
  }
  const candidate = new Set()
  for (const it of local) for (const k of it.tail) if (!common.has(k)) candidate.add(k)

  // Lines the agent reused after the cut before anything put them back in context.
  const reuse = new Map()
  const available = new Set()
  for (let i = cut.at; i < horizon; i++) {
    const e = evs[i]
    if (e.kind === 'user') { for (const k of keysOf(e.text)) available.add(k); continue }
    if (e.kind !== 'asst' && e.kind !== 'call') continue
    const text = e.kind === 'asst' ? e.text : Object.values(e.input ?? {}).filter((v) => typeof v === 'string').join('\n')
    const ev = { kind: e.kind === 'asst' ? 'prose' : e.name === 'Edit' ? 'edit' : e.name === 'Write' ? 'write' : 'other', file: e.file ? norm(e.file) : null }
    for (const k of keysOf(text)) {
      if (candidate.has(k) && !available.has(k)) reuse.set(k, ev)
      available.add(k)
    }
    if (e.kind === 'call') for (const k of keysOf(e.resultText)) available.add(k)
  }

  for (const it of local) { it.id = ITEMS.length; ITEMS.push(it) }
  const holders = new Map()
  for (const it of local) {
    for (const k of new Set([...it.head, ...it.tail])) {
      if (!reuse.has(k)) continue
      const h = holders.get(k) ?? { ev: reuse.get(k), holders: [], tail: false }
      h.holders.push({ id: it.id, head: it.head.has(k) })
      if (it.tail.has(k)) h.tail = true
      holders.set(k, h)
    }
  }
  for (const h of holders.values()) if (h.tail) KEYS.push(h)
  for (const it of local) { delete it.head; delete it.tail }
}

/** Which of the cut items would the agent have needed? inS[id] = 1 for an item that is cut. */
function evaluate(inS, mode = 'all') {
  const hits = new Int32Array(ITEMS.length)
  const types = new Uint8Array(ITEMS.length)
  for (const key of KEYS) {
    const hs = key.holders
    if (hs.length > SPREAD_MAX) continue
    let removed = true
    for (const h of hs) if (!inS[h.id] || h.head) { removed = false; break }
    if (!removed) continue
    for (const h of mode === 'first' ? [hs[0]] : hs) {
      hits[h.id]++
      const it = ITEMS[h.id]
      types[h.id] |= key.ev.file && key.ev.file === it.file ? (key.ev.kind === 'write' ? 1 : key.ev.kind === 'edit' ? 2 : 4) : 4
    }
  }
  return { hits, types }
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(0)}%` : '-')
const pct1 = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-')
const n = (x) => Math.round(x).toLocaleString('en')
const howOf = (t) => (t & 1 ? 'write' : t & 2 ? 'edit' : 'elsewhere')

/** Percentile of a sorted array. */
const q = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0

/** Area under the ROC curve of a score against used / not used; ties count half. */
function auc(pairs) {
  const sorted = [...pairs].sort((a, b) => a[0] - b[0])
  let pos = 0
  let rankSum = 0
  for (let i = 0; i < sorted.length;) {
    let j = i
    while (j < sorted.length && sorted[j][0] === sorted[i][0]) j++
    const rank = (i + 1 + j) / 2
    for (let k = i; k < j; k++) if (sorted[k][1]) { pos++; rankSum += rank }
    i = j
  }
  const neg = sorted.length - pos
  return pos && neg ? (rankSum - (pos * (pos + 1)) / 2) / (pos * neg) : null
}

// ---- Collect ----
let seen = 0
for (const file of walk(root)) {
  const st = fs.statSync(file)
  if (st.mtimeMs < since || st.size < 500_000) continue
  const session = await loadSession(file)
  const cut = findCut(session, trigger)
  if (!cut || calibrate(session, cut).fitted < 1.5) continue
  const horizon = horizonOf(session, cut)
  const after = (session.events[horizon - 1]?.step ?? 0) - session.events[cut.at - 1].step
  if (after < 30) continue
  sessionCount++
  stepsAfter.push(after)
  analyse(session, cut, horizon, seen++)
  if (limit && sessionCount >= limit) break
}

const N = ITEMS.length
const writes = ITEMS.filter((it) => it.kind === 'Write')
const median = (a) => q([...a].sort((x, y) => x - y), 0.5)
console.log(`trigger ${trigger}: ${sessionCount} sessions with at least 30 API calls after the cut (median ${median(stepsAfter)}); ${N} old long inputs, ${writes.length} of them Write bodies, ${KEYS.length} reused lines held by a removed part`)
console.log('Old and long: over 1,500 characters, older than the newest 10 API calls, counted beyond a 300-character head. Used = 2+ reused lines. Attribution "all" unless noted.\n')

// ---- Item-level outcome of cutting every Write body ----
const allWrites = new Uint8Array(N)
for (const it of writes) allWrites[it.id] = 1
const full = evaluate(allWrites, 'all')
const firstOwner = evaluate(allWrites, 'first')
for (const it of ITEMS) { it.hits = full.hits[it.id]; it.types = full.types[it.id]; it.hitsFirst = firstOwner.hits[it.id] }
const isUsed = (it) => it.hits >= USED_LINES

const ages = writes.map((it) => it.age).sort((a, b) => a - b)
const edges = [q(ages, 0.25), q(ages, 0.5), q(ages, 0.75)]
const ageMedian = edges[1]
const ageBucket = (a) => (a <= edges[0] ? `Q1 newest (<=${edges[0]})` : a <= edges[1] ? `Q2 (<=${edges[1]})` : a <= edges[2] ? `Q3 (<=${edges[2]})` : `Q4 oldest (>${edges[2]})`)

const wChars = writes.reduce((s, it) => s + it.chars, 0)
const wUsed = writes.filter(isUsed)
console.log(`Write bodies: ${writes.length} items, ${n(wChars)} characters cut. Used: ${pct(wUsed.length, writes.length)} of items, ${pct(wUsed.reduce((s, it) => s + it.chars, 0), wChars)} of characters (first-owner attribution as in experiment-inputs: ${pct(writes.filter((it) => it.hitsFirst >= USED_LINES).length, writes.length)} of items, ${pct(writes.filter((it) => it.hitsFirst >= USED_LINES).reduce((s, it) => s + it.chars, 0), wChars)} of characters).\n`)

const row = (label, items) => {
  const used = items.filter(isUsed)
  const how = { write: 0, edit: 0, elsewhere: 0 }
  for (const it of used) how[howOf(it.types)]++
  const c = items.reduce((s, it) => s + it.chars, 0)
  return `| ${label} | ${items.length} | ${n(c)} | ${pct(used.length, items.length)} | ${pct(used.reduce((s, it) => s + it.chars, 0), c)} | ${how.write} / ${how.edit} / ${how.elsewhere} |`
}
const header = '| Feature | Value | Items | Characters cut | Used (items) | Used (characters) | Used by later Write / Edit / elsewhere |\n|---|---|---|---|---|---|---|'
console.log('Write bodies by feature known at the cut\n')
console.log(header)
const feature = (name, values, pick) => { for (const v of values) console.log(row(`${name} | ${v}`, writes.filter((it) => pick(it) === v))) }
const yn = (name, f) => feature(name, ['yes', 'no'], (it) => (f(it) ? 'yes' : 'no'))
yn('superseded (later Write, same path)', (it) => it.superseded)
yn('edited-after (later Edit, same path)', (it) => it.edited)
feature('read-after (later full Read)', ['none', 'whole', 'cut'], (it) => it.read)
yn('untouched (none of the three)', (it) => it.untouched)
feature('file kind', ['prose', 'code', 'config/data', 'test'], (it) => it.fileKind)
yn('scratch location', (it) => it.scratch)
feature('age in API calls (quartile)', [0, 1, 2, 3].map((k) => ageBucket([edges[0], edges[1], edges[2], edges[2] + 1][k])), (it) => ageBucket(it.age))
feature('size', ['1.5-3K', '3-6K', '6-12K', '12K+'], (it) => sizeBucket(it.size))
console.log(`\n| All Write bodies | | ${writes.length} | ${n(wChars)} | ${pct(wUsed.length, writes.length)} | ${pct(wUsed.reduce((s, it) => s + it.chars, 0), wChars)} | |`)

// Prose is the one kind a rule could cut: does anything known at the cut split it further?
console.log('\nProse files only, split by the other signals\n')
console.log(header)
const prose = writes.filter((it) => it.fileKind === 'prose')
const split = (name, f) => { for (const v of ['yes', 'no']) console.log(row(`${name} | ${v}`, prose.filter((it) => (f(it) ? 'yes' : 'no') === v))) }
split('older than the median age', (it) => it.age > ageMedian)
split('edited-after', (it) => it.edited)
split('scratch location', (it) => it.scratch)
split('12K characters or more', (it) => it.size >= 12000)

// ---- Non-Write kinds, one row each, cut on their own on top of today's results ----
console.log('\nOther kinds (each cut on its own)\n')
console.log('| Kind | Items | Characters cut | Used (items) | Used (characters) | Used, first-owner attribution (items) | Used by later Write / Edit / elsewhere |\n|---|---|---|---|---|---|---|')
const kinds = new Map()
for (const it of ITEMS) if (it.kind !== 'Write') kinds.set(it.kind, [...(kinds.get(it.kind) ?? []), it])
const kindRows = [...kinds].sort((a, b) => b[1].reduce((s, it) => s + it.chars, 0) - a[1].reduce((s, it) => s + it.chars, 0))
const showKind = (label, items) => {
  const inS = new Uint8Array(N)
  for (const it of items) inS[it.id] = 1
  const a = evaluate(inS, 'all')
  const f = evaluate(inS, 'first')
  const used = items.filter((it) => a.hits[it.id] >= USED_LINES)
  const how = { write: 0, edit: 0, elsewhere: 0 }
  for (const it of used) how[howOf(a.types[it.id])]++
  const c = items.reduce((s, it) => s + it.chars, 0)
  console.log(`| ${label} | ${items.length} | ${n(c)} | ${pct(used.length, items.length)} | ${pct(used.reduce((s, it) => s + it.chars, 0), c)} | ${pct(items.filter((it) => f.hits[it.id] >= USED_LINES).length, items.length)} | ${how.write} / ${how.edit} / ${how.elsewhere} |`)
}
const shown = kindRows.slice(0, 12)
for (const [label, items] of shown) showKind(label, items)
const rest = kindRows.slice(12).flatMap(([, items]) => items)
if (rest.length) showKind(`rest (${kindRows.length - 12} more tools)`, rest)

// ---- Candidate rules over Write bodies ----
const ATOMS = [
  ['superseded', (it) => it.superseded],
  ['edited-after', (it) => it.edited],
  ['read-after whole', (it) => it.read === 'whole'],
  ['read-after cut', (it) => it.read === 'cut'],
  ['scratch', (it) => it.scratch],
  ['prose', (it) => it.fileKind === 'prose'],
  ['test file', (it) => it.fileKind === 'test'],
  ['untouched and older than median', (it) => it.untouched && it.age > ageMedian],
  ['older than median', (it) => it.age > ageMedian],
  ['older than Q3', (it) => it.age > edges[2]],
]
for (const it of writes) it.mask = ATOMS.reduce((m, [, f], k) => m | (f(it) ? 1 << k : 0), 0)

function stats(pred) {
  const inS = new Uint8Array(N)
  let items = 0
  for (const it of writes) if (pred(it)) { inS[it.id] = 1; items++ }
  const { hits } = evaluate(inS, 'all')
  let chars = 0
  let used = 0
  let usedChars = 0
  const files = new Map()
  for (const it of writes) {
    if (!inS[it.id]) continue
    chars += it.chars
    if (hits[it.id] >= USED_LINES) { used++; usedChars += it.chars; files.set(it.fileId ?? `x${it.id}`, it.latestLen ?? it.size) }
  }
  let reread = 0
  for (const v of files.values()) reread += v
  return { items, chars, used, usedChars, reread, net: chars - reread }
}

// Search every union of the atoms; keep the best net saving within each used-character budget.
const search = []
for (let mask = 1; mask < 1 << ATOMS.length; mask++) search.push({ mask, ...stats((it) => (it.mask & mask) !== 0) })
const nameOf = (mask) => ATOMS.filter((_, k) => mask & (1 << k)).map(([name]) => name).join(' + ')
const bestAt = (limitPct) => search.filter((s) => s.chars && (s.usedChars / s.chars) * 100 <= limitPct).sort((a, b) => b.net - a.net)[0]
const picked = bestAt(PICK_LIMIT)

console.log('\nCandidate rules for Write bodies (cut = beyond a 300-character head; reread = latest body of each file whose cut body was used, once per file)\n')
console.log('| Rule | Items cut | Characters cut | Share of all Write-body characters | Used among cut (items) | Used among cut (characters) | Characters that come back | Net characters saved | Net share of all |\n|---|---|---|---|---|---|---|---|---|')
const printRule = (label, s) => console.log(`| ${label} | ${s.items} | ${n(s.chars)} | ${pct(s.chars, wChars)} | ${pct(s.used, s.items)} | ${pct(s.usedChars, s.chars)} | ${n(s.reread)} | ${n(s.net)} | ${pct(s.net, wChars)} |`)
printRule('superseded only', stats((it) => it.superseded))
printRule('superseded or edited-after', stats((it) => it.superseded || it.edited))
printRule('read-after whole only', stats((it) => it.read === 'whole'))
printRule('prose files only', stats((it) => it.fileKind === 'prose'))
printRule('scratch files only', stats((it) => it.scratch))
printRule('untouched and older than median age', stats((it) => it.untouched && it.age > ageMedian))
if (picked) printRule(`best union within ${PICK_LIMIT}% used characters: ${nameOf(picked.mask)}`, picked)
printRule('everything', stats(() => true))
const oracle = new Uint8Array(N)
for (const it of writes) if (!isUsed(it)) oracle[it.id] = 1
printRule('oracle: exactly the bodies never used', stats((it) => oracle[it.id] === 1))

console.log('\nBest union of the signals for each budget of used characters among what is cut\n')
console.log('| Budget | Union | Items cut | Characters cut | Used among cut (items) | Used among cut (characters) | Characters that come back | Net share of all |\n|---|---|---|---|---|---|---|---|')
for (const l of LIMITS) {
  const s = bestAt(l)
  if (!s) console.log(`| ${l}% | none within budget | | | | | | |`)
  else console.log(`| ${l}% | ${nameOf(s.mask)} | ${s.items} | ${n(s.chars)} | ${pct(s.used, s.items)} | ${pct(s.usedChars, s.chars)} | ${n(s.reread)} | ${pct(s.net, wChars)} |`)
}

// ---- Single signals ----
console.log('\nHow well single signals rank "used" (AUC; 0.5 = no information, below 0.5 = the signal marks bodies that are NOT used)\n')
console.log('| Signal | AUC |\n|---|---|')
const signals = [
  ['age (older = higher)', (it) => it.age],
  ['size (larger = higher)', (it) => it.size],
  ['superseded', (it) => +it.superseded],
  ['edited-after', (it) => +it.edited],
  ['read-after (any)', (it) => +(it.read !== 'none')],
  ['read-after whole', (it) => +(it.read === 'whole')],
  ['read-after cut', (it) => +(it.read === 'cut')],
  ['untouched', (it) => +it.untouched],
  ['prose', (it) => +(it.fileKind === 'prose')],
  ['code', (it) => +(it.fileKind === 'code')],
  ['config/data', (it) => +(it.fileKind === 'config/data')],
  ['test file', (it) => +(it.fileKind === 'test')],
  ['scratch', (it) => +it.scratch],
]
for (const [name, f] of signals) {
  const a = auc(writes.map((it) => [f(it), isUsed(it)]))
  console.log(`| ${name} | ${a == null ? '-' : a.toFixed(3)} |`)
}
