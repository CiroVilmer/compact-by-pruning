// What the person is told after a prune, as pure functions: the text of the report, the state of
// the prompt cache read from the end of the transcript, and what a rewrite of that cache costs.
// No engine calls here, so it runs under plain Node in the tests.

/** How long the prompt cache holds what was written to it, counted from each request. */
export type CacheTtl = '5m' | '1h'
/** The last request of the main conversation: when it was sent and what lifetime its cache has. */
export type LastRequest = { at: number; ttl?: CacheTtl }

const TTL_MS: Record<CacheTtl, number> = { '5m': 300_000, '1h': 3_600_000 }
/** Price of a token written to the cache, in uncached input tokens: the public multipliers. */
const WRITE: Record<CacheTtl, number> = { '5m': 1.25, '1h': 2 }
/** Price of a token read from the cache. */
const READ = 0.1
/** After a prune, a context at this share of the window or more has little left to give. */
const NEARLY_FULL = 0.8

/**
 * Finds the last request of the main conversation in the end of a transcript, which is one JSON
 * row per line. The first line may be cut in the middle and is skipped like any unreadable row.
 * A request that only read from the cache says nothing of its lifetime: the last write does.
 */
export function lastRequest(tail: string): LastRequest | undefined {
  let found: LastRequest | undefined
  let ttl: CacheTtl | undefined
  for (const line of tail.split('\n')) {
    if (!line.startsWith('{')) continue
    let r: { type?: unknown; isSidechain?: unknown; timestamp?: unknown; message?: { model?: unknown; usage?: { cache_creation?: Record<string, unknown> } } }
    try {
      r = JSON.parse(line)
    } catch {
      continue
    }
    const usage = r.message?.usage
    if (r.type !== 'assistant' || r.isSidechain || !usage || r.message?.model === '<synthetic>' || typeof r.timestamp !== 'string') continue
    const at = Date.parse(r.timestamp)
    if (!Number.isFinite(at)) continue
    const written = usage.cache_creation ?? {}
    if (Number(written.ephemeral_1h_input_tokens) > 0) ttl = '1h'
    else if (Number(written.ephemeral_5m_input_tokens) > 0) ttl = '5m'
    found = { at, ...(ttl ? { ttl } : {}) }
  }
  return found
}

/** Whether the cache still holds the conversation; undefined when that cannot be told. */
export function cacheOf(last: LastRequest | undefined, now: number): 'warm' | 'cold' | undefined {
  if (!last?.ttl) return undefined
  return now - last.at > TTL_MS[last.ttl] ? 'cold' : 'warm'
}

/**
 * The later calls a prune on a warm cache needs before it has paid for itself. Unpruned, the
 * next call would have read the whole context from the cache; pruned, it writes what is left.
 * Each later call then reads that many tokens fewer. Measured on real prunes: 36, 83 and 129
 * calls where this gives 39, 88 and 135.
 */
export function paybackCalls(before: number, after: number, ttl: CacheTtl): number | undefined {
  const freed = before - after
  if (freed <= 0) return undefined
  return Math.max(0, Math.round((WRITE[ttl] * after - READ * before) / (READ * freed)))
}

/** A token count as a person reads it: 850, 3K, 974K, 1.25M. */
export function tokens(n: number): string {
  if (n >= 999_500) return `${(n / 1e6).toFixed(2)}M`
  return n >= 1000 ? `${Math.round(n / 1000)}K` : String(Math.round(n))
}

export type ReportInput = {
  /** The context before the prune, in tokens; absent when the engine could not say. */
  before?: number
  /** The model's context window, in tokens. */
  window?: number
  /** What was cut, by kind, in estimated tokens; `items` when the kind is counted. */
  cut: readonly { what: string; tokens: number; items?: number }[]
  /** Images removed from tool results: counted, not sized. */
  images: number
  /** Tool searches whose loaded tools the prune unloaded. */
  toolSearches: number
  /** Skill bodies, background reports and messages typed mid-turn that were carried across. */
  carried: number
  cache?: 'warm' | 'cold'
  ttl?: CacheTtl
  /** Where the full texts were saved. */
  folder?: string
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/**
 * The report of a prune: a headline for the toast and the lines that stay in the transcript.
 * Only what is true of this prune gets a line.
 */
export function buildReport(input: ReportInput): { headline: string; text: string; freed: number; after?: number } {
  const freed = input.cut.reduce((sum, c) => sum + c.tokens, 0)
  const after = input.before === undefined ? undefined : Math.max(0, input.before - freed)
  const headline = input.before === undefined || after === undefined
    ? `about ${tokens(freed)} tokens freed`
    : `${tokens(input.before)} → ${tokens(after)} tokens (−${Math.round((freed / input.before) * 100)}%)`

  const lines: string[] = []
  const cut = [...input.cut].filter((c) => c.tokens > 0).sort((a, b) => b.tokens - a.tokens).map((c) => `${c.what} ${tokens(c.tokens)}${c.items ? ` (${c.items})` : ''}`)
  if (input.images) cut.push(plural(input.images, 'image', 'images'))
  if (cut.length) lines.push(`cut    ${cut.join(' · ')}`)
  lines.push(`kept   ${['prompts and replies untouched', input.carried ? `${plural(input.carried, 'skill or background report', 'skills and background reports')} carried across` : ''].filter(Boolean).join(' · ')}`)
  const redo = [input.toolSearches ? `${plural(input.toolSearches, 'tool search', 'tool searches')} to run again` : '', input.images ? `${plural(input.images, 'image', 'images')} to read again` : ''].filter(Boolean)
  if (redo.length) lines.push(`redo   ${redo.join(' · ')}`)
  if (input.before !== undefined && after !== undefined) {
    if (input.cache === 'cold') lines.push('cost   the cache had expired: this prune cost nothing extra')
    else if (input.cache === 'warm' && input.ttl) {
      const calls = paybackCalls(input.before, after, input.ttl)
      const pause = input.ttl === '1h' ? "an hour's pause" : "five minutes' pause"
      if (calls !== undefined) lines.push(`cost   the cache was warm: it pays back after about ${calls} calls (free after ${pause})`)
    }
    if (input.window && after / input.window >= NEARLY_FULL) lines.push(`floor  still at ${Math.round((after / input.window) * 100)}% of the window after pruning: a handoff to a new session frees more`)
  }
  if (input.folder) lines.push(`saved  full texts under ${input.folder}`)
  return { headline, text: [`compact-by-pruning · ${headline}`, ...lines.map((l) => `  ${l}`)].join('\n'), freed, ...(after === undefined ? {} : { after }) }
}
