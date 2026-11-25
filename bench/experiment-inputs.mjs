#!/usr/bin/env node
// Experiment: what would it cost to cut old tool-call inputs and old background notices?
//
// The plugin shortens old, large tool results and nothing else. After a prune the largest things
// left are what the assistant passed to its tools (file bodies, briefs to subagents, long
// commands) and the notices background tasks send back. This measures, on real sessions cut where
// they first reach the trigger, how often the agent went on to use the part of each such item
// that a cut would remove.
//
// The signal is the one the rest of the bench uses: a distinctive line that only the removed part
// held, appearing later in the assistant's own output (an Edit's old_string, a command, prose)
// before anything put it back in context. Two such lines count as "used". Paraphrase is invisible
// to it, so every count is a lower bound; for notices, which are prose, it is a weak one.
//
// Each kind is measured on top of what the plugin does today: old large results are already cut,
// so a file body is often the only copy of that file left in context.
//
//   node bench/experiment-inputs.mjs [--trigger 300000] [--since 2026-10-01]
// Local only: reads transcripts, sends nothing, prints aggregates.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { keysOf } from './lib/hindsight.mjs'
import { calibrate, findCut, horizonOf } from './lib/policy.mjs'
import { loadSession } from './lib/transcript.mjs'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1] }
const trigger = Number(arg('trigger', 300000))
const since = new Date(arg('since', '2026-10-01')).getTime()
const root = path.join(os.homedir(), '.claude', 'projects')
const MIN = 1500
const HEAD = 300
const PROTECT_STEPS = 10
const KINDS = {
  result: 'tool result (cut today)',
  write: 'Write body',
  brief: 'brief to a subagent',
  command: 'long shell command',
  notice: 'notice from a background task',
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== 'subagents') yield* walk(p) } else if (e.name.endsWith('.jsonl') && !e.name.startsWith('agent-')) yield p
  }
}

/** Every old, large piece of content a cut could shorten, with the kind it belongs to. */
function itemsOf(session, cut) {
  const newest = session.events[cut.at - 1].step - PROTECT_STEPS
  const items = []
  for (let i = 0; i < cut.at; i++) {
    const e = session.events[i]
    if (e.step > newest) continue
    if (e.kind === 'user' && e.meta && e.text.length >= MIN && /<task-notification>/.test(e.text.slice(0, 900))) items.push({ kind: 'notice', e, field: 'text', text: e.text })
    if (e.kind !== 'call') continue
    const arrived = e.resultAt != null && e.resultAt <= cut.at
    const agent = e.name === 'Agent' || e.name === 'Task'
    if (arrived && !e.isError && !agent && e.resultChars >= MIN) items.push({ kind: 'result', e, field: 'result', text: e.resultText })
    const input = (field) => (typeof e.input?.[field] === 'string' && e.input[field].length >= MIN ? e.input[field] : null)
    if (e.name === 'Write' && input('content')) items.push({ kind: 'write', e, field: 'content', text: input('content') })
    if (agent && input('prompt')) items.push({ kind: 'brief', e, field: 'prompt', text: input('prompt') })
    if ((e.name === 'Bash' || e.name === 'PowerShell') && input('command')) items.push({ kind: 'command', e, field: 'command', text: input('command') })
  }
  return items
}

