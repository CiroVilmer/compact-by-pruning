// Run: node --test tests/prune.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULTS, IMAGE_TOKENS_UNSIZED, applyPrune, planPrune, readRequest, shortened } from '../plugin/src/prune.ts'
import type { ApiMessage, Message, Options } from '../plugin/src/prune.ts'

const big = (tag: string) => Array.from({ length: 80 }, (_, k) => `${tag} line ${k} with enough text to be a real line`).join('\n')
const user = (text: string): Message => ({ role: 'user', text, toolUses: [], handle: `h-${text}` })
const say = (text: string): Message => ({ role: 'assistant', text, toolUses: [], handle: `h-${text}` })
const thinking = (n: number): Message => ({ role: 'assistant', text: '', toolUses: [], handle: `think-${n}` })
const call = (id: string, tool: string, input: Record<string, unknown>): Message => ({
  role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool, input }], handle: `call-${id}`,
})
const result = (id: string, text: string, isError = false): Message => ({
  role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError }], handle: `res-${id}`,
})
/** A tail of small recent messages, so everything before it is old. */
const tail = (n: number): Message[] => Array.from({ length: n }, (_, k) => (k % 2 ? say(`recent answer ${k}`) : user(`recent prompt ${k}`)))
const opts: Options = { ...DEFAULTS, keepNewestMessages: 6, protectToolOutputChars: 0 }
const prune = (messages: Message[], saved: [string, string][] = [], o: Options = opts) => applyPrune(messages, planPrune(messages, o), new Map(saved), o)
/** What a pruned list reads as, one word per row: enough to see the order of calls and results. */
const shape = (list: Message[]) => list.map((m) => (m.toolUses.length ? `call:${m.toolUses.map((t) => t.tool_use_id).join('+')}` : m.toolResults?.length ? `result:${m.toolResults.map((r) => r.tool_use_id).join('+')}` : m.text ? `${m.role}:${m.text}` : 'thinking'))

test('user and assistant text is never changed, removed or reordered', () => {
  const messages = [user('fix the parser'), thinking(1), say('I will read it'), call('t1', 'Read', { file_path: 'a.ts' }), result('t1', big('a')), say('done reading'), ...tail(6)]
  const { messages: out } = prune(messages)
  const texts = (list: Message[]) => list.filter((m) => m.text).map((m) => `${m.role}:${m.text}`)
  assert.deepEqual(texts(out), texts(messages))
})

test('thinking-only rows are dropped and assistant rows come back without a handle', () => {
  const messages = [user('q'), thinking(1), thinking(2), say('answer'), ...tail(6)]
  const { messages: out, stats } = prune(messages)
  assert.equal(stats.thinkingRowsDropped, 2)
  assert.equal(out.length, messages.length - 2)
  const rebuilt = out.find((m) => m.text === 'answer')!
  assert.equal(rebuilt.handle, undefined)
  assert.equal(stats.rebuilt, 4, 'the old answer and the three of the tail')
})

test('the prompts of the protected tail are handed back as the very same objects', () => {
  const recent = tail(6)
  const messages = [user('q'), thinking(1), say('answer'), ...recent]
  const { messages: out } = prune(messages)
  recent.filter((m) => m.role === 'user').forEach((m) => assert.ok(out.includes(m)))
  assert.deepEqual(shape(out).slice(-6), shape(recent))
})

test('the tail never starts inside an assistant run', () => {
  const messages = [user('q'), say('one'), say('two'), say('three'), say('four')]
  const plan = planPrune(messages, { ...opts, keepNewestMessages: 2 })
  assert.equal(plan.tail, 0)
})

test('an old large result is shortened on both sides of the call and points at the file', () => {
  const messages = [user('q'), call('t1', 'Read', { file_path: 'src/a.ts' }), result('t1', big('a')), say('ok'), ...tail(6)]
  const { messages: out, stats } = prune(messages)
  const res = out.find((m) => m.toolResults?.[0]?.tool_use_id === 't1')!
  assert.equal(stats.resultsShortened, 1)
  assert.ok(res.toolResults![0]!.text.startsWith(big('a').slice(0, 300)))
  assert.match(res.toolResults![0]!.text, /not the whole output/)
  assert.match(res.toolResults![0]!.text, /Read src\/a\.ts again/)
  assert.equal(res.handle, undefined)
  assert.ok(res.toolResults![0]!.text.length < 800)
  assert.ok(stats.charsRemoved > big('a').length - 800)
})

test('output that is not a file is shortened only when it was saved', () => {
  const messages = [user('q'), call('t1', 'Bash', { command: 'npm test' }), result('t1', big('test')), say('ok'), ...tail(6)]
  const unsaved = prune(messages)
  assert.equal(unsaved.stats.resultsShortened, 0)
  assert.equal(unsaved.stats.resultsKeptUnsaved, 1)
  assert.equal(unsaved.messages.find((m) => m.toolResults)!.toolResults![0]!.text, big('test'))
  const saved = prune(messages, [['t1', '/drawer/t1.txt']])
  assert.equal(saved.stats.resultsShortened, 1)
  assert.match(saved.messages.find((m) => m.toolResults)!.toolResults![0]!.text, /saved at \/drawer\/t1\.txt/)
})

test('small results, errors and subagent reports stay whole', () => {
  const messages = [
    user('q'),
    call('small', 'Read', { file_path: 'tiny.ts' }), result('small', 'short file'),
    call('err', 'Bash', { command: 'npm test' }), result('err', big('failure'), true),
    call('agent', 'Agent', { prompt: 'do it' }), result('agent', big('report')),
    say('ok'), ...tail(6),
  ]
  const { stats, messages: out } = prune(messages, [['err', '/d/err.txt'], ['agent', '/d/agent.txt']])
  assert.equal(stats.resultsShortened, 0)
  for (const id of ['small', 'err', 'agent']) {
    const before = messages.find((m) => m.toolResults?.[0]?.tool_use_id === id)!.toolResults![0]!
    const after = out.find((m) => m.toolResults?.[0]?.tool_use_id === id)!.toolResults![0]!
    assert.equal(after.text, before.text, `${id} result keeps its whole text`)
    assert.equal(after.isError, before.isError)
  }
})

