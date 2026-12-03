// The hooks module against a stand-in for the engine: what a person is shown after a prune.
// Run: node --import ./tests/resolve-ts.mjs --test tests/hook.test.ts
// The stand-in answers the calls the hook makes with the shapes the engine's types give; it
// cannot show that the engine behaves so. e2e/run.sh does that, on the seated plugin.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { register } from '../plugin/hooks/register.ts'

type Hook = (...args: unknown[]) => Promise<Record<string, unknown>>
let hook: Hook
let caught: Hook
register(((_event: string, h: Hook) => {
  hook = h
  return { catch: (c: Hook) => { caught = c } }
}) as never)

const big = (tag: string) => Array.from({ length: 80 }, (_, k) => `${tag} line ${k} with enough text to be a real line`).join('\n')
const call = (id: string, tool: string, input: Record<string, unknown>) => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool, input }], handle: `c-${id}` })
const result = (id: string, text: string) => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false }], handle: `r-${id}` })
const said = (role: string, text: string) => ({ role, text, toolUses: [], handle: `h-${text}` })
const messages = [
  said('user', 'q'), call('a', 'Bash', { command: 'ls' }), result('a', big('out')),
  call('g', 'Agent', { prompt: big('brief') }), result('g', 'done'),
  ...Array.from({ length: 6 }, (_, k) => said(k % 2 ? 'assistant' : 'user', `recent ${k}`)),
]
const lastCall = (minutesAgo: number, now: number) => `${JSON.stringify({ type: 'assistant', timestamp: new Date(now - minutesAgo * 60_000).toISOString(), message: { id: 'm', model: 'claude', usage: { cache_creation_input_tokens: 9, cache_creation: { ephemeral_1h_input_tokens: 9 } } } })}\n`

/** A session as the hook sees it: its settings, its size, its transcript, and what it was shown. */
function engine(o: { env?: Record<string, string>; tokens?: number; minutesIdle?: number; watched?: boolean; api?: unknown[] } = {}) {
  const now = Date.parse('2026-01-01T12:00:00.000Z')
  const shown = { toasts: [] as string[], rows: [] as string[], debug: [] as string[], later: [] as (() => void)[], written: [] as string[], files: new Map<string, string>() }
  const env: Record<string, string> = { COMPACT_BY_PRUNING: 'on', COMPACT_BY_PRUNING_KEEP_MESSAGES: '6', COMPACT_BY_PRUNING_PROTECT_CHARS: '0', ...o.env }
  const tail = lastCall(o.minutesIdle ?? 10, now)
  const $ = {
    env: { get: async (name: string) => env[name] },
    session: {
      messages: async () => o.api ?? [],
      info: async () => ({ transcriptPath: '/t/session.jsonl' }),
      usage: async () => ({ startedAt: 0, context: { tokens: o.tokens ?? 20_000, window: 200_000 }, rateLimits: [] }),
      surfaces: async () => (o.watched ? ['terminal'] : []),
    },
    fs: {
      write: async (path: string, text: string) => { shown.written.push(path); shown.files.set(path, text) },
      stat: async () => ({ size: tail.length }),
      read: async () => tail,
    },
    clock: { now: async () => now, after: (_ms: number, fn: () => void) => { shown.later.push(fn); return { cancel() {} } } },
    ui: {
      toast: (text: string) => { shown.toasts.push(text) },
      log: (text: string, options?: { to?: string }) => { (options?.to === 'debug' ? shown.debug : shown.rows).push(text) },
    },
  }
  return { $, shown }
}
const next = Object.assign(async () => ({ messages: [] }), { error: undefined })

