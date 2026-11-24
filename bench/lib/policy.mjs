// The pruning policy under test: pins, deterministic rules, and a pluggable judge for the rest.
// Pure functions over a loaded session; nothing here talks to a model.

export const DEFAULTS = {
  /** Context size (tokens) at which a prune is simulated. */
  trigger: 300_000,
  /** Newest tool output (tokens) that is never touched. */
  protectTailTokens: 40_000,
  /** Items from this many newest API calls are never touched. */
  protectSteps: 10,
  /** Thinking is kept for this many newest API calls. */
  thinkingKeepSteps: 10,
  /** The trigger must hold for this many API calls in a row: single calls report spikes. */
  sustain: 3,
  /** Results and tool inputs below this size are not worth deciding on. */
  minDropChars: 1500,
  /** What a dropped result leaves behind: a short head plus a restore note. */
  noteChars: 400,
  /** What a dropped call leaves behind: one ledger line. */
  ledgerLineChars: 120,
}

const normCmd = (c) => c.replace(/\s+/g, ' ').replace(/\d+/g, '#').slice(0, 160)

/** First step of a sustained run at or above `trigger` with no compaction before it, or null. */
export function findCut(session, trigger, sustain = DEFAULTS.sustain) {
  for (let s = 0; s + sustain <= session.steps.length; s++) {
    const step = session.steps[s]
    if (session.steps.slice(s, s + sustain).some((x) => x.ctx < trigger)) continue
    for (let i = 0; i < step.at; i++) if (session.events[i].kind === 'compaction') return null
    return { step: s, at: step.at, ctx: step.ctx }
  }
  return null
}

/** Where the hindsight window ends: the next compaction after the cut, or the end. */
export function horizonOf(session, cut) {
  for (let i = cut.at; i < session.events.length; i++) if (session.events[i].kind === 'compaction') return i
  return session.events.length
}

/**
 * Characters per token for this session's visible content, fitted so that visible content plus
 * estimated thinking plus the starting context add up to the context the API reported at the cut.
 */
export function calibrate(session, cut) {
  let vis = 0
  let thinking = 0
  for (let i = 0; i < cut.at; i++) {
    const e = session.events[i]
    if (e.kind === 'thinking') thinking += e.tokens
    else if (e.kind === 'call') vis += e.inputChars + (e.resultAt != null && e.resultAt <= cut.at ? e.resultChars : 0)
    else vis += e.chars ?? 0
  }
  const start = session.steps[0]?.ctx ?? 0
  const room = cut.ctx - start - thinking
  const fitted = room > 0 ? vis / room : 3
  return { charsPerToken: Math.min(4.5, Math.max(2, fitted)), fitted, thinking, start, visibleChars: vis }
}

/**
 * Decides every item that is in context at the cut.
 * @param judge (callEvent) => 'keep' | 'drop', asked only about what the rules leave undecided.
 * @returns {{decisions: {e: object, action: 'keep'|'drop'|'drop_result'|'drop_call', layer: string, saved: number}[]}}
 */
export function plan(session, cut, R, opts, judge) {
  const o = { ...DEFAULTS, ...opts }
  const before = session.events.slice(0, cut.at)
  const stepAtCut = session.events[cut.at]?.step ?? (before.length ? before[before.length - 1].step + 1 : 0)
  const arrived = (e) => e.resultAt != null && e.resultAt <= cut.at

  const tail = new Set()
  let acc = 0
  for (let k = before.length - 1; k >= 0 && acc < o.protectTailTokens; k--) {
    const e = before[k]
    if (e.kind === 'call' && arrived(e)) {
      acc += e.resultChars / R
      tail.add(e.i)
    }
  }
  const lastTouch = new Map()
  const lastRun = new Map()
  for (const e of before) {
    if (e.kind !== 'call') continue
    // Only a full re-read or a full rewrite supersedes an earlier read. After an Edit most of
    // the file is unchanged and the agent keeps working from the old read (bench run rules-v0:
    // 3 of 17 reads dropped as "edited later" were reused), so that case goes to the judge.
    if (e.file && (e.name === 'Write' || (e.name === 'Read' && !e.partial))) lastTouch.set(e.file, e.i)
    if (e.cmd) lastRun.set(normCmd(e.cmd), e.i)
  }

  const dropResult = (e) => Math.max(0, e.resultChars - o.noteChars) / R
  const dropCall = (e) => Math.max(0, e.inputChars + e.resultChars - o.ledgerLineChars) / R
  const decisions = []
  for (const e of before) {
    const d = (action, layer, saved = 0) => decisions.push({ e, action, layer, saved })
    if (e.kind === 'user' || e.kind === 'asst') d('keep', 'pin:text')
    else if (e.kind === 'thinking') {
      if (e.tokens > 0 && e.step <= stepAtCut - o.thinkingKeepSteps) d('drop', 'rule:old-thinking', e.tokens)
      else d('keep', 'pin:recent-thinking')
    } else if (e.kind === 'call') {
      if (!arrived(e)) d('keep', 'pin:in-flight')
      else if (tail.has(e.i) || e.step > stepAtCut - o.protectSteps) d('keep', 'pin:recent')
      else if (e.name === 'Agent' || e.name === 'Task') d('keep', 'pin:subagent-report')
      else if (e.name === 'Write' && e.inputChars >= o.minDropChars) d('drop_call', 'rule:write-body', dropCall(e))
      else if (e.resultChars < o.minDropChars && e.inputChars < o.minDropChars) d('keep', 'small')
      else if (e.name === 'Read' && e.file && lastTouch.get(e.file) > e.i) d('drop_result', 'rule:stale-read', dropResult(e))
      else if (e.cmd && lastRun.get(normCmd(e.cmd)) > e.i && e.resultChars >= o.minDropChars) d('drop_result', 'rule:rerun', dropResult(e))
      else if (judge(e) === 'drop') {
        const bigInput = e.inputChars >= o.minDropChars
        d(bigInput ? 'drop_call' : 'drop_result', 'judge', bigInput ? dropCall(e) : dropResult(e))
      } else d('keep', 'judge')
    }
  }
  return { decisions }
}