test('a call and its result are always on the same side of the tail', () => {
  const side = (list: Message[]) => {
    const calls = new Map<string, boolean>()
    const results = new Map<string, boolean>()
    for (const m of list) {
      for (const t of m.toolUses) calls.set(t.tool_use_id, m.handle !== undefined)
      for (const r of m.toolResults ?? []) results.set(r.tool_use_id, m.handle !== undefined)
    }
    for (const [id, kept] of calls) assert.equal(results.get(id), kept, `${id}: call and result differ`)
  }
  const turn = (n: number): Message[] => [user(`prompt ${n}`), thinking(n), call(`a${n}`, 'Read', { file_path: `a${n}.ts` }), result(`a${n}`, 'short'), call(`b${n}`, 'Bash', { command: 'ls' }), result(`b${n}`, big(`b${n}`)), say(`answer ${n}`)]
  const messages = [...turn(1), ...turn(2), ...turn(3)]
  for (let keep = 1; keep <= messages.length; keep++) {
    const o = { ...opts, keepNewestMessages: keep }
    const plan = planPrune(messages, o)
    const { messages: out } = applyPrune(messages, plan, new Map([...plan.truncations.keys()].map((id) => [id, `/d/${id}`])), o)
    side(out)
    const before = out.slice(0, out.length - (messages.length - plan.tail))
    assert.ok(before.every((m) => !(m.toolResults?.length) || m.handle === undefined), 'no result row before the tail keeps its handle')
  }
})

test('the tail can start in the middle of a long turn, right after tool results', () => {
  const messages = [user('one long task'), call('t1', 'Read', { file_path: 'a.ts' }), result('t1', big('a')), call('t2', 'Read', { file_path: 'b.ts' }), result('t2', big('b')), call('t3', 'Bash', { command: 'ls' }), result('t3', 'x'), say('done')]
  const plan = planPrune(messages, { ...opts, keepNewestMessages: 4 })
  assert.equal(plan.tail, 3, 'starts at the call after the first result, not at the prompt')
  assert.deepEqual([...plan.truncations.keys()], ['t1'])
})

test('a result row handed over twice is sent once', () => {
  const messages = [user('q'), call('t1', 'Read', { file_path: 'a.ts' }), result('t1', 'short'), result('t1', 'short'), say('ok'), ...tail(6)]
  const { messages: out, stats } = prune(messages)
  assert.equal(out.filter((m) => m.toolResults?.[0]?.tool_use_id === 't1').length, 1)
  assert.equal(stats.duplicatesDropped, 1)
})

test('the newest tool output is protected by size, wherever the tail starts', () => {
  const messages = [user('q'), call('old', 'Read', { file_path: 'old.ts' }), result('old', big('old')), call('new', 'Read', { file_path: 'new.ts' }), result('new', big('new')), say('ok'), ...tail(6)]
  const { stats, messages: out } = prune(messages, [], { ...opts, protectToolOutputChars: 1000 })
  assert.equal(stats.resultsShortened, 1)
  assert.equal(out.find((m) => m.toolResults?.[0]?.tool_use_id === 'new')!.toolResults![0]!.text, big('new'))
})

test('a call whose result sits in the protected tail is left alone', () => {
  const messages = [user('q'), call('t1', 'Read', { file_path: 'a.ts' }), user('interrupt'), result('t1', big('a')), say('ok'), user('next')]
  const plan = planPrune(messages, { ...opts, keepNewestMessages: 3 })
  assert.equal(plan.truncations.size, 0)
  assert.equal(plan.tail, 0, 'the tail moves back past the pending call')
})

test('duplicate assistant rows handed over after an earlier pruned compaction are removed', () => {
  const messages = [
    user('q'),
    thinking(1), thinking(1),
    call('t1', 'Read', { file_path: 'a.ts' }), call('t1', 'Read', { file_path: 'a.ts' }),
    result('t1', 'short'),
    say('answer'), say('answer'),
    ...tail(6),
  ]
  const { messages: out, stats } = prune(messages)
  assert.equal(stats.duplicatesDropped, 2)
  const ids = out.flatMap((m) => (m.role === 'assistant' ? m.toolUses.map((t) => t.tool_use_id) : []))
  assert.deepEqual(ids, ['t1'], 'no tool call is sent twice')
  assert.equal(out.filter((m) => m.text === 'answer').length, 1)
})

test('the same answer given in two different turns is not treated as a duplicate', () => {
  const messages = [user('q1'), say('yes'), user('q2'), say('yes'), ...tail(6)]
  const { messages: out, stats } = prune(messages)
  assert.equal(stats.duplicatesDropped, 0)
  assert.equal(out.filter((m) => m.text === 'yes').length, 2)
})

test('every tool result still has its call, and every call its result', () => {
  const messages = [
    user('q'),
    call('t1', 'Read', { file_path: 'a.ts' }), result('t1', big('a')),
    call('t2', 'Bash', { command: 'ls' }), result('t2', big('listing')),
    say('ok'), ...tail(6),
  ]
  const { messages: out } = prune(messages, [['t2', '/d/t2.txt']])
  const calls = out.flatMap((m) => m.toolUses.map((t) => t.tool_use_id))
  const results = out.flatMap((m) => (m.toolResults ?? []).map((r) => r.tool_use_id))
  assert.deepEqual(calls.sort(), results.sort())
})

test('a note is never longer than what it replaces', () => {
  const t = { tool_use_id: 'x', tool: 'Bash', text: 'a'.repeat(350) }
  assert.ok(shortened(t, '/d/x.txt', 300).length > t.text.length)
  const messages = [user('q'), call('x', 'Bash', { command: 'c' }), result('x', t.text), say('ok'), ...tail(6)]
  const { stats } = prune(messages, [['x', '/d/x.txt']], { ...opts, minDropChars: 100 })
  assert.equal(stats.resultsShortened, 0)
})

test('no tool call or tool result row keeps its handle, in the tail either', () => {
  const messages = [user('old'), call('t1', 'Read', { file_path: 'a.ts' }), result('t1', big('a')), say('ok'), user('new'), thinking(9), call('t2', 'Read', { file_path: 'b.ts' }), result('t2', big('b')), say('done')]
  const o = { ...opts, keepNewestMessages: 5 }
  const plan = planPrune(messages, o)
  assert.equal(plan.tail, 4)
  const { messages: out } = applyPrune(messages, plan, new Map(), o)
  for (const m of out) if (m.toolUses.length || m.toolResults?.length) assert.equal(m.handle, undefined)
  assert.equal(out.find((m) => m.toolResults?.[0]?.tool_use_id === 't2')!.toolResults![0]!.text, big('b'), 'a tail result is rebuilt whole')
  assert.ok(out.includes(messages[4]!), 'the tail prompt keeps its handle')
})

test('no thinking row is handed back, in the newest messages either', () => {
  // A thinking block is bound to everything sent before it. Once an older message is rebuilt,
  // every block after it fails the API's prefix check: a 400 error on some models, stale
  // reasoning on the rest. Anthropic's rule for a client that cuts older turns is to remove the
  // thinking of the turns it keeps.
  const messages = [user('old'), thinking(0), say('old answer'), user('new'), thinking(1), call('t1', 'Bash', { command: 'ls' }), result('t1', 'x'), thinking(2), say('done'), user('last'), thinking(3), say('plain')]
  const o = { ...opts, keepNewestMessages: 9 }
  const { messages: out, stats } = applyPrune(messages, planPrune(messages, o), new Map(), o)
  assert.deepEqual(shape(out), ['user:old', 'assistant:old answer', 'user:new', 'call:t1', 'result:t1', 'assistant:done', 'user:last', 'assistant:plain'])
  assert.equal(stats.thinkingRowsDropped, 4)
})

