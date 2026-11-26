// compact-by-pruning: answers a compaction with the same conversation, pruned instead of summarised.
// The pruning rules live in ../src/prune.ts; this file is only the engine side.
//
// Off unless COMPACT_BY_PRUNING=on is in the session's environment: seated for a whole machine, it
// must change nothing in a session that did not ask for it.
import type { Register, SessionMessage } from 'claude-code'
import { DEFAULTS, applyPrune, planPrune, readRequest } from '../src/prune.js'
import type { ApiMessage, Message, Request } from '../src/prune.js'
import { buildReport, cacheOf, lastRequest, tokens } from '../src/report.js'
import type { LastRequest } from '../src/report.js'

/**
 * Below this estimated share of the context, a prune is not worth it: every prune rewrites the
 * prompt cache and costs the model all the thinking it had kept, so it should be rare and large.
 * The estimate counts what is shortened, the thinking that is dropped and the images removed.
 */
const MIN_REDUCTION = 0.1
/** Characters per token of tool output: 2.2 in the bench, 2.23 to 2.33 on the real prunes. */
const CHARS_PER_TOKEN = 2.2
/** Characters per token of notices, briefs, messages and documents, which are prose: 2.5 to 2.8 on the real prunes. */
const TEXT_CHARS_PER_TOKEN = 2.5
/**
 * Characters of a thinking block's signature per token it costs in context: 4.35, 4.45 and 4.53
 * on the three real sessions measured. Thinking was 13 to 16% of their context, and an estimate
 * without it once came within a point of refusing a prune that freed 28%.
 */
const SIGNATURE_CHARS_PER_TOKEN = 4.45
const SAVE_BATCH = 16
/**
 * How much of the end of the transcript is read to find the last request and the lifetime of
 * its cache. A row can be large (a tool result, a written file), so this is generous; a single
 * read may not pass 4 MiB.
 */
const TAIL_BYTES = 1_048_576
/**
 * How long after the compaction the report is written to the transcript, where someone is
 * watching: a row written while the compaction runs lands above it, with the conversation the
 * compaction replaced.
 */
const REPORT_DELAY_MS = 1_500

