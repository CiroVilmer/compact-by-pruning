// Throwaway spike. Question: when a mod answers `session.compact` with its own message list, does
// an assistant message handed back without the engine's `handle` lose its thinking, and does the
// API accept the conversation afterwards?
//
// Nothing is summarised: every message comes back with the same text and tool blocks.
// THINKING_DROP_MODE picks what is rebuilt: `control` nothing (every handle kept), `drop` all
// but the newest two messages, `drop-all` every assistant message.
import type { Register, SessionMessage } from 'claude-code'

/** Messages at the end of the conversation that keep their handle in `drop` mode. */
const KEEP_NEWEST = 2

export const register: Register = (on) => {
  on('session.start', ($, e, next) => {
    $.ui.log('thinking-drop-spike: loaded', { to: 'debug' })
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    // Inert unless a run asks for it: seated on a machine, the spike must not change what
    // /compact or an overflow compaction does in any other session.
    let asked: string | undefined
    try {
      asked = await $.env.get('THINKING_DROP_MODE')
    } catch {
      asked = undefined
    }
    if (!asked) return next(e)
    const notes: string[] = []
    // Every step beside the answer itself is optional: a failure here must not skip the hook.
    const attempt = async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await fn()
      } catch (error) {
        notes.push(`${label} failed: ${String(error).slice(0, 120)}`)
        return undefined
      }
    }
    const mode = asked
    const usage = await attempt('usage', () => $.session.usage())
    const cut = e.messages.length - (mode === 'drop-all' ? 0 : KEEP_NEWEST)
    let rebuilt = 0
    const messages: SessionMessage[] = e.messages.map((m, i) => {
      if (!mode.startsWith('drop') || i >= cut || m.role !== 'assistant') return m
      rebuilt++
      const copy: SessionMessage = { role: m.role, text: m.text, toolUses: m.toolUses }
      if (m.toolResults) copy.toolResults = m.toolResults
      return copy
    })
    const report = {
      mode,
      trigger: e.trigger,
      messages: e.messages.length,
      assistantMessages: e.messages.filter((m) => m.role === 'assistant').length,
      withHandle: e.messages.filter((m) => m.handle).length,
      rebuilt,
      tokensBefore: usage?.context.tokens ?? null,
      notes,
    }
    await attempt('write', () => $.fs.write('thinking-drop-report.json', JSON.stringify(report, null, 1)))
    $.ui.log(`thinking-drop-spike: ${JSON.stringify({ ...report, notes })}`, { to: 'debug' })
    return { messages }
    // A hook that fails is otherwise skipped and the built-in summary runs in its place.
  }).catch(() => ({ skip: 'thinking-drop-spike failed: nothing was compacted' }))
}