test('an image in a tool result is replaced by a note, and counted', () => {
  const image: Message = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'p', text: '', isError: false, result: { type: 'image', file: {} } }], handle: 'res-p' }
  const shot: Message = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 's', text: 'page title: Home', isError: false, result: [{ type: 'text' }, { type: 'image' }] }], handle: 'res-s' }
  const messages = [user('old'), call('p', 'Read', { file_path: 'plot.png' }), image, say('seen'), user('new'), call('s', 'mcp__browser__screenshot', {}), shot, say('done')]
  const o = { ...opts, keepNewestMessages: 4 }
  const { messages: out, stats } = applyPrune(messages, planPrune(messages, o), new Map(), o)
  const text = (id: string) => out.find((m) => m.toolResults?.[0]?.tool_use_id === id)!.toolResults![0]!.text
  assert.match(text('p'), /held an image/)
  assert.match(text('p'), /Read plot.png again/)
  assert.ok(text('s').startsWith('page title: Home'), 'the text of a result with an image stays')
  assert.match(text('s'), /cannot be shown again/)
  assert.equal(stats.imagesRemoved, 2)
  assert.equal(stats.imagesRemovedInTail, 1)
})

test('a removed image is sized from its dimensions, and by a typical figure when it has none', () => {
  const sized: Message = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'p', text: '', isError: false, result: { type: 'image', file: { dimensions: { originalWidth: 3000, originalHeight: 2000, displayWidth: 1500, displayHeight: 1000 } } } }], handle: 'res-p' }
  const bare: Message = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 's', text: 'page title: Home', isError: false, result: [{ type: 'text' }, { type: 'image' }] }], handle: 'res-s' }
  const one = [user('old'), call('p', 'Read', { file_path: 'plot.png' }), sized, say('seen'), ...tail(6)]
  const two = [user('old'), call('s', 'mcp__browser__screenshot', {}), bare, say('seen'), ...tail(6)]
  // An image costs about its displayed width times height over 750, in tokens.
  assert.equal(applyPrune(one, planPrune(one, opts), new Map(), opts).stats.imageTokensRemoved, 2000)
  assert.equal(applyPrune(two, planPrune(two, opts), new Map(), opts).stats.imageTokensRemoved, IMAGE_TOKENS_UNSIZED)
})

test('each call of a parallel batch is followed at once by its own result', () => {
  // The engine hands some parallel batches over as call, call, call, result, result, result. Sent
  // back in that order each rebuilt row is its own message, and every call but the last gets
  // "[Tool result missing due to internal error]" in place of its result.
  const messages = [user('q'), call('a', 'Bash', { command: 'git status' }), call('b', 'Grep', { pattern: 'x' }), call('c', 'Skill', { skill: 's' }), result('a', 'clean'), result('b', 'two hits'), result('c', 'Launching skill: s'), say('ok'), ...tail(6)]
  const { messages: out, stats } = prune(messages)
  assert.deepEqual(shape(out).slice(0, 8), ['user:q', 'call:a', 'result:a', 'call:b', 'result:b', 'call:c', 'result:c', 'assistant:ok'])
  assert.equal(stats.duplicatesDropped, 0, 'a result moved next to its call is not a duplicate')
  assert.equal(out.find((m) => m.toolResults?.[0]?.tool_use_id === 'b')!.toolResults![0]!.text, 'two hits')
})

test('a parallel batch in the protected tail is paired the same way', () => {
  const messages = [user('old'), say('old answer'), user('new'), thinking(1), call('a', 'Read', { file_path: 'a.ts' }), call('b', 'Read', { file_path: 'b.ts' }), result('a', 'file a'), result('b', 'file b'), say('done')]
  const o = { ...opts, keepNewestMessages: 7 }
  const { messages: out } = applyPrune(messages, planPrune(messages, o), new Map(), o)
  assert.deepEqual(shape(out), ['user:old', 'assistant:old answer', 'user:new', 'call:a', 'result:a', 'call:b', 'result:b', 'assistant:done'])
})

test('text that came on a result row is kept once when its results move', () => {
  const noted: Message = { role: 'user', text: 'the linter also ran', toolUses: [], toolResults: [{ tool_use_id: 'a', text: 'ok a', isError: false }, { tool_use_id: 'b', text: 'ok b', isError: false }], handle: 'res-ab' }
  const messages = [user('q'), call('a', 'Bash', { command: 'one' }), call('b', 'Bash', { command: 'two' }), noted, say('ok'), ...tail(6)]
  const { messages: out } = prune(messages)
  assert.deepEqual(shape(out).slice(1, 5), ['call:a', 'result:a', 'call:b', 'result:b'])
  assert.deepEqual(out.filter((m) => m.text === 'the linter also ran').map((m) => m.toolResults![0]!.tool_use_id), ['b'], 'the text rides with the last result of its row')
})

test('a ToolSearch result is not called an image: its note names the tools and says to search again', () => {
  // Its content is a reference that loads a tool, with no text. A rebuilt result cannot carry
  // it, so the tools are unloaded; calling that an image leaves the agent with a wrong picture.
  const found: Message = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 's', text: '', isError: false, result: { matches: ['WebFetch', 'WebSearch'], query: 'select:WebFetch,WebSearch' } }], handle: 'res-s' }
  const messages = [user('q'), call('s', 'ToolSearch', { query: 'select:WebFetch,WebSearch' }), found, say('ok'), user('new'), say('done')]
  const o = { ...opts, keepNewestMessages: 2 }
  const { messages: out, stats } = applyPrune(messages, planPrune(messages, o), new Map(), o)
  const text = out.find((m) => m.toolResults?.[0]?.tool_use_id === 's')!.toolResults![0]!.text
  assert.doesNotMatch(text, /image/)
  assert.match(text, /WebFetch, WebSearch/)
  assert.match(text, /ToolSearch again/)
  assert.equal(stats.imagesRemoved, 0)
  assert.equal(stats.toolSearchesCleared, 1)
})

test('a ToolSearch result in the newest messages does not count as an image there', () => {
  const found: Message = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 's', text: '', isError: false, result: { matches: ['Monitor'] } }], handle: 'res-s' }
  const messages = [user('old'), say('old answer'), user('new'), call('s', 'ToolSearch', { query: 'select:Monitor' }), found, say('done')]
  const o = { ...opts, keepNewestMessages: 4 }
  const { stats } = applyPrune(messages, planPrune(messages, o), new Map(), o)
  assert.equal(stats.imagesRemovedInTail, 0, 'a prune asked for by hand is not refused over it')
})

