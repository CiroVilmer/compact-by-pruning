#!/usr/bin/env node
// Experiment: is partial compression of old tool output worth more than dropping it?
//
// For every old large result the rules leave undecided, apply rule-based compressors of
// increasing strength and measure what share of the text they keep against what share of the
// lines the agent actually reused later they keep. A compressor is worth having only if it keeps
// far more of the reused lines than of the text.
//
//   node bench/experiment-levels.mjs [--trigger 300000] [--since 2026-10-01]
// Local only: reads transcripts, sends nothing, prints aggregates.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { keysOf } from './lib/hindsight.mjs'
import { simulate } from './lib/simulate.mjs'
import { loadSession } from './lib/transcript.mjs'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1] }
const trigger = Number(arg('trigger', 300000))
const since = new Date(arg('since', '2026-10-01')).getTime()
const root = path.join(os.homedir(), '.claude', 'projects')

const headTail = (n) => (text) => (text.length <= n ? text : `${text.slice(0, n / 2)}\n${text.slice(-n / 2)}`)
const cap = (lines, n) => { const out = []; let used = 0; for (const l of lines) { if (used + l.length > n) break; out.push(l); used += l.length + 1 } return out.join('\n') }
const DEFINITION = /^\s*(\d+[\t→])?\s*(export\b|def\s|class\s|async\s|function\b|interface\s|type\s+\w+\s*=|const\s+\w+\s*=\s*(async\s*)?\(|public\s|private\s|#{1,6}\s|\[[\w.-]+\]\s*$|@\w+)/
const PROBLEM = /error|fail|warn|exception|traceback|assert|denied|not found|✗|×/i
/** Keeps the skeleton: definitions and headings of a file, problems and the ending of shell output. */
const outline = (n) => (text, kind) => {
  const lines = text.split(/\r?\n/)
  if (kind === 'read') return cap([...lines.slice(0, 5), ...lines.slice(5).filter((l) => DEFINITION.test(l))], n)
  if (kind === 'shell') return cap([...lines.filter((l) => PROBLEM.test(l)).slice(0, 40), ...lines.slice(-15)], n)
  return headTail(n)(text)
}
const COMPRESSORS = {
  'L3 note only (300 chars)': (t) => t.slice(0, 300),
  'L2 head+tail 1500': headTail(1500),
  'L2 skeleton 1500': outline(1500),
  'L1 head+tail 4000': headTail(4000),
  'L1 skeleton 4000': outline(4000),
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== 'subagents') yield* walk(p) } else if (e.name.endsWith('.jsonl') && !e.name.startsWith('agent-')) yield p
  }
}
const kindOf = (e) => (e.name === 'Read' ? 'read' : e.name === 'Bash' || e.name === 'PowerShell' ? 'shell' : 'other')
const stats = {}
let sessions = 0
for (const file of walk(root)) {
  const st = fs.statSync(file)
  if (st.mtimeMs < since || st.size < 500_000) continue
  const sim = simulate(await loadSession(file), { trigger })
  if (!sim || sim.calibration.fitted < 1.5 || sim.stepsAfter < 30) continue
  sessions++
  for (const d of sim.detail.mask.decisions) {
    if (d.layer !== 'judge' || d.action === 'keep') continue
    const r = sim.detail.mask.report.get(d)
    const kind = kindOf(d.e)
    const text = d.e.resultText
    for (const [name, fn] of Object.entries(COMPRESSORS)) {
      for (const group of [kind, 'all']) {
        const s = ((stats[name] ??= {})[group] ??= { items: 0, chars: 0, kept: 0, reusedItems: 0, lines: 0, linesKept: 0, itemsCovered: 0 })
        const out = fn(text, kind)
        s.items++
        s.chars += text.length
        s.kept += Math.min(out.length, text.length)
        if (!r.lines.length) continue
        const have = new Set(keysOf(out))
        const keptLines = r.lines.filter((k) => have.has(k)).length
        s.reusedItems++
        s.lines += r.lines.length
        s.linesKept += keptLines
        if (keptLines === r.lines.length) s.itemsCovered++
      }
    }
  }
}
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(0)}%` : '-')
console.log(`trigger ${trigger}: ${sessions} sessions`)
for (const group of ['all', 'read', 'shell', 'other']) {
  const any = Object.values(stats)[0]?.[group]
  if (!any) continue
  console.log(`\n${group}: ${any.items} old large results, ${any.reusedItems} with reused lines (${any.lines} lines)`)
  console.log('  compressor                   text kept   reused lines kept   reused items fully covered   lift')
  for (const [name, by] of Object.entries(stats)) {
    const s = by[group]
    const lift = s.kept && s.lines ? ((s.linesKept / s.lines) / (s.kept / s.chars)).toFixed(1) : '-'
    console.log(`  ${name.padEnd(28)} ${pct(s.kept, s.chars).padStart(8)} ${pct(s.linesKept, s.lines).padStart(18)} ${`${s.itemsCovered} of ${s.reusedItems}`.padStart(26)} ${String(lift).padStart(8)}`)
  }
}
