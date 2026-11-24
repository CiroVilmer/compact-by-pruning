#!/usr/bin/env node
// Runs the pruning simulation over real Claude Code sessions and writes a report.
//
//   node bench/run.mjs [--trigger 300000] [--since 2026-10-01] [--label rules-v0]
//                      [--root ~/.claude/projects] [--match substring] [--min-after 30]
//                      [--exclude a,b]   skip sessions whose path contains any of these
//
// Reads transcripts only; writes bench/reports/<date>-<label>.{json,md}, a folder that is not
// committed because a report names the projects of the machine it ran on. The report holds
// aggregates and session ids, never transcript content. Nothing is sent anywhere.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS } from './lib/policy.mjs'
import { simulate } from './lib/simulate.mjs'
import { loadSession } from './lib/transcript.mjs'

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((a) => {
  const [k, ...v] = a.trim().split(/\s+/)
  return [k, v.join(' ') || true]
}))
const trigger = Number(args.trigger ?? DEFAULTS.trigger)
const since = new Date(args.since ?? '2026-10-01').getTime()
const root = args.root ? path.resolve(String(args.root)) : path.join(os.homedir(), '.claude', 'projects')
const minAfter = Number(args['min-after'] ?? 30)
const label = String(args.label ?? 'run')
const exclude = args.exclude ? String(args.exclude).split(',').map((s) => s.trim()).filter(Boolean) : []

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name !== 'subagents') yield* walk(p)
    } else if (e.name.endsWith('.jsonl') && !e.name.startsWith('agent-')) yield p
  }
}
// A transcript folder is named after the project's path with every separator turned into a
// dash. The home folder at its start is the same for every project, so it is left out.
const homePrefix = os.homedir().replace(/[^A-Za-z0-9]/g, '-').toLowerCase()
const projectOf = (file) => {
  const folder = path.relative(root, file).split(path.sep)[0]
  return folder.toLowerCase().startsWith(homePrefix) ? folder.slice(homePrefix.length).replace(/^-+/, '') : folder
}

const rows = []
const skipped = { belowTrigger: 0, shortTail: 0, historyNotInFile: 0 }
const peaks = []
const byTool = {}
/** Largest context held for three API calls in a row; single calls report spikes. */
const sustainedPeak = (steps) => { let p = 0; for (let i = 0; i + 3 <= steps.length; i++) p = Math.max(p, Math.min(steps[i].ctx, steps[i + 1].ctx, steps[i + 2].ctx)); return p }
for (const file of walk(root)) {
  const stat = fs.statSync(file)
  if (stat.mtimeMs < since || stat.size < 500_000) continue
  if (args.match && !file.includes(String(args.match))) continue
  if (exclude.some((x) => file.includes(x))) continue
  const session = await loadSession(file)
  peaks.push(sustainedPeak(session.steps))
  const sim = simulate(session, { trigger })
  if (!sim) { skipped.belowTrigger++; continue }
  // Forked or resumed sessions hold context whose content is not in this file.
  if (sim.calibration.fitted < 1.5) { skipped.historyNotInFile++; continue }
  if (sim.stepsAfter < minAfter) { skipped.shortTail++; continue }
  for (const d of sim.detail.mask.decisions) {
    if (d.layer !== 'judge') continue
    const name = d.e.name.startsWith('mcp__') ? 'MCP tools' : d.e.name
    const t = (byTool[name] ??= { candidates: 0, tokens: 0, reused: 0, weak: 0 })
    const r = sim.detail.mask.report.get(d)
    t.candidates++
    t.tokens += Math.round(d.saved)
    if (r?.hits >= 2) t.reused++
    else if (r?.hits === 1) t.weak++
  }
  rows.push({
    session: path.basename(file).slice(0, 8),
    project: projectOf(file),
    ctxAtCut: sim.cut.ctx,
    charsPerToken: +sim.calibration.charsPerToken.toFixed(2),
    fittedCharsPerToken: +sim.calibration.fitted.toFixed(2),
    thinkingShare: +(sim.calibration.thinking / sim.cut.ctx).toFixed(3),
    stepsAfter: sim.stepsAfter,
    turnsAfter: sim.turnsAfter,
    results: sim.results,
  })
  process.stderr.write(`${rows.at(-1).session} ${rows.at(-1).project}: ${Object.entries(sim.results).map(([k, v]) => `${k} ${(v.reduction * 100).toFixed(0)}%`).join(', ')}\n`)
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0 }
const pct = (x) => `${(x * 100).toFixed(1)}%`
const strategies = ['rules', 'mask', 'oracle']
const aggregate = {}
for (const s of strategies) {
  const layers = {}
  for (const r of rows) for (const [layer, l] of Object.entries(r.results[s].byLayer)) {
    const a = (layers[layer] ??= { items: 0, dropped: 0, saved: 0, needed: 0, weak: 0, refetched: 0 })
    for (const k of Object.keys(a)) a[k] += l[k]
  }
  aggregate[s] = {
    medianReduction: median(rows.map((r) => r.results[s].reduction)),
    minReduction: Math.min(...rows.map((r) => r.results[s].reduction)),
    maxReduction: Math.max(...rows.map((r) => r.results[s].reduction)),
    sessionsAtOrAbove20: rows.filter((r) => r.results[s].reduction >= 0.2).length,
    layers,
  }
}