// What the engine injects next to tool results, as the request carries it. The hook is handed
// rows without any of it; `$.session.messages({ as: 'api' })` is where it can be read.
const SKILL = 'Base directory for this skill: C:/Users/me/.claude/skills/stop-slop\n\n# Stop Slop\n\nCut filler phrases.'
const REPORT = '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>a1</task-id>\n<result>The build finished with two warnings.</result>\n</task-notification>\n</system-reminder>'
const MIDTURN = '<system-reminder>\nThe user sent a new message while you were working:\nAlso update the changelog.\n\nThis is how Claude Code surfaces messages the user sends mid-turn.\n</system-reminder>'
const LISTING = '<system-reminder>\nThe following deferred tools are now available via ToolSearch.\nmcp__x__y\n</system-reminder>'
const HOOK = '<system-reminder>\nPostToolUse:Write hook additional context: no issues found.\n</system-reminder>'
const apiUse = (id: string, name: string) => ({ type: 'tool_use', id, name, input: {} })
const apiResult = (id: string, content: string) => ({ type: 'tool_result', tool_use_id: id, content })
const apiText = (text: string) => ({ type: 'text', text })

test('a skill body is found in the request and tied to the last result before it', () => {
  // The body after the first prompt is one the engine keeps by itself, with the prompt.
  const api: ApiMessage[] = [
    { role: 'user', content: [apiText(LISTING), apiText('<command-name>/stop-slop</command-name>'), apiText(SKILL)] },
    { role: 'assistant', content: [apiUse('s', 'Skill'), apiUse('r', 'Read')] },
    { role: 'user', content: [apiResult('s', 'Launching skill: stop-slop'), apiResult('r', 'file a'), apiText(SKILL), apiText(LISTING)] },
    { role: 'assistant', content: [apiText('done')] },
  ]
  const found = readRequest(api)
  assert.deepEqual([...found.after], [['r', [SKILL]]])
  assert.equal(found.left.blocks, 1, 'the tool listing next to it is counted, not carried')
  assert.equal(found.left.chars, LISTING.length)
})

test('a background report and a message typed mid-turn are found; hook output is not', () => {
  const api: ApiMessage[] = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: [apiUse('a', 'Bash')] },
    { role: 'user', content: [apiResult('a', 'ok'), apiText(REPORT), apiText(HOOK)] },
    { role: 'assistant', content: [apiUse('b', 'Bash')] },
    { role: 'user', content: [apiResult('b', 'ok'), apiText(MIDTURN)] },
  ]
  const found = readRequest(api)
  assert.deepEqual([...found.after], [['a', [REPORT]], ['b', [MIDTURN]]])
  assert.equal(found.left.blocks, 1)
})

test('injected text is handed back whole, once, right after the result it followed', () => {
  const messages = [user('q'), call('s', 'Skill', { skill: 'stop-slop' }), call('r', 'Read', { file_path: 'a.ts' }), result('s', 'Launching skill: stop-slop'), result('r', big('a')), say('ok'), ...tail(6)]
  const o = { ...opts }
  const { messages: out, stats } = applyPrune(messages, planPrune(messages, o), new Map(), o, { after: new Map([['r', [SKILL]]]) })
  assert.deepEqual(shape(out).slice(1, 6), ['call:s', 'result:s', 'call:r', 'result:r', 'assistant:ok'])
  const holders = out.filter((m) => m.text.includes('# Stop Slop'))
  assert.equal(holders.length, 1)
  assert.equal(holders[0]!.text, SKILL, 'not a character changed')
  assert.equal(holders[0]!.toolResults![0]!.tool_use_id, 'r')
  assert.match(holders[0]!.toolResults![0]!.text, /not the whole output/, 'the result it rides with is still shortened')
  assert.deepEqual([stats.injectedKept, stats.injectedChars], [1, SKILL.length])
})

test('injected text already in the rows, from an earlier prune, is not added twice', () => {
  const kept: Message = { role: 'user', text: SKILL, toolUses: [], toolResults: [{ tool_use_id: 's', text: 'Launching skill: stop-slop', isError: false }], handle: 'res-s' }
  const messages = [user('q'), call('s', 'Skill', { skill: 'stop-slop' }), kept, say('ok'), ...tail(6)]
  const { messages: out, stats } = applyPrune(messages, planPrune(messages, opts), new Map(), opts, { after: new Map([['s', [SKILL]]]) })
  assert.equal(out.filter((m) => m.text.includes('# Stop Slop')).length, 1)
  assert.equal(out.find((m) => m.toolResults?.[0]?.tool_use_id === 's')!.text, SKILL)
  assert.equal(stats.injectedKept, 0)
})

test('the request says which calls were made together', () => {
  const api: ApiMessage[] = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [apiText('reading both'), apiUse('a', 'Read'), apiUse('b', 'Read')] },
    { role: 'user', content: [apiResult('a', 'A'), apiResult('b', 'B')] },
    { role: 'assistant', content: [apiUse('c', 'Bash')] },
    { role: 'user', content: [apiResult('c', 'C')] },
  ]
  assert.deepEqual([...readRequest(api).batchOf], [['a', 1], ['b', 1], ['c', 3]])
})

const batched: Options = { ...opts, calls: 'batch' }
const together = { batchOf: new Map([['a', 1], ['b', 1], ['c', 1], ['d', 5]]) }

test('calls made together go back as one message, and their results as one', () => {
  // The shape the API documents for parallel calls. The rows arrive either as call, result,
  // call, result or as all the calls and then all the results; both are the same batch.
  const interleaved = [user('q'), call('a', 'Read', { file_path: 'a.ts' }), result('a', 'A'), call('b', 'Read', { file_path: 'b.ts' }), result('b', 'B'), call('c', 'Grep', { pattern: 'x' }), result('c', 'C'), call('d', 'Bash', { command: 'ls' }), result('d', 'D'), say('ok'), ...tail(6)]
  const blocked = [user('q'), call('a', 'Read', { file_path: 'a.ts' }), call('b', 'Read', { file_path: 'b.ts' }), call('c', 'Grep', { pattern: 'x' }), result('a', 'A'), result('b', 'B'), result('c', 'C'), call('d', 'Bash', { command: 'ls' }), result('d', 'D'), say('ok'), ...tail(6)]
  for (const messages of [interleaved, blocked]) {
    const { messages: out } = applyPrune(messages, planPrune(messages, batched), new Map(), batched, together)
    assert.deepEqual(shape(out).slice(0, 6), ['user:q', 'call:a+b+c', 'result:a+b+c', 'call:d', 'result:d', 'assistant:ok'])
    assert.deepEqual(out[2]!.toolResults!.map((r) => r.text), ['A', 'B', 'C'])
  }
})

