// Hindsight check: after a simulated prune, did the agent go on to use content that the prune
// removed, without fetching it again first?
//
// The signal is exact reuse of distinctive lines. A line that only existed in dropped content and
// later shows up in the assistant's own output (an Edit's old_string, a command, prose), before
// anything put it back in context, means the agent was relying on what the prune took away.
// Paraphrased reuse is invisible to this check, so it undercounts.

const LINE_MIN = 30
const LINE_MAX = 200
const MAX_KEYS = 800

/** Distinctive, normalised lines of a text. Read results carry line-number prefixes; drop them. */
export function keysOf(text) {
  if (!text) return []
  const out = new Set()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*\d+(\t|→)/, '').replace(/\s+/g, ' ').trim()
    if (line.length < LINE_MIN || line.length > LINE_MAX) continue
    if (!/[A-Za-z]{3}/.test(line)) continue
    out.add(line)
  }
  if (out.size <= MAX_KEYS) return [...out]
  const all = [...out]
  const step = all.length / MAX_KEYS
  return Array.from({ length: MAX_KEYS }, (_, k) => all[Math.floor(k * step)])
}

/** The strings a tool call puts in context as assistant output. */
export function inputStrings(e) {
  return Object.values(e.input ?? {}).filter((v) => typeof v === 'string').join('\n')
}

/**
 * @returns {Map<object, {hits: number, kinds: Set<string>, firstTurn: number|null, refetched: boolean}>}
 * keyed by decision, for every dropped call.
 */
export function evaluate(session, cut, horizon, decisions) {
  const kept = new Set()
  for (const d of decisions) {
    const e = d.e
    if (e.kind === 'user' || e.kind === 'asst') for (const k of keysOf(e.text)) kept.add(k)
    else if (e.kind === 'call') {
      if (d.action !== 'drop_call') for (const k of keysOf(inputStrings(e))) kept.add(k)
      if (d.action === 'keep') for (const k of keysOf(e.resultText)) kept.add(k)
    }
  }
  const dropped = decisions.filter((d) => d.e.kind === 'call' && d.action !== 'keep')
  const owner = new Map()
  const spread = new Map()
  const report = new Map()
  for (const d of dropped) {
    report.set(d, { hits: 0, lines: [], kinds: new Set(), firstTurn: null, refetched: false })
    const texts = d.action === 'drop_call' ? [inputStrings(d.e), d.e.resultText] : [d.e.resultText]
    for (const k of new Set(texts.flatMap(keysOf))) {
      if (kept.has(k)) continue
      spread.set(k, (spread.get(k) ?? 0) + 1)
      if (!owner.has(k)) owner.set(k, d)
    }
  }
  // A line found in many dropped items is boilerplate, not evidence about any one of them.
  for (const [k, n] of spread) if (n > 3) owner.delete(k)

  const byFile = new Map()
  for (const d of dropped) if (d.e.file) byFile.set(d.e.file, [...(byFile.get(d.e.file) ?? []), d])
  const available = new Set()
  const turnAtCut = cut.at > 0 ? session.events[cut.at - 1].turn : 0
  for (let i = cut.at; i < horizon; i++) {
    const e = session.events[i]
    if (e.kind === 'user') {
      for (const k of keysOf(e.text)) available.add(k)
    } else if (e.kind === 'asst' || e.kind === 'call') {
      const text = e.kind === 'asst' ? e.text : inputStrings(e)
      for (const k of keysOf(text)) {
        const d = owner.get(k)
        if (d && !available.has(k)) {
          const r = report.get(d)
          r.hits++
          r.lines.push(k)
          r.kinds.add(e.kind === 'asst' ? 'prose' : e.name === 'Edit' ? 'edit' : 'tool-input')
          r.firstTurn ??= e.turn - turnAtCut
        }
        available.add(k)
      }
      if (e.kind === 'call') {
        if (e.name === 'Read' && e.file) for (const d of byFile.get(e.file) ?? []) if (!report.get(d).hits) report.get(d).refetched = true
        for (const k of keysOf(e.resultText)) available.add(k)
      }
    }
  }
  return report
}

/** Two or more reused lines is counted as a real need; one is reported as weak evidence. */
export const isNeeded = (r) => r.hits >= 2