test('a prune leaves a report row, a one-line toast, and hands the sizes back', async () => {
  const { $, shown } = engine()
  const out = await hook($, { trigger: 'manual', messages }, next)
  assert.equal(shown.toasts.length, 1)
  assert.match(shown.toasts[0]!, /^compact-by-pruning: 20K → \d+K tokens \(−\d+%\)$/)
  assert.equal(shown.rows.length, 1, 'with nobody watching the report is written at once')
  const report = shown.rows[0]!.split('\n')
  assert.match(report[0]!, /^compact-by-pruning · 20K → \d+K tokens/)
  assert.ok(report.some((l) => /^  cut    tool results \dK \(1\) · briefs and messages \dK \(1\)$/.test(l)), report.join('|'))
  assert.ok(report.includes('  kept   prompts and replies untouched'))
  assert.ok(report.some((l) => /^  cost   the cache was warm: it pays back after about \d+ calls \(free after an hour's pause\)$/.test(l)))
  assert.ok(report.includes('  saved  full texts under /t/session/pruned'))
  assert.equal(out.tokensBefore, 20_000)
  assert.ok((out.tokensAfter as number) < 20_000 && (out.tokensAfter as number) > 15_000)
  assert.equal((out.messages as unknown[]).length, messages.length)
  assert.equal(shown.written.length, 3, 'the result and the brief were saved first, then the report')
})

test('the report is also saved next to the full texts, with the counts behind it', async () => {
  const { $, shown } = engine()
  await hook($, { trigger: 'manual', messages }, next)
  const path = shown.written.at(-1)!
  assert.equal(path, '/t/session/pruned/prune-2026-01-01T12-00-00.txt', 'a row on the screen is not in the transcript file')
  const text = shown.files.get(path)!
  assert.ok(text.startsWith(shown.rows[0]!))
  assert.equal(JSON.parse(text.split('\n').at(-1)!).resultsShortened, 1)
})

test('thinking is sized from the request, and an old notice inside a result is shortened with the others', async () => {
  const notice = `<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>a9</task-id>\n<summary>Agent \"Audit\" finished</summary>\n<result>${big('audit')}</result>\n</task-notification>\n</system-reminder>`
  const api = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x'.repeat(900 + 7000) }, { type: 'tool_use', id: 'a', name: 'Bash', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: `${big('out')}\n\n${notice}` }] },
  ]
  const { $, shown } = engine({ api })
  const out = await hook($, { trigger: 'manual', messages }, next)
  const cut = shown.rows[0]!.split('\n').find((l) => l.trimStart().startsWith('cut'))!
  assert.match(cut, /thinking 2K/, 'a signature of 7,900 characters is 2,000 tokens of thinking')
  assert.match(cut, /notices \dK \(1\)/)
  const result = (out.messages as { toolResults?: { tool_use_id: string; text: string }[] }[]).flatMap((m) => m.toolResults ?? []).find((r) => r.tool_use_id === 'a')!
  assert.match(result.text, /\n\n<system-reminder>\n\[SYSTEM NOTIFICATION - NOT USER INPUT\]\n\[compact-by-pruning: a background task reported here/)
  assert.ok(shown.written.includes('/t/session/pruned/a.carried-0.txt'), 'its full text was saved first')
})

test('where someone is watching, the report is written after the compaction, not during it', async () => {
  const { $, shown } = engine({ watched: true })
  await hook($, { trigger: 'manual', messages }, next)
  assert.equal(shown.rows.length, 0)
  assert.equal(shown.later.length, 1)
  shown.later[0]!()
  assert.match(shown.rows[0]!, /^compact-by-pruning · /)
})

test('after a pause longer than the cache lives, the report says the prune cost nothing extra', async () => {
  const { $, shown } = engine({ minutesIdle: 90 })
  await hook($, { trigger: 'manual', messages }, next)
  assert.ok(shown.rows[0]!.split('\n').includes('  cost   the cache had expired: this prune cost nothing extra'))
})

test('a prune under the floor is refused with the figures it would have freed', async () => {
  const { $, shown } = engine({ tokens: 900_000 })
  const out = await hook($, { trigger: 'manual', messages }, next)
  assert.match(out.skip as string, /^compact-by-pruning: pruning would free about 0% of the context \(\dK of 900K tokens\), under the 10% floor; nothing was changed\. A handoff to a new session frees more\.$/)
  assert.deepEqual([shown.toasts.length, shown.rows.length], [0, 0])
})

test('a hook that failed says why', async () => {
  const { $ } = engine()
  const out = await caught($, { trigger: 'manual', messages }, Object.assign(async () => ({}), { error: { kind: 'throw', message: 'boom', budget: 1 } }))
  assert.equal(out.skip, 'compact-by-pruning failed (boom); nothing was changed')
})