test('without the request, or with the pair setting, every call keeps its own message', () => {
  const messages = [user('q'), call('a', 'Read', { file_path: 'a.ts' }), result('a', 'A'), call('b', 'Read', { file_path: 'b.ts' }), result('b', 'B'), say('ok'), ...tail(6)]
  const paired = ['call:a', 'result:a', 'call:b', 'result:b']
  assert.deepEqual(shape(applyPrune(messages, planPrune(messages, batched), new Map(), batched).messages).slice(1, 5), paired)
  const single: Options = { ...opts, calls: 'pair' }
  assert.deepEqual(shape(applyPrune(messages, planPrune(messages, single), new Map(), single, together).messages).slice(1, 5), paired)
})

test('text between two calls of a batch keeps them apart, so nothing is reordered', () => {
  const spoken: Message = { role: 'assistant', text: 'and now b', toolUses: [{ tool_use_id: 'b', tool: 'Read', input: { file_path: 'b.ts' } }], handle: 'call-b' }
  const messages = [user('q'), call('a', 'Read', { file_path: 'a.ts' }), result('a', 'A'), spoken, result('b', 'B'), say('ok'), ...tail(6)]
  const { messages: out } = applyPrune(messages, planPrune(messages, batched), new Map(), batched, together)
  assert.deepEqual(shape(out).slice(1, 5), ['call:a', 'result:a', 'call:b', 'result:b'])
  assert.equal(out[3]!.text, 'and now b')
})

test('injected text stays after all the results of its batch', () => {
  const messages = [user('q'), call('a', 'Skill', { skill: 'stop-slop' }), call('b', 'Read', { file_path: 'b.ts' }), result('a', 'Launching skill: stop-slop'), result('b', 'B'), say('ok'), ...tail(6)]
  const { messages: out } = applyPrune(messages, planPrune(messages, batched), new Map(), batched, { ...together, after: new Map([['b', [SKILL]]]) })
  assert.deepEqual(shape(out).slice(1, 3), ['call:a+b', 'result:a+b'])
  assert.equal(out[2]!.text, SKILL)
})

test('a reply in the newest messages is rebuilt too: only prompts keep their handle', () => {
  // A kept reply keeps the id of the response it came from. When the session is resumed, the
  // engine gathers every stored block with that id, the ones from before the compaction too:
  // the reply's text goes out twice and its thinking comes back.
  const messages = [user('old'), say('old answer'), user('new'), thinking(1), say('new answer')]
  const o = { ...opts, keepNewestMessages: 3 }
  const plan = planPrune(messages, o)
  assert.equal(plan.tail, 2)
  const { messages: out } = applyPrune(messages, plan, new Map(), o)
  assert.deepEqual(shape(out), ['user:old', 'assistant:old answer', 'user:new', 'assistant:new answer'])
  assert.deepEqual(out.map((m) => m.handle), ['h-old', undefined, 'h-new', undefined])
})

// A notice that arrives while a tool is running is not a block of its own: the request appends
// it to that tool's result, after the tool's own output. The rows hold the output alone.
const NOTICE = REPORT
const OTHER = '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>a2</task-id>\n<result>The second agent found nothing.</result>\n</task-notification>\n</system-reminder>'

test('a notice appended to a tool result is found, and one typed mid-turn too', () => {
  const rows = [user('q'), call('a', 'Bash', { command: 'sleep 9' }), result('a', 'waited'), call('b', 'Read', { file_path: 'notes.md' }), result('b', 'It mentions <system-reminder> in passing.')]
  const api: ApiMessage[] = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [apiUse('a', 'Bash')] },
    { role: 'user', content: [apiResult('a', `waited\n\n${NOTICE}\n\n${LISTING}\n\n${OTHER}`)] },
    { role: 'assistant', content: [apiUse('b', 'Read')] },
    { role: 'user', content: [apiResult('b', `It mentions <system-reminder> in passing.\n\n${MIDTURN}`)] },
  ]
  const found = readRequest(api, rows)
  assert.deepEqual([...found.inside], [['a', [NOTICE, OTHER]], ['b', [MIDTURN]]])
  assert.equal(found.left.blocks, 1, 'the listing between them is counted, not carried')
  assert.equal(found.after.size, 0)
})

// A result whose content is a list of blocks gets what the engine appends as blocks of its own,
// as the request of an end-to-end run showed for an image and for a subagent's launch.
test('a notice that follows an image inside a tool result is found', () => {
  const image: Message = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'p', text: '', isError: false, result: { type: 'image', file: {} } }], handle: 'res-p' }
  const rows = [user('q'), call('p', 'Read', { file_path: 'plot.png' }), image]
  const api: ApiMessage[] = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [apiUse('p', 'Read')] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p', content: [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }, apiText(LISTING), apiText(NOTICE)] }] },
  ]
  const found = readRequest(api, rows)
  assert.deepEqual([...found.inside], [['p', [NOTICE]]])
  assert.equal(found.left.blocks, 1, 'the listing is counted, not carried')
})

test('a notice that is a block of its own after the text of a tool result is found', () => {
  const rows = [user('q'), call('g', 'Agent', { prompt: 'go' }), result('g', 'Async agent launched successfully.')]
  const api: ApiMessage[] = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [apiUse('g', 'Agent')] },
    // The row holds the output without the line break the request ends it with.
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'g', content: [apiText('Async agent launched successfully.\n'), apiText(NOTICE), apiText(MIDTURN)] }] },
  ]
  const found = readRequest(api, rows)
  assert.deepEqual([...found.inside], [['g', [NOTICE, MIDTURN]]])
  assert.equal(found.left.blocks, 0)
})

test('what was appended to a result goes back appended to it, whole', () => {
  const messages = [user('q'), call('a', 'Bash', { command: 'sleep 9' }), result('a', 'waited'), say('ok'), ...tail(6)]
  const { messages: out, stats } = applyPrune(messages, planPrune(messages, opts), new Map(), opts, { inside: new Map([['a', [NOTICE, OTHER]]]) })
  assert.equal(out.find((m) => m.toolResults?.[0]?.tool_use_id === 'a')!.toolResults![0]!.text, `waited\n\n${NOTICE}\n\n${OTHER}`, 'exactly what the request held')
  assert.deepEqual([stats.injectedKept, stats.injectedChars], [2, NOTICE.length + OTHER.length])
})

test('a shortened result keeps the notice that was appended to it', () => {
  const messages = [user('q'), call('a', 'Bash', { command: 'npm test' }), result('a', big('test')), say('ok'), ...tail(6)]
  const { messages: out, stats } = applyPrune(messages, planPrune(messages, opts), new Map([['a', '/d/a.txt']]), opts, { inside: new Map([['a', [NOTICE]]]) })
  const text = out.find((m) => m.toolResults?.[0]?.tool_use_id === 'a')!.toolResults![0]!.text
  assert.equal(stats.resultsShortened, 1)
  assert.match(text, /not the whole output/)
  assert.ok(text.endsWith(`\n\n${NOTICE}`), 'the notice follows the note, whole')
})

