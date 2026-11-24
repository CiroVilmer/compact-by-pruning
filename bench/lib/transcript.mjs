// Loads a Claude Code session transcript (JSONL) into an ordered list of context items.
//
// One API call is stored as several lines that share `message.id` (one per content block),
// and resumed sessions repeat lines, so lines are de-duplicated by `uuid` and usage is read
// once per message id.
import fs from 'node:fs'
import readline from 'node:readline'

const blocksOf = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [])
const textOfResult = (c) =>
  typeof c === 'string' ? c : (c ?? []).map((x) => (x.type === 'text' ? x.text : '')).join('\n')

/** Characters of visible assistant output assumed per output token, to estimate hidden thinking. */
export const OUTPUT_CHARS_PER_TOKEN = 3

/**
 * For a message whose usage does not report its thinking: the share of "billed output minus
 * visible output" that the thinking costs once it is back in context. Measured by the spike of
 * 2026-11-19: dropping the thinking of five turns removed 5,140 tokens where that difference
 * said 11,689. It corrects the estimate, not thinking itself.
 */
export const THINKING_RETAINED = 0.44

/**
 * For a message whose usage reports its thinking (`output_tokens_details.thinking_tokens`): what
 * one of those tokens costs back in context. Fitted on the first real prune, 165 steps of one
 * Fable 5.2 session: 1.03 (docs/evaluations/2026-11-19-first-real-prune.md). Kept thinking is
 * sent back whole, so 1 is also what the API documents.
 */
export const THINKING_REPORTED_WEIGHT = 1

/**
 * @returns {Promise<{file: string, events: object[], steps: {at: number, ctx: number, msgId: string}[]}>}
 * events: `user` (text, meta), `asst` (text), `thinking` (tokens, estimated), `call` (tool use with
 * its result attached), `compaction`. Every event has `i` (position), `turn` (count of real user
 * prompts so far) and `step` (count of API calls so far). steps: one per API call, `at` = index of its first event, `ctx` = the
 * context size the API reported for that call.
 */
export async function loadSession(file) {
  const seen = new Set()
  const events = []
  const steps = []
  const calls = new Map()
  const byMsg = new Map()
  let turn = 0
  let step = 0
  const push = (e) => {
    e.i = events.length
    e.turn = turn
    e.step = step
    events.push(e)
    return e
  }
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    if (j.uuid) {
      if (seen.has(j.uuid)) continue
      seen.add(j.uuid)
    }
    if (j.isCompactSummary || j.subtype === 'compact_boundary') {
      push({ kind: 'compaction', chars: 0 })
      continue
    }
    if (j.type === 'user') {
      for (const b of blocksOf(j.message?.content)) {
        if (b.type === 'text') {
          // Injected reminders, notifications and command wrappers are user-role text too.
          const meta = !!j.isMeta || /^\s*</.test(b.text)
          if (!meta) turn++
          push({ kind: 'user', meta, text: b.text, chars: b.text.length })
        } else if (b.type === 'tool_result') {
          const c = calls.get(b.tool_use_id)
          if (!c) continue
          c.resultText = textOfResult(b.content)
          c.resultChars = c.resultText.length
          c.isError = !!b.is_error
          c.resultAt = events.length
          c.images = Array.isArray(b.content) ? b.content.filter((x) => x.type === 'image').length : 0
        }
      }
    } else if (j.type === 'assistant' && j.message) {
      const id = j.message.id ?? j.uuid
      let m = byMsg.get(id)
      if (!m) {
        step++
        m = { out: 0, visChars: 0, reported: null, thinking: push({ kind: 'thinking', tokens: 0, chars: 0 }) }
        byMsg.set(id, m)
        const u = j.message.usage ?? {}
        const ctx = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
        if (ctx) steps.push({ at: m.thinking.i, ctx, msgId: id })
      }
      m.out = Math.max(m.out, j.message.usage?.output_tokens ?? 0)
      const reported = j.message.usage?.output_tokens_details?.thinking_tokens
      if (typeof reported === 'number') m.reported = Math.max(m.reported ?? 0, reported)
      for (const b of blocksOf(j.message.content)) {
        if (b.type === 'text') {
          m.visChars += b.text.length
          push({ kind: 'asst', text: b.text, chars: b.text.length })
        } else if (b.type === 'tool_use') {
          const inputText = JSON.stringify(b.input ?? {})
          m.visChars += inputText.length
          calls.set(b.id, push({
            kind: 'call',
            id: b.id,
            name: b.name,
            input: b.input ?? {},
            inputChars: inputText.length,
            file: typeof b.input?.file_path === 'string' ? b.input.file_path : undefined,
            cmd: typeof b.input?.command === 'string' ? b.input.command : '',
            partial: b.input?.offset != null || b.input?.limit != null,
            resultText: '',
            resultChars: 0,
            resultAt: null,
            isError: false,
            images: 0,
          }))
        }
      }
    }
  }
  // Thinking is not stored in clear text. Newer transcripts report its size; for the rest it is
  // estimated as the output the message was billed for minus the output that is visible.
  for (const m of byMsg.values()) {
    m.thinking.tokens = m.reported != null
      ? Math.round(m.reported * THINKING_REPORTED_WEIGHT)
      : Math.max(0, Math.round((m.out - m.visChars / OUTPUT_CHARS_PER_TOKEN) * THINKING_RETAINED))
    m.thinking.exact = m.reported != null
  }
  return { file, events, steps }
}
