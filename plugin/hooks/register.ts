// compact-by-pruning: answers a compaction with the same conversation, pruned instead of summarised.
// The pruning rules live in ../src/prune.ts; this file is only the engine side.
//
// Off unless COMPACT_BY_PRUNING=on is in the session's environment: seated for a whole machine, it
// must change nothing in a session that did not ask for it.
import type { Register, SessionMessage } from 'claude-code'
import { DEFAULTS, applyPrune, planPrune, readRequest } from '../src/prune.js'
import type { ApiMessage, Message, Request } from '../src/prune.js'

/**
 * Below this estimated share of the context, a prune is not worth it: every prune rewrites the
 * prompt cache and costs the model all the thinking it had kept, so it should be rare and large.
 * The estimate counts what is shortened and the thinking that is dropped. Images are not sized.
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
    try {
      const { transcriptPath } = await $.session.info()
      folder = `${transcriptPath.replace(/\.jsonl$/, '')}/pruned`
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
    try {
      before = (await $.session.usage()).context.tokens
    } catch {
      before = undefined
    }
    const thinking = Math.round((request?.thinkingChars ?? 0) / SIGNATURE_CHARS_PER_TOKEN)
    const freed = Math.round(s.charsRemoved / CHARS_PER_TOKEN + s.textCharsRemoved / TEXT_CHARS_PER_TOKEN) + thinking
    const share = before ? freed / before : undefined
    const toSubagents = s.briefsShortened + s.messagesShortened
    const also = [
      s.noticesShortened ? `${s.noticesShortened} background notices` : '',
      toSubagents ? `${toSubagents} briefs and messages to subagents` : '',
      s.bodiesShortened ? `${s.bodiesShortened} bodies of written documents` : '',
    ].filter(Boolean)
    // Only what is true of this prune: what went, what has to be done again, what was kept.
    const summary = [
      `about ${freed.toLocaleString('en')} tokens freed`,
      `${[`${s.resultsShortened} tool results`, ...also].join(', ')} shortened`,
      `thinking dropped from ${s.thinkingRowsDropped} steps`,
      s.imagesRemoved ? `${s.imagesRemoved} images removed` : '',
      s.toolSearchesCleared ? `${s.toolSearchesCleared} tool searches to run again` : '',
      !request ? 'loaded skills and background reports lost' : s.injectedKept ? `${s.injectedKept} skills and reports kept` : '',
    ].filter(Boolean).join(', ') + '. Prompts and replies untouched.'
    $.ui.log(`compact-by-pruning: ${JSON.stringify({ trigger: e.trigger, agentId: e.agentId ?? null, tail: plan.tail, before: before ?? null, freed, thinking, request: request ? { injectedLeft: request.left, calls: request.batchOf.size } : null, ...s })}`, { to: 'debug' })

    // A rebuilt tool result is text only, and every tool result has to be rebuilt. Images in the
    // newest messages are the ones still in use, so a prune someone asked for stops instead.
    if (s.imagesRemovedInTail > 0 && e.trigger !== 'auto' && !imageLossAllowed) {
      return { skip: `compact-by-pruning: the newest messages hold ${s.imagesRemovedInTail} image results that a prune cannot keep; nothing was changed. Prune later, or set COMPACT_BY_PRUNING_ALLOW_IMAGE_LOSS=on to drop them.` }
    }

    if (share !== undefined && share < floor) {
      const why = `compact-by-pruning: pruning would free about ${Math.round(share * 100)}% of the context`
      // At the context limit something has to give; anywhere else nothing is changed.
      if (e.trigger === 'auto') {
        $.ui.toast(`${why}, not enough at the limit: the built-in summary runs instead`, { timeoutMs: 15_000 })
        return next(e)
      }
      return { skip: `${why}; nothing was changed. A handoff to a new session frees more.` }
    }
    $.ui.toast(`compact-by-pruning: ${summary}`, { timeoutMs: 15_000 })
    return { messages: pruned.messages as unknown as SessionMessage[] }
    // A hook that fails is skipped and the built-in summary would run unannounced.
  }).catch(($, e, next) => (e.trigger === 'auto' ? next(e) : { skip: 'compact-by-pruning failed; nothing was changed' }))
}