test('on a later prune a notice already in a result is neither cut nor added again', () => {
  // After the first prune the rows hold the notice inside the result text. The result is old and
  // large now, but only the tool's own output may be shortened.
  const carried = `${big('test')}\n\n${NOTICE}`
  const messages = [user('q'), call('a', 'Bash', { command: 'npm test' }), result('a', carried), say('ok'), ...tail(6)]
  const plan = planPrune(messages, opts)
  assert.equal(plan.truncations.get('a')!.text, big('test'), 'what is saved and sized is the output alone')
  const { messages: out, stats } = applyPrune(messages, plan, new Map([['a', '/d/a.txt']]), opts, { inside: new Map([['a', [NOTICE]]]) })
  const text = out.find((m) => m.toolResults?.[0]?.tool_use_id === 'a')!.toolResults![0]!.text
  assert.ok(text.endsWith(`\n\n${NOTICE}`))
  assert.equal(text.split('<task-id>a1</task-id>').length - 1, 1, 'once')
  assert.match(text, /not the whole output/)
  assert.equal(stats.injectedKept, 0, 'nothing new was carried')
  const small = [user('q'), call('s', 'Bash', { command: 'ls' }), result('s', `two files\n\n${NOTICE}`), say('ok'), ...tail(6)]
  assert.equal(planPrune(small, opts).truncations.size, 0, 'a short output is not shortened because a long notice rides on it')
})

// A background task or a subagent that finishes between turns reports back as a user row. The
// words are the task's, not the user's.
const noticeText = (id: string, report: string) => `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_${id}</tool-use-id>\n<status>completed</status>\n<summary>Agent "Survey the parser" finished</summary>\n<result>${report}</result>\n</task-notification>`
const notice = (id: string, report: string): Message => ({ role: 'user', text: noticeText(id, report), toolUses: [], handle: `notice-${id}` })
const REPORT_BODY = big('finding')

test('an old, large notice from a background task is planned for shortening; a prompt never is', () => {
  const typed: Message = { role: 'user', text: `Please read this log.\n${big('log')}`, toolUses: [], handle: 'typed' }
  const quoting: Message = { role: 'user', text: `Why did I get <task-notification> twice?\n${big('q')}`, toolUses: [], handle: 'quoting' }
  const messages = [user('q'), notice('a1', REPORT_BODY), say('noted'), typed, say('read'), quoting, say('once'), notice('small', 'done'), say('ok'), ...tail(6), notice('new', REPORT_BODY), say('just in')]
  const plan = planPrune(messages, { ...opts, keepNewestMessages: 4 })
  assert.deepEqual([...plan.notices.keys()], [1], 'not the small one, not the one in the newest messages, not what the user typed')
  assert.equal(plan.notices.get(1)!.text, noticeText('a1', REPORT_BODY))
})

test('a shortened notice says whose words it held, how it began and where the rest is', () => {
  const messages = [user('q'), notice('a1', REPORT_BODY), say('noted'), ...tail(6)]
  const plan = planPrune(messages, opts)
  const { messages: out, stats } = applyPrune(messages, plan, new Map([[plan.notices.get(1)!.key, '/d/notice.txt']]), opts)
  const row = out[1]!
  assert.equal(row.role, 'user')
  assert.equal(row.handle, undefined)
  assert.match(row.text, /^\[compact-by-pruning: /)
  assert.match(row.text, /not a message from the user/)
  assert.match(row.text, /Agent "Survey the parser" finished/)
  assert.ok(row.text.includes(REPORT_BODY.slice(0, 300)), 'the start of the report stays')
  assert.ok(!row.text.includes(REPORT_BODY.slice(0, 400)))
  assert.match(row.text, /saved at \/d\/notice\.txt/)
  assert.ok(row.text.length < 900)
  assert.deepEqual([stats.noticesShortened, stats.textCharsRemoved], [1, noticeText('a1', REPORT_BODY).length - row.text.length])
})

test('a notice that could not be saved is handed back as it was', () => {
  const messages = [user('q'), notice('a1', REPORT_BODY), say('noted'), ...tail(6)]
  const { messages: out, stats } = applyPrune(messages, planPrune(messages, opts), new Map(), opts)
  assert.equal(out[1], messages[1])
  assert.equal(stats.noticesShortened, 0)
})

test('an old, long brief to a subagent is shortened in the call; nothing else the assistant passed to a tool is', () => {
  const BRIEF = big('brief')
  const SCRIPT = big('script')
  const BODY = big('body')
  const agent: Message = { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'ag', tool: 'Agent', input: { description: 'Survey the parser', prompt: BRIEF, subagent_type: 'general-purpose' } }], handle: 'call-ag' }
  const messages = [user('q'), agent, result('ag', big('report')), call('sh', 'Bash', { command: SCRIPT }), result('sh', 'ok'), call('wr', 'Write', { file_path: 'a.ts', content: BODY }), result('wr', 'written'), say('ok'), ...tail(6)]
  const plan = planPrune(messages, opts)
  assert.deepEqual([...plan.briefs.keys()], ['ag'])
  const { messages: out, stats } = applyPrune(messages, plan, new Map([[plan.briefs.get('ag')!.key, '/d/ag.brief.txt']]), opts)
  const input = (id: string) => out.flatMap((m) => m.toolUses).find((t) => t.tool_use_id === id)!.input
  const prompt = input('ag').prompt as string
  assert.ok(prompt.startsWith(BRIEF.slice(0, 300)))
  assert.match(prompt, /characters of this brief were removed/)
  assert.match(prompt, /saved at \/d\/ag\.brief\.txt/)
  assert.ok(prompt.length < 700)
  assert.deepEqual([input('ag').description, input('ag').subagent_type], ['Survey the parser', 'general-purpose'], 'the rest of the call is untouched')
  assert.equal(input('sh').command, SCRIPT)
  assert.equal(input('wr').content, BODY)
  assert.equal(out.find((m) => m.toolResults?.[0]?.tool_use_id === 'ag')!.toolResults![0]!.text, big('report'), 'the subagent result still stays whole')
  assert.equal(stats.briefsShortened, 1)
  const unsaved = applyPrune(messages, plan, new Map(), opts)
  assert.equal(unsaved.messages.flatMap((m) => m.toolUses).find((t) => t.tool_use_id === 'ag')!.input.prompt, BRIEF)
  assert.equal(unsaved.stats.briefsShortened, 0)
})