export const register: Register = (on) => {
  on('session.compact', async ($, e, next) => {
    let enabled: string | undefined
    try {
      enabled = await $.env.get('COMPACT_BY_PRUNING')
    } catch {
      enabled = undefined
    }
    if (enabled !== 'on') return next(e)
    // A summary computed ahead of time would be installed in this hook's place later.
    if (e.trigger === 'precompute') return { skip: 'compact-by-pruning prunes when the compaction happens' }

    // Overrides for tests on short sessions, where the default windows protect everything.
    const number = async (read: () => Promise<string | undefined>, fallback: number): Promise<number> => {
      try {
        const value = Number(await read())
        return Number.isFinite(value) && value >= 0 ? value : fallback
      } catch {
        return fallback
      }
    }
    const word = async (read: () => Promise<string | undefined>): Promise<string | undefined> => {
      try {
        return await read()
      } catch {
        return undefined
      }
    }
    const options = {
      ...DEFAULTS,
      keepNewestMessages: await number(() => $.env.get('COMPACT_BY_PRUNING_KEEP_MESSAGES'), DEFAULTS.keepNewestMessages),
      protectToolOutputChars: await number(() => $.env.get('COMPACT_BY_PRUNING_PROTECT_CHARS'), DEFAULTS.protectToolOutputChars),
      minDropChars: await number(() => $.env.get('COMPACT_BY_PRUNING_MIN_CHARS'), DEFAULTS.minDropChars),
      calls: (await word(() => $.env.get('COMPACT_BY_PRUNING_CALLS'))) === 'pair' ? ('pair' as const) : DEFAULTS.calls,
      // File bodies stay whole unless the session asks: `prose`, or `prose-small` for small documents only.
      writeBodies: await (async () => {
        const asked = await word(() => $.env.get('COMPACT_BY_PRUNING_WRITE_BODIES'))
        return asked === 'prose' || asked === 'prose-small' ? asked : DEFAULTS.writeBodies
      })(),
      keepNewestBodyMessages: await number(() => $.env.get('COMPACT_BY_PRUNING_KEEP_BODY_MESSAGES'), DEFAULTS.keepNewestBodyMessages),
    }
    const floor = await number(() => $.env.get('COMPACT_BY_PRUNING_MIN_REDUCTION'), MIN_REDUCTION)
    const imageLossAllowed = (await word(() => $.env.get('COMPACT_BY_PRUNING_ALLOW_IMAGE_LOSS'))) === 'on'
    const injectedLossAllowed = (await word(() => $.env.get('COMPACT_BY_PRUNING_ALLOW_INJECTED_LOSS'))) === 'on'

    const messages = e.messages as unknown as Message[]
    // The rows carry no injected text (a skill's body, a background report, a message typed
    // mid-turn) and do not say which calls were made together. The request does.
    let request: Request | undefined
    try {
      const api = await $.session.messages({ as: 'api', ...(e.agentId ? { agentId: e.agentId } : {}) })
      request = Array.isArray(api) ? readRequest(api as unknown as ApiMessage[], messages) : undefined
    } catch {
      request = undefined
    }
    if (!request && e.trigger !== 'auto' && !injectedLossAllowed) {
      return { skip: 'compact-by-pruning: the request could not be read, so loaded skills and messages typed mid-turn would be lost; nothing was changed. Set COMPACT_BY_PRUNING_ALLOW_INJECTED_LOSS=on to prune without them.' }
    }
    const plan = planPrune(messages, options)

    // Full texts go to disk first; what could not be saved is not shortened.
    const saved = new Map<string, string>()
    let folder: string | undefined
    let transcript: string | undefined
    try {
      transcript = (await $.session.info()).transcriptPath
      folder = `${transcript.replace(/\.jsonl$/, '')}/pruned`
    } catch {
      folder = undefined
    }
    if (folder) {
      const todo = [
        ...[...plan.truncations.values()].map((t) => ({ key: t.tool_use_id, text: t.text })),
        ...plan.notices.values(),
        ...plan.briefs.values(),
        ...plan.messages.values(),
        ...plan.bodies.values(),
      ]
      for (let i = 0; i < todo.length; i += SAVE_BATCH) {
        await Promise.all(todo.slice(i, i + SAVE_BATCH).map(async (t) => {
          const path = `${folder}/${t.key}.txt`
          try {
            await $.fs.write(path, t.text)
            saved.set(t.key, path)
          } catch {
            // Left unsaved: applyPrune keeps it whole unless it is a file on disk.
          }
        }))
      }
    }

    const pruned = applyPrune(messages, plan, saved, options, request)
    const s = pruned.stats
    let before: number | undefined
    let window: number | undefined
    try {
      const { context } = await $.session.usage()
      before = context.tokens
      window = context.window
    } catch {
      before = undefined
    }
    // Whether the prompt cache still held the conversation: a prune rewrites it, which costs
    // nothing extra once it has expired. Read from the last request the transcript records; a
    // subagent's own compaction is not judged by the main conversation's requests.
    let last: LastRequest | undefined
    let now: number | undefined
    if (transcript && !e.agentId) {
      try {
        const { size } = await $.fs.stat(transcript)
        const tail = await $.fs.read(transcript, { offset: Math.max(0, size - TAIL_BYTES), length: TAIL_BYTES })
        last = typeof tail === 'string' ? lastRequest(tail) : undefined
        now = await $.clock.now()
      } catch {
        last = undefined
      }
    }
    const thinking = Math.round((request?.thinkingChars ?? 0) / SIGNATURE_CHARS_PER_TOKEN)
    const prose = (chars: number): number => Math.round(chars / TEXT_CHARS_PER_TOKEN)
    // Only what is true of this prune: what went, what has to be done again, what was kept.
    const report = buildReport({
      ...(before === undefined ? {} : { before }),
      ...(window === undefined ? {} : { window }),
      cut: [
        { what: 'thinking', tokens: thinking },
        { what: 'tool results', tokens: Math.round(s.charsRemoved / CHARS_PER_TOKEN), items: s.resultsShortened },
        { what: 'notices', tokens: prose(s.noticeCharsRemoved), items: s.noticesShortened },
        { what: 'briefs and messages', tokens: prose(s.briefCharsRemoved + s.messageCharsRemoved), items: s.briefsShortened + s.messagesShortened },
        { what: 'file bodies', tokens: prose(s.bodyCharsRemoved), items: s.bodiesShortened },
        { what: 'images', tokens: s.imageTokensRemoved, items: s.imagesRemoved },
      ],
      images: s.imagesRemoved,
      toolSearches: s.toolSearchesCleared,
      carried: s.injectedKept,
      ...(now === undefined || !last ? {} : { cache: cacheOf(last, now), ttl: last.ttl }),
      ...(folder && saved.size ? { folder } : {}),
    })
    const freed = report.freed
    const share = before ? freed / before : undefined
    const counts = JSON.stringify({ trigger: e.trigger, agentId: e.agentId ?? null, tail: plan.tail, before: before ?? null, freed, thinking, cache: now === undefined ? null : cacheOf(last, now) ?? null, request: request ? { injectedLeft: request.left, calls: request.batchOf.size } : null, ...s })
    $.ui.log(`compact-by-pruning: ${counts}`, { to: 'debug' })

    // A rebuilt tool result is text only, and every tool result has to be rebuilt. Images in the
    // newest messages are the ones still in use, so a prune someone asked for stops instead.
    if (s.imagesRemovedInTail > 0 && e.trigger !== 'auto' && !imageLossAllowed) {
      return { skip: `compact-by-pruning: the newest messages hold ${s.imagesRemovedInTail} image results that a prune cannot keep; nothing was changed. Prune later, or set COMPACT_BY_PRUNING_ALLOW_IMAGE_LOSS=on to drop them.` }
    }

    if (share !== undefined && share < floor) {
      const why = `compact-by-pruning: pruning would free about ${Math.round(share * 100)}% of the context (${tokens(freed)} of ${tokens(before ?? 0)} tokens), under the ${Math.round(floor * 100)}% floor`
      // At the context limit something has to give; anywhere else nothing is changed.
      if (e.trigger === 'auto') {
        $.ui.toast(`${why}: the built-in summary runs instead`, { timeoutMs: 15_000 })
        return next(e)
      }
      return { skip: `${why}; nothing was changed. A handoff to a new session frees more.` }
    }
    const lost = request ? '' : 'loaded skills and background reports were lost: the request could not be read'
    $.ui.toast(`compact-by-pruning: ${[report.headline, lost].filter(Boolean).join(' · ')}`, { timeoutMs: 15_000 })
    // The full report is a row on the screen, which the model is not sent.
    const text = lost ? [report.text, `  lost   ${lost}`].join('\n') : report.text
    // That row is not in the transcript file, so the report is saved with the full texts too,
    // followed by the counts behind it.
    if (folder) {
      try {
        const stamp = new Date(now ?? (await $.clock.now())).toISOString().slice(0, 19).replace(/:/g, '-')
        await $.fs.write(`${folder}/prune-${stamp}.txt`, [text, '', counts].join('\n'))
      } catch {
        // The report is on the screen and in the debug log all the same.
      }
    }
    let watched = false
    try {
      watched = (await $.session.surfaces()).length > 0
    } catch {
      watched = false
    }
    if (watched) $.clock.after(REPORT_DELAY_MS, () => $.ui.log(text))
    else $.ui.log(text)
    return {
      messages: pruned.messages as unknown as SessionMessage[],
      // For the hooks above this one. The engine's own record of the compaction keeps its own
      // figures whatever is handed back here, as an end-to-end run showed.
      ...(before !== undefined && report.after !== undefined ? { tokensBefore: before, tokensAfter: report.after } : {}),
    }
    // A hook that fails is skipped and the built-in summary would run unannounced.
  }).catch(($, e, next) => {
    if (e.trigger === 'auto') return next(e)
    const why = next.error?.kind === 'timeout' ? 'it ran out of time' : next.error?.message
    return { skip: `compact-by-pruning failed${why ? ` (${String(why).slice(0, 200)})` : ''}; nothing was changed` }
  })
}