/** For one kind, cut on top of today's cut of results: which items did the agent use afterwards? */
function measure(session, cut, horizon, items, kind) {
  const cutNow = items.filter((it) => it.kind === 'result' || it.kind === kind)
  const isCut = new Map(cutNow.map((it) => [`${it.e.i}:${it.field}`, it]))
  const part = (e, field, text) => (isCut.has(`${e.i}:${field}`) ? text.slice(0, HEAD) : text)
  // What is still in context after the cut.
  const kept = new Set()
  const keep = (text) => { for (const k of keysOf(text)) kept.add(k) }
  for (let i = 0; i < cut.at; i++) {
    const e = session.events[i]
    if (e.kind === 'user' || e.kind === 'asst') keep(part(e, 'text', e.text))
    else if (e.kind === 'call') {
      for (const [field, v] of Object.entries(e.input ?? {})) if (typeof v === 'string') keep(part(e, field, v))
      if (e.resultAt != null && e.resultAt <= cut.at) keep(part(e, 'result', e.resultText))
    }
  }
  // Lines only the removed part of one item of this kind held.
  const owner = new Map()
  const spread = new Map()
  const mine = cutNow.filter((it) => it.kind === kind)
  for (const it of mine) for (const k of new Set(keysOf(it.text.slice(HEAD)))) {
    if (kept.has(k)) continue
    spread.set(k, (spread.get(k) ?? 0) + 1)
    if (!owner.has(k)) owner.set(k, it)
  }
  for (const [k, n] of spread) if (n > 3) owner.delete(k)
  const report = new Map(mine.map((it) => [it, { hits: 0, uses: new Set(), readAgain: false }]))
  const byFile = new Map()
  for (const it of mine) if (it.e.file) byFile.set(it.e.file, [...(byFile.get(it.e.file) ?? []), it])
  const available = new Set()
  for (let i = cut.at; i < horizon; i++) {
    const e = session.events[i]
    if (e.kind === 'user') { for (const k of keysOf(e.text)) available.add(k); continue }
    if (e.kind !== 'asst' && e.kind !== 'call') continue
    const text = e.kind === 'asst' ? e.text : Object.values(e.input ?? {}).filter((v) => typeof v === 'string').join('\n')
    for (const k of keysOf(text)) {
      const it = owner.get(k)
      if (it && !available.has(k)) { const r = report.get(it); r.hits++; r.uses.add(e.kind === 'asst' ? 'prose' : e.name === 'Edit' ? 'edit' : e.name === 'Write' ? 'write' : 'other call') }
      available.add(k)
    }
    if (e.kind === 'call') {
      if (e.name === 'Read' && e.file) for (const it of byFile.get(e.file) ?? []) if (!report.get(it).hits) report.get(it).readAgain = true
      for (const k of keysOf(e.resultText)) available.add(k)
    }
  }
  return [...report].map(([it, r]) => ({ chars: it.text.length - HEAD, onDisk: !!it.e.file, ...r }))
}

const total = Object.fromEntries(Object.keys(KINDS).map((k) => [k, { sessions: 0, items: 0, chars: 0, used: 0, usedChars: 0, weak: 0, readAgainFirst: 0, uses: {} }]))
let sessions = 0
const stepsAfter = []
for (const file of walk(root)) {
  const st = fs.statSync(file)
  if (st.mtimeMs < since || st.size < 500_000) continue
  const session = await loadSession(file)
  const cut = findCut(session, trigger)
  if (!cut || calibrate(session, cut).fitted < 1.5) continue
  const horizon = horizonOf(session, cut)
  const after = (session.events[horizon - 1]?.step ?? 0) - session.events[cut.at - 1].step
  if (after < 30) continue
  sessions++
  stepsAfter.push(after)
  const items = itemsOf(session, cut)
  for (const kind of Object.keys(KINDS)) {
    const rows = measure(session, cut, horizon, items, kind)
    const t = total[kind]
    if (rows.length) t.sessions++
    for (const r of rows) {
      t.items++
      t.chars += r.chars
      if (r.hits >= 2) { t.used++; t.usedChars += r.chars; for (const u of r.uses) t.uses[u] = (t.uses[u] ?? 0) + 1 } else if (r.hits === 1) t.weak++
      if (r.readAgain) t.readAgainFirst++
    }
  }
}
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(0)}%` : '-')
console.log(`trigger ${trigger}: ${sessions} sessions with at least 30 API calls after the cut (median ${median(stepsAfter)})`)
console.log('Old and large only: over 1,500 characters, older than the newest 10 API calls, counted beyond a 300-character head.\n')
console.log('| Kind | Sessions | Items | Characters cut | Used later (2+ lines) | Share of items | Share of characters | Weak (1 line) | Read again first | How it was used |')
console.log('|---|---|---|---|---|---|---|---|---|---|')
for (const [kind, label] of Object.entries(KINDS)) {
  const t = total[kind]
  console.log(`| ${label} | ${t.sessions} | ${t.items} | ${t.chars.toLocaleString('en')} | ${t.used} | ${pct(t.used, t.items)} | ${pct(t.usedChars, t.chars)} | ${t.weak} | ${t.readAgainFirst} | ${Object.entries(t.uses).map(([k, v]) => `${k} ${v}`).join(', ') || '-'} |`)
}