test('a brief or a notice already shortened is left alone by a later prune', () => {
  const messages = [user('q'), notice('a1', REPORT_BODY), say('noted'), { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'ag', tool: 'Agent', input: { prompt: big('brief') } }], handle: 'call-ag' } as Message, result('ag', 'done'), say('ok'), ...tail(6)]
  const first = planPrune(messages, opts)
  const once = applyPrune(messages, first, new Map([[first.notices.get(1)!.key, '/d/n.txt'], [first.briefs.get('ag')!.key, '/d/b.txt']]), opts).messages.map((m, k) => ({ ...m, handle: m.handle ?? `again-${k}` }))
  const second = planPrune(once, { ...opts, minDropChars: 100 })
  assert.deepEqual([second.notices.size, second.briefs.size], [0, 0])
})

test('an old, long message to a subagent is shortened in the call, in every field that holds it', () => {
  const MSG = big('follow-up')
  const send = (id: string, text: string) => call(id, 'SendMessage', { to: 'a1', summary: 'next step', message: text, content: text })
  const messages = [user('q'), send('old', MSG), result('old', 'delivered'), send('short', 'go on'), result('short', 'delivered'), say('ok'), ...tail(6), send('new', MSG), result('new', 'delivered')]
  const o = { ...opts, keepNewestMessages: 4 }
  const plan = planPrune(messages, o)
  assert.deepEqual([...plan.messages.keys()], ['old'], 'not the short one, not the one in the newest messages')
  const { messages: out, stats } = applyPrune(messages, plan, new Map([[plan.messages.get('old')!.key, '/d/old.message.txt']]), o)
  const input = (id: string) => out.flatMap((m) => m.toolUses).find((t) => t.tool_use_id === id)!.input
  const text = input('old').message as string
  assert.ok(text.startsWith(MSG.slice(0, 300)))
  assert.match(text, /characters of this message to a subagent were removed/)
  assert.match(text, /saved at \/d\/old\.message\.txt/)
  assert.ok(text.length < 700)
  assert.equal(input('old').content, text, 'the copy the engine keeps of it is shortened too')
  assert.deepEqual([input('old').to, input('old').summary], ['a1', 'next step'], 'the rest of the call is untouched')
  assert.equal(input('new').message, MSG)
  assert.deepEqual([stats.messagesShortened, stats.textCharsRemoved], [1, MSG.length - text.length])
  const unsaved = applyPrune(messages, plan, new Map(), o)
  assert.equal(unsaved.messages.flatMap((m) => m.toolUses).find((t) => t.tool_use_id === 'old')!.input.message, MSG)
  assert.equal(planPrune(out.map((m, k) => ({ ...m, handle: m.handle ?? `again-${k}` })), { ...o, minDropChars: 100 }).messages.size, 0, 'a later prune leaves it alone')
})

// What the assistant wrote to a file. Cut only when the setting asks for it, and only for prose.
const DOC = big('plan step')
const write = (id: string, file: string, content: string) => call(id, 'Write', { file_path: file, content })
// Ten rows, then one more Write inside the newest ten messages but before the tail of six.
const written = [
  user('q'), write('doc', 'docs/plan.md', DOC), result('doc', 'written'), write('code', 'src/a.ts', DOC), result('code', 'written'),
  write('note', 'notes/todo.txt', 'buy milk'), result('note', 'written'), say('ok'), user('more'), say('sure'),
  write('fresh', 'docs/next.md', DOC), result('fresh', 'written'), say('done'), ...tail(6),
]
const prose: Options = { ...opts, writeBodies: 'prose', keepNewestBodyMessages: 10 }

test('no file body is planned for shortening unless the setting asks for it', () => {
  assert.equal(planPrune(written, { ...opts, keepNewestBodyMessages: 10 }).bodies.size, 0)
  assert.equal(planPrune(written, DEFAULTS).bodies.size, 0)
})

test('with the setting on, only an old, long body of a prose file is planned', () => {
  assert.deepEqual([...planPrune(written, prose).bodies.keys()], ['doc'], 'not code, not a short file, not one written in the newest messages')
})

test('a shortened file body keeps its start and says to read the file before changing it', () => {
  const plan = planPrune(written, prose)
  const { messages: out, stats } = applyPrune(written, plan, new Map([[plan.bodies.get('doc')!.key, '/d/doc.body.txt']]), prose)
  const input = (id: string) => out.flatMap((m) => m.toolUses).find((t) => t.tool_use_id === id)!.input
  const body = input('doc').content as string
  assert.ok(body.startsWith(DOC.slice(0, 300)))
  assert.match(body, /characters of this file body were removed/)
  assert.match(body, /read docs\/plan\.md before changing it/)
  assert.match(body, /saved at \/d\/doc\.body\.txt/)
  assert.ok(body.length < 800)
  assert.equal(input('doc').file_path, 'docs/plan.md')
  assert.deepEqual([input('code').content, input('fresh').content], [DOC, DOC])
  assert.deepEqual([stats.bodiesShortened, stats.textCharsRemoved], [1, DOC.length - body.length])
  const unsaved = applyPrune(written, plan, new Map(), prose)
  assert.equal(unsaved.messages.flatMap((m) => m.toolUses).find((t) => t.tool_use_id === 'doc')!.input.content, DOC)
  assert.equal(planPrune(out.map((m, k) => ({ ...m, handle: m.handle ?? `again-${k}` })), { ...prose, minDropChars: 100 }).bodies.size, 0, 'a later prune leaves it alone')
})

test('the small-documents setting leaves a large document whole', () => {
  const small: Options = { ...prose, writeBodies: 'prose-small', smallBodyChars: DOC.length }
  assert.equal(planPrune(written, small).bodies.size, 0)
  assert.deepEqual([...planPrune(written, { ...small, smallBodyChars: DOC.length + 1 }).bodies.keys()], ['doc'])
})

test('what is removed from each kind of text is counted apart', () => {
  const BRIEF = big('brief')
  const MSG = big('follow-up')
  const messages = [
    user('q'), notice('a1', REPORT_BODY), say('noted'),
    call('ag', 'Agent', { prompt: BRIEF }), result('ag', 'done'),
    call('sm', 'SendMessage', { to: 'a1', message: MSG }), result('sm', 'delivered'),
    write('doc', 'docs/plan.md', DOC), result('doc', 'written'), say('ok'), ...tail(6),
  ]
  const o: Options = { ...opts, writeBodies: 'prose', keepNewestBodyMessages: 6 }
  const plan = planPrune(messages, o)
  const saved = new Map([...plan.notices.values(), ...plan.briefs.values(), ...plan.messages.values(), ...plan.bodies.values()].map((c) => [c.key, `/d/${c.key}.txt`] as [string, string]))
  const { messages: out, stats } = applyPrune(messages, plan, saved, o)
  const input = (id: string) => out.flatMap((m) => m.toolUses).find((t) => t.tool_use_id === id)!.input
  assert.deepEqual(
    [stats.noticeCharsRemoved, stats.briefCharsRemoved, stats.messageCharsRemoved, stats.bodyCharsRemoved],
    [noticeText('a1', REPORT_BODY).length - out[1]!.text.length, BRIEF.length - (input('ag').prompt as string).length, MSG.length - (input('sm').message as string).length, DOC.length - (input('doc').content as string).length],
  )
  assert.equal(stats.textCharsRemoved, stats.noticeCharsRemoved + stats.briefCharsRemoved + stats.messageCharsRemoved + stats.bodyCharsRemoved)
  assert.ok(Math.min(stats.noticeCharsRemoved, stats.briefCharsRemoved, stats.messageCharsRemoved, stats.bodyCharsRemoved) > 0)
})

