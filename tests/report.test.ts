// Run: node --test tests/report.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildReport, cacheOf, lastRequest, paybackCalls, tokens } from '../plugin/src/report.ts'
import type { ReportInput } from '../plugin/src/report.ts'

const row = (o: Record<string, unknown>) => JSON.stringify(o)
const answer = (ts: string, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  row({ type: 'assistant', timestamp: ts, message: { id: `m-${ts}`, model: 'claude', usage }, ...extra })

test('token counts are written short', () => {
  assert.deepEqual([tokens(850), tokens(2735), tokens(974_236), tokens(1_250_000)], ['850', '3K', '974K', '1.25M'])
})

test('the last request of the main conversation is found in the end of a transcript', () => {
  const tail = [
    '"cut in the middle of a row"}',
    answer('2026-01-01T10:00:00.000Z', { cache_read_input_tokens: 10, cache_creation_input_tokens: 5, cache_creation: { ephemeral_1h_input_tokens: 5 } }),
    row({ type: 'user', timestamp: '2026-01-01T10:00:05.000Z', message: { content: 'next' } }),
    answer('2026-01-01T10:20:00.000Z', { cache_read_input_tokens: 15, cache_creation_input_tokens: 0 }),
    answer('2026-01-01T10:25:00.000Z', { cache_creation_input_tokens: 9, cache_creation: { ephemeral_5m_input_tokens: 9 } }, { isSidechain: true }),
    row({ type: 'assistant', timestamp: '2026-01-01T10:26:00.000Z', message: { id: 's', model: '<synthetic>', usage: {} } }),
    '',
  ].join('\n')
  const last = lastRequest(tail)
  assert.equal(last?.at, Date.parse('2026-01-01T10:20:00.000Z'), 'not a subagent row, not a rebuilt one')
  assert.equal(last?.ttl, '1h', 'a request that only read keeps the lifetime of the last write')
  assert.equal(lastRequest('{"type":"user"}\n'), undefined)
})

test('a cache is warm until its lifetime has passed since the last request', () => {
  const at = Date.parse('2026-01-01T10:00:00.000Z')
  assert.equal(cacheOf({ at, ttl: '1h' }, at + 59 * 60_000), 'warm')
  assert.equal(cacheOf({ at, ttl: '1h' }, at + 61 * 60_000), 'cold')
  assert.equal(cacheOf({ at, ttl: '5m' }, at + 6 * 60_000), 'cold')
  assert.equal(cacheOf({ at }, at + 60_000), undefined, 'no lifetime known: nothing is claimed')
  assert.equal(cacheOf(undefined, at), undefined)
})

test('the calls a warm prune needs to pay for its rewrite follow from what it frees', () => {
  // Measured on real prunes of one session with the one-hour cache: 36, 83 and 129 calls.
  assert.equal(paybackCalls(977_791, 661_406, '1h'), 39)
  assert.equal(paybackCalls(842_382, 693_846, '1h'), 88)
  assert.equal(paybackCalls(974_236, 855_038, '1h'), 135)
  assert.equal(paybackCalls(842_382, 693_846, '5m'), 53, 'the five-minute cache is cheaper to write')
  assert.equal(paybackCalls(100, 100, '1h'), undefined)
})

const input: ReportInput = {
  before: 974_236,
  window: 1_000_000,
  cut: [
    { what: 'thinking', tokens: 59_312 },
    { what: 'results', tokens: 2_735, items: 12 },
    { what: 'notices', tokens: 13_567, items: 7 },
    { what: 'briefs and messages', tokens: 22_425, items: 10 },
    { what: 'file bodies', tokens: 0, items: 0 },
    { what: 'images', tokens: 0, items: 7 },
  ],
  images: 7,
  toolSearches: 1,
  carried: 6,
  cache: 'warm',
  ttl: '1h',
  folder: '/t/abc/pruned',
}

test('the report opens with the size before and after', () => {
  const r = buildReport(input)
  assert.equal(r.headline, '974K → 876K tokens (−10%)')
  assert.equal(r.after, 974_236 - 98_039)
  assert.equal(r.text.split('\n')[0], 'compact-by-pruning · 974K → 876K tokens (−10%)')
})

test('what was cut is listed largest first, with how many items, and nothing that was not cut', () => {
  const cut = buildReport(input).text.split('\n').find((l) => l.trimStart().startsWith('cut'))!
  assert.equal(cut, '  cut    thinking 59K · briefs and messages 22K (10) · notices 14K (7) · results 3K (12)')
  assert.ok(!cut.includes('file bodies') && !cut.includes('images'), 'nothing that weighed nothing')
  const sized = buildReport({ ...input, cut: [...input.cut.slice(0, 5), { what: 'images', tokens: 9_800, items: 7 }] })
  assert.match(sized.text.split('\n')[1]!, /notices 14K \(7\) · images 10K \(7\) · results 3K \(12\)$/)
  assert.equal(sized.freed, 98_039 + 9_800, 'images count in what was freed')
})

test('the report says what was carried, what has to be done again and where the full texts are', () => {
  const lines = buildReport(input).text.split('\n')
  assert.ok(lines.includes('  kept   prompts and replies untouched · 6 skills and background reports carried across'))
  assert.ok(lines.includes('  redo   1 tool search to run again · 7 images to read again'))
  assert.ok(lines.includes('  saved  full texts under /t/abc/pruned'))
  const quiet = buildReport({ ...input, images: 0, toolSearches: 0, carried: 0, folder: undefined }).text
  assert.ok(!quiet.includes('redo') && !quiet.includes('saved'))
  assert.ok(quiet.includes('  kept   prompts and replies untouched\n'))
})

test('the cost line tells a warm cache from an expired one, and is left out when neither is known', () => {
  const line = (r: { text: string }) => r.text.split('\n').find((l) => l.trimStart().startsWith('cost'))
  assert.equal(line(buildReport(input)), "  cost   the cache was warm: it pays back after about 169 calls (free after an hour's pause)")
  assert.equal(line(buildReport({ ...input, ttl: '5m' })), "  cost   the cache was warm: it pays back after about 102 calls (free after five minutes' pause)")
  assert.equal(line(buildReport({ ...input, cache: 'cold' })), '  cost   the cache had expired: this prune cost nothing extra')
  assert.equal(line(buildReport({ ...input, cache: undefined })), undefined)
})

test('a context still nearly full after the prune gets a line saying so', () => {
  const floor = (r: { text: string }) => r.text.split('\n').find((l) => l.trimStart().startsWith('floor'))
  assert.equal(floor(buildReport(input)), '  floor  still at 88% of the window after pruning: a handoff to a new session frees more')
  assert.equal(floor(buildReport({ ...input, before: 700_000 })), undefined)
  assert.equal(floor(buildReport({ ...input, window: undefined })), undefined)
})

test('without the size before, the report gives what was freed and claims nothing else', () => {
  const r = buildReport({ ...input, before: undefined })
  assert.equal(r.headline, 'about 98K tokens freed')
  assert.equal(r.after, undefined)
  assert.ok(!r.text.includes('cost') && !r.text.includes('floor'))
})
