// Simulates one prune of a session at the trigger and scores it with hindsight, under three
// judges for the items the rules leave undecided:
//   rules  - keep them all (what the deterministic layers achieve alone)
//   mask   - drop them all (plain observation masking: the ceiling on savings, the floor on safety)
//   oracle - drop only those never reused afterwards (what a perfect judge would achieve)
import { evaluate, isNeeded } from './hindsight.mjs'
import { DEFAULTS, calibrate, findCut, horizonOf, plan } from './policy.mjs'

function summarize(decisions, report, cut) {
  const byLayer = {}
  let saved = 0
  for (const d of decisions) {
    const l = (byLayer[d.layer] ??= { items: 0, dropped: 0, saved: 0, needed: 0, weak: 0, refetched: 0 })
    l.items++
    if (d.action === 'keep') continue
    l.dropped++
    l.saved += d.saved
    saved += d.saved
    const r = report.get(d)
    if (!r) continue
    if (isNeeded(r)) l.needed++
    else if (r.hits === 1) l.weak++
    if (r.refetched) l.refetched++
  }
  for (const l of Object.values(byLayer)) l.saved = Math.round(l.saved)
  return { saved: Math.round(saved), reduction: saved / cut.ctx, byLayer }
}

/** @returns null when the session never reaches the trigger before its first compaction. */
export function simulate(session, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  const cut = findCut(session, o.trigger, o.sustain)
  if (!cut) return null
  const horizon = horizonOf(session, cut)
  const calibration = calibrate(session, cut)
  const R = calibration.charsPerToken
  const run = (judge) => {
    const { decisions } = plan(session, cut, R, o, judge)
    const report = evaluate(session, cut, horizon, decisions)
    return { decisions, report, summary: summarize(decisions, report, cut) }
  }
  const mask = run(() => 'drop')
  const reused = new Set()
  for (const d of mask.decisions) if (d.layer === 'judge' && (mask.report.get(d)?.hits ?? 0) >= 1) reused.add(d.e.id)
  const rules = run(() => 'keep')
  const oracle = run((e) => (reused.has(e.id) ? 'keep' : 'drop'))
  const after = session.events.slice(cut.at, horizon)
  return {
    cut,
    calibration,
    stepsAfter: session.steps.filter((s) => s.at >= cut.at && s.at < horizon).length,
    turnsAfter: after.length ? after[after.length - 1].turn - (cut.at ? session.events[cut.at - 1].turn : 0) : 0,
    results: { rules: rules.summary, mask: mask.summary, oracle: oracle.summary },
    detail: { rules, mask, oracle },
    /** Scores one more judge on the same cut. */
    runWith: (judge) => run(judge),
  }
}