test('thinking is sized block by block: a signature is a fixed part plus so much a token', () => {
  const block = (chars: number) => ({ type: 'thinking', thinking: '', signature: 'x'.repeat(chars) })
  const api: ApiMessage[] = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [block(900 + 3500), apiText('answer')] },
    { role: 'user', content: 'again' },
    // A short block is nearly all fixed part, and one under it weighs nothing.
    { role: 'assistant', content: [block(900 + 350), block(400), { type: 'redacted_thinking', data: 'y'.repeat(900 + 700) }, apiUse('a', 'Bash')] },
  ]
  assert.equal(readRequest(api).thinkingTokens, 1000 + 100 + 0 + 200)
})

// A notice that arrived while a tool ran sits inside that tool's result, and a prune carries it.
const LONG_NOTICE = `<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>a9</task-id>\n<summary>Agent "Audit the forms" finished</summary>\n<result>${big('audit')}</result>\n</task-notification>\n</system-reminder>`
const LONG_MIDTURN = `<system-reminder>\nThe user sent a new message while you were working:\n${big('typed')}\n</system-reminder>`
const carrying = [
  user('q'), call('a', 'Bash', { command: 'sleep 9' }), result('a', 'waited'),
  // What an earlier prune carried is in the row's own text.
  call('b', 'Read', { file_path: 'notes.md' }), result('b', `notes\n\n${LONG_NOTICE}`), say('ok'),
  ...tail(6), call('c', 'Bash', { command: 'sleep 1' }), result('c', 'slept'),
]
const inside = new Map([['a', [LONG_NOTICE, LONG_MIDTURN]], ['c', [LONG_NOTICE]]])
const few: Options = { ...opts, keepNewestMessages: 4 }

test('an old, long notice inside a tool result is planned for shortening; what the user typed mid-turn never is', () => {
  const plan = planPrune(carrying, few, { inside })
  assert.deepEqual([...plan.carried.keys()], ['a.carried-0', 'b.carried-0'], 'not the typed message, not the one in the newest messages')
  assert.equal(plan.carried.get('a.carried-0')!.text, LONG_NOTICE)
  assert.equal(planPrune(carrying, few).carried.size, 1, 'without the request, only what the rows already hold')
})

test('a notice shortened inside a result keeps its wrapper, how the report began and where the rest is', () => {
  const plan = planPrune(carrying, few, { inside })
  const saved = new Map([...plan.carried.values()].map((c) => [c.key, `/d/${c.key}.txt`] as [string, string]))
  const { messages: out, stats } = applyPrune(carrying, plan, saved, few, { inside })
  const text = (id: string) => out.flatMap((m) => m.toolResults ?? []).find((r) => r.tool_use_id === id)!.text
  const a = text('a')
  assert.ok(a.startsWith('waited\n\n<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n[compact-by-pruning: a background task reported here (Agent "Audit the forms" finished).'), a.slice(0, 200))
  assert.ok(a.includes(big('audit').slice(0, 300)) && !a.includes(big('audit').slice(0, 400)), 'the start of the report stays')
  assert.match(a, /saved at \/d\/a\.carried-0\.txt\.\]\n<\/system-reminder>\n\n<system-reminder>\nThe user sent a new message/)
  assert.ok(a.endsWith(LONG_MIDTURN), 'the typed message is whole')
  assert.ok(text('b').startsWith('notes\n\n<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n[compact-by-pruning:'))
  assert.equal(text('c'), `slept\n\n${LONG_NOTICE}`, 'in the newest messages it is carried whole')
  assert.equal(stats.carriedNoticesShortened, 2)
  assert.equal(stats.noticeCharsRemoved, 2 * LONG_NOTICE.length - (a.length - 'waited'.length - 4 - LONG_MIDTURN.length) - (text('b').length - 'notes'.length - 2))
  assert.equal(stats.textCharsRemoved, stats.noticeCharsRemoved)
  // A later prune tells the shortened notice from the tool's output, and leaves it alone.
  const again = out.map((m, k) => ({ ...m, handle: m.handle ?? `again-${k}` }))
  assert.equal(planPrune(again, { ...few, minDropChars: 100 }).carried.size, 0)
  const twice = applyPrune(again, planPrune(again, few), new Map(), few)
  assert.equal(twice.messages.flatMap((m) => m.toolResults ?? []).find((r) => r.tool_use_id === 'a')!.text, a)
  const unsaved = applyPrune(carrying, plan, new Map(), few, { inside })
  assert.equal(unsaved.messages.flatMap((m) => m.toolResults ?? []).find((r) => r.tool_use_id === 'a')!.text, `waited\n\n${LONG_NOTICE}\n\n${LONG_MIDTURN}`)
  assert.equal(unsaved.stats.carriedNoticesShortened, 0)
})

test('the request says how much thinking the conversation holds', () => {
  const api: ApiMessage[] = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x'.repeat(900) }, apiText('answer')] },
    { role: 'user', content: 'again' },
    { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'y'.repeat(100) }, apiUse('a', 'Bash')] },
  ]
  assert.equal(readRequest(api).thinkingChars, 1000)
})

test('a notice with a long summary and no report is still shortened', () => {
  // A background command reports with its whole command line as the summary and nothing else.
  const command = `node - <<'EOF'\n${big('script')}\nEOF`
  const text = `<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "${command}" completed (exit code 0)</summary>\n</task-notification>`
  const messages = [user('q'), { role: 'user', text, toolUses: [], handle: 'n' } as Message, say('ok'), ...tail(6)]
  const plan = planPrune(messages, opts)
  const { messages: out, stats } = applyPrune(messages, plan, new Map([[plan.notices.get(1)!.key, '/d/n.txt']]), opts)
  assert.equal(stats.noticesShortened, 1)
  assert.ok(out[1]!.text.length < 900, `${out[1]!.text.length} characters`)
  assert.match(out[1]!.text, /Background command "node - <<'EOF'/)
  assert.match(out[1]!.text, /saved at \/d\/n\.txt/)
})