const date = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'reports')
fs.mkdirSync(outDir, { recursive: true })
const base = path.join(outDir, `${date}-${label}`)
const config = { trigger, since: new Date(since).toISOString().slice(0, 10), minAfter, defaults: DEFAULTS }
const peakCounts = { sessions: peaks.length, over400K: peaks.filter((p) => p >= 400e3).length, over700K: peaks.filter((p) => p >= 700e3).length }
fs.writeFileSync(`${base}.json`, JSON.stringify({ config, skipped, peakCounts, aggregate, byTool, rows }, null, 1))

const md = []
md.push(`# Bench run ${date} (${label})`, '')
md.push(`Trigger ${trigger.toLocaleString('en')} tokens. ${rows.length} sessions simulated; ${skipped.belowTrigger} never reached the trigger before a compaction, ${skipped.shortTail} had fewer than ${minAfter} API calls after it, ${skipped.historyNotInFile} hold context whose content is not in the file. Of ${peakCounts.sessions} sessions scanned, ${peakCounts.over400K} held more than 400K tokens for three calls in a row and ${peakCounts.over700K} more than 700K.`, '')
md.push('## Reduction of the context at the cut', '', '| Judge for undecided items | Median | Min | Max | Sessions at 20% or more |', '|---|---|---|---|---|')
for (const s of strategies) md.push(`| ${s} | ${pct(aggregate[s].medianReduction)} | ${pct(aggregate[s].minReduction)} | ${pct(aggregate[s].maxReduction)} | ${aggregate[s].sessionsAtOrAbove20} of ${rows.length} |`)
md.push('', '## Where the savings come from, and what was reused afterwards', '')
for (const s of strategies) {
  const total = Object.values(aggregate[s].layers).reduce((a, l) => a + l.saved, 0)
  md.push(`### ${s}`, '', '| Layer | Items | Dropped | Tokens saved | Share of savings | Reused later (2+ lines) | Weak (1 line) | Fetched again first |', '|---|---|---|---|---|---|---|---|')
  for (const [layer, l] of Object.entries(aggregate[s].layers).sort((a, b) => b[1].saved - a[1].saved)) {
    md.push(`| ${layer} | ${l.items} | ${l.dropped} | ${l.saved.toLocaleString('en')} | ${total ? pct(l.saved / total) : '-'} | ${l.needed} | ${l.weak} | ${l.refetched} |`)
  }
  md.push('')
}
md.push('## What the judge would be asked about', '', 'Items the rules leave undecided, by tool, and how many were reused after a prune that dropped them all.', '', '| Tool | Candidates | Tokens | Reused later (2+ lines) | Weak (1 line) |', '|---|---|---|---|---|')
for (const [name, t] of Object.entries(byTool).sort((a, b) => b[1].tokens - a[1].tokens)) md.push(`| ${name} | ${t.candidates} | ${t.tokens.toLocaleString('en')} | ${t.reused} | ${t.weak} |`)
md.push('')
md.push('## Sessions', '', `| Session | Project | Context at cut | Chars/token | Thinking share | API calls after | ${strategies.join(' | ')} |`, `|---|---|---|---|---|---|${strategies.map(() => '---').join('|')}|`)
for (const r of rows.sort((a, b) => b.ctxAtCut - a.ctxAtCut)) {
  md.push(`| ${r.session} | ${r.project} | ${r.ctxAtCut.toLocaleString('en')} | ${r.charsPerToken} | ${pct(r.thinkingShare)} | ${r.stepsAfter} | ${strategies.map((s) => pct(r.results[s].reduction)).join(' | ')} |`)
}
md.push('', '## How to read this', '',
  '- Thinking size is estimated (billed output minus visible output) and assumed to stay in context; the chars-per-token ratio is fitted per session under that assumption and clamped to 2-4.5.',
  '- "Reused later" counts dropped items whose distinctive lines reappear verbatim in the assistant\'s later output before anything put them back in context. Paraphrased reuse is not detected, so these counts are a lower bound.',
  '- Dropped thinking cannot be checked this way at all.',
  '- One prune per session, at the first crossing of the trigger; repeated prunes over a long session are not simulated.', '')
fs.writeFileSync(`${base}.md`, md.join('\n'))
console.log(`${rows.length} sessions -> ${base}.md`)
