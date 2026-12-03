#!/usr/bin/env node
// Measures what one real prune did, from the session's own transcript. Local only: nothing is sent
// anywhere.
//
//   node bench/evaluate-prune.mjs <session-id> [boundary-number, 1 = first]
//
// Prints one JSON report: tokens before and after, what each kind of content weighed, what was
// shortened (results, notices, and what tools were passed: briefs, messages, file bodies), what went missing that the plugin never
// meant to remove, what the agent fetched again, how the context grew back, and what the rewrite
// cost. docs/evaluations/ holds the reports written from it.
//
// Two views of the conversation are used, because neither is complete alone:
//   - rows: the transcript rows. Before the prune every row counts (parallel tool results sit off
//     the parentUuid chain); after it, the chain back from the first API call.
//   - requests: `api-request` rows list each request as a base plus new message hashes, and
//     `api-request-blob` rows hold the messages that cannot be rebuilt from rows. They show what
//     was really sent, placeholders included.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { keysOf } from './lib/hindsight.mjs'

const id = process.argv[2]
const nth = Number(process.argv[3] ?? 1)
if (!id) { console.error('usage: node bench/evaluate-prune.mjs <session-id> [boundary-number]'); process.exit(2) }
let file = null
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name === `${id}.jsonl`) file = p } }
walk(path.join(os.homedir(), '.claude', 'projects'))
if (!file) { console.error(`transcript of ${id} not found`); process.exit(2) }

const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
const boundaries = rows.map((r, i) => (r.subtype === 'compact_boundary' ? i : -1)).filter((i) => i >= 0)
const B = boundaries[nth - 1]
if (B === undefined) { console.error('no such compaction in this transcript'); process.exit(2) }
const END = boundaries[nth] ?? rows.length
// The compaction before this one, if any: what it removed is no longer part of "before".
const PREV = boundaries[nth - 2] ?? -1

const MISSING = 'Tool result missing due to internal error'
const NOTE = '[compact-by-pruning:'
const blocksOf = (r) => (Array.isArray(r.message?.content) ? r.message.content : typeof r.message?.content === 'string' ? [{ type: 'text', text: r.message.content }] : [])
const resultText = (b) => (typeof b.content === 'string' ? b.content : (b.content ?? []).map((x) => (x.type === 'text' ? x.text : '')).join('\n'))
const resultImages = (b) => (Array.isArray(b.content) ? b.content.filter((x) => x.type === 'image') : [])
const renderedChars = (r) => (Array.isArray(r.rendered) ? r.rendered : []).reduce((a, x) => a + (typeof x.content === 'string' ? x.content.length : JSON.stringify(x.content ?? '').length), 0)
const isSkillBody = (t) => /^Base directory for this skill:/.test(t)
// A notice from a background task that arrived as a user row, and what the plugin leaves of one.
const isNotice = (t) => /^\s*<task-notification>\s*<task-id>/.test(t)
const isShortenedNotice = (t) => t.startsWith(`${NOTE} a background task reported here`)
// Tools that start a subagent: the `prompt` they are passed is its brief.
const BRIEF_TOOLS = new Set(['Agent', 'Task'])
const LONG = 1500
const stable = (x) => (Array.isArray(x) ? `[${x.map(stable).join(',')}]` : x && typeof x === 'object' ? `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}` : JSON.stringify(x) ?? 'null')
const conv = (r) => r.uuid && !r.isSidechain && (r.type === 'user' || r.type === 'assistant' || r.type === 'attachment')
const norm = (p) => String(p).replace(/\\/g, '/').toLowerCase()
const round = (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d

// ---- API calls: one per assistant message id, rebuilt (synthetic) rows excluded.
const calls = []
{
  const seen = new Set()
  rows.forEach((r, i) => {
    if (i >= END || r.type !== 'assistant' || r.isSidechain || !r.message?.usage || r.message.model === '<synthetic>') return
    if (seen.has(r.message.id)) return
    seen.add(r.message.id)
    const u = r.message.usage
    calls.push({
      i, msgId: r.message.id, ts: r.timestamp,
      ctx: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      read: u.cache_read_input_tokens ?? 0, write: u.cache_creation_input_tokens ?? 0,
      write1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      out: u.output_tokens ?? 0, think: u.output_tokens_details?.thinking_tokens ?? 0,
    })
  })
}
const lastPre = [...calls].reverse().find((c) => c.i < B)
const firstPost = calls.find((c) => c.i > B)
const postCalls = calls.filter((c) => c.i > B)
const preCalls = calls.filter((c) => c.i < B && c.i > PREV)

// ---- The two conversations.
const byUuid = new Map(rows.filter((r) => r.uuid).map((r) => [r.uuid, r]))
const indexOf = new Map(rows.map((r, i) => [r.uuid, i]))
const chainFrom = (leaf) => { const out = []; const seen = new Set(); for (let c = leaf; c && !seen.has(c.uuid); c = byUuid.get(c.parentUuid)) { seen.add(c.uuid); out.push(c) } return out.reverse() }
// After an earlier compaction the conversation is what that one left, the chain back from its
// first API call, plus every row since. A resumed session can repeat rows.
const uniq = (list) => { const seen = new Set(); return list.filter((r) => !seen.has(r.uuid) && seen.add(r.uuid)) }
const preRows = uniq(PREV < 0 ? rows.slice(0, B).filter(conv) : [...chainFrom(byUuid.get(rows[preCalls[0].i].parentUuid)), ...rows.slice(preCalls[0].i, B)].filter(conv))
const postRows = chainFrom(byUuid.get(rows[firstPost.i].parentUuid)).filter(conv)

const uses = new Map()
rows.forEach((r, i) => { if (r.type === 'assistant' && !r.isSidechain) for (const b of blocksOf(r)) if (b.type === 'tool_use' && !uses.has(b.id)) uses.set(b.id, { id: b.id, i, tool: b.name, input: b.input ?? {} }) })

function measure(list) {
  const c = {
    prompts: 0, promptChars: 0, assistantTextChars: 0, toolCalls: 0, toolInputChars: 0,
    results: 0, resultChars: 0, imageResults: 0, images: 0, thinkingBlocks: 0,
    skillBodies: 0, skillBodyChars: 0, otherMetaChars: 0, attachments: {},
    notices: 0, noticeChars: 0, noticesShortened: 0, briefs: 0, briefChars: 0, briefsShortened: 0, thinkingSignatureChars: 0, thinkingTokensFromSignatures: 0,
  }
  const results = new Map()
  const inputs = new Map()
  const noticeTexts = []
  const seenUse = new Set()
  for (const r of list) {
    if (r.type === 'attachment') {
      const t = r.attachment?.type ?? '?'
      const a = (c.attachments[t] ??= { rows: 0, chars: 0 })
      a.rows++
      a.chars += renderedChars(r)
      continue
    }
    for (const b of blocksOf(r)) {
      if (b.type === 'text') {
        if (r.type === 'assistant') c.assistantTextChars += b.text.length
        else if (isSkillBody(b.text)) { c.skillBodies += b.text.split(/(?:^|\n)Base directory for this skill:/).length - 1; c.skillBodyChars += b.text.length }
        // Not a prompt: the words are the task's, and v0.3 shortens the old long ones.
        else if (isNotice(b.text) || isShortenedNotice(b.text)) { c.notices++; c.noticeChars += b.text.length; if (isShortenedNotice(b.text)) c.noticesShortened++; noticeTexts.push(b.text) }
        else if (r.isMeta) c.otherMetaChars += b.text.length
        else { c.prompts++; c.promptChars += b.text.length }
      } else if (b.type === 'tool_use') {
        if (seenUse.has(b.id)) continue
        seenUse.add(b.id)
        c.toolCalls++
        c.toolInputChars += JSON.stringify(b.input ?? {}).length
        inputs.set(b.id, { tool: b.name, input: b.input ?? {} })
        if (BRIEF_TOOLS.has(b.name) && typeof b.input?.prompt === 'string') { c.briefs++; c.briefChars += b.input.prompt.length; if (b.input.prompt.includes(NOTE)) c.briefsShortened++ }
      } else if (b.type === 'tool_result') {
        if (results.has(b.tool_use_id)) continue
        const text = resultText(b)
        const images = resultImages(b)
        results.set(b.tool_use_id, { text, images })
        c.results++
        c.resultChars += text.length
        if (images.length) c.imageResults++
        c.images += images.length
      } else if (b.type === 'thinking' || b.type === 'redacted_thinking') { c.thinkingBlocks++; const chars = (b.signature ?? b.data ?? '').length; c.thinkingSignatureChars += chars; c.thinkingTokensFromSignatures += Math.max(0, (chars - 900) / 3.5) }
    }
  }
  return { totals: c, results, inputs, noticeTexts }
}
const pre = measure(preRows)
const post = measure(postRows)

// ---- Placeholders the engine sent in place of a result. They are in no conversation row, only in
// the request: its messages are listed by hash and the ones not rebuilt from rows are stored.
const blobs = new Map(rows.filter((r) => r.type === 'api-request-blob').map((r) => [r.hash, r.message]))
const firstRequestAfter = rows.find((r, i) => i > B && r.type === 'api-request')
const placeholders = []
for (const h of firstRequestAfter?.tail ?? []) for (const b of blocksOf({ message: blobs.get(h) })) if (b.type === 'tool_result' && resultText(b).includes(MISSING)) placeholders.push(b.tool_use_id)

// ---- Per tool result: what the prune did to it.
const items = []
for (const [toolId, before] of pre.results) {
  const use = uses.get(toolId)
  const after = post.results.get(toolId)
  const afterText = after?.text ?? ''
  const fate = placeholders.includes(toolId) ? 'placeholder' : !after ? 'gone' : before.images.length && !after.images.length ? 'image-removed' : afterText.includes('held an image') ? 'emptied-and-called-an-image' : afterText.includes(NOTE) && afterText.length < before.text.length ? 'shortened' : before.text.includes(NOTE) ? (afterText === before.text ? 'shortened-earlier' : 'shortened-earlier-and-changed') : 'whole'
  items.push({ toolId, tool: use?.tool ?? '?', file: typeof use?.input.file_path === 'string' ? use.input.file_path : undefined, input: use?.input ?? {}, before: before.text, images: before.images, after: afterText, fate })
}
const byFate = {}
for (const it of items) {
  const f = (byFate[it.fate] ??= { results: 0, charsBefore: 0, charsAfter: 0, byTool: {} })
  f.results++
  f.charsBefore += it.before.length
  f.charsAfter += it.fate === 'placeholder' ? MISSING.length + 2 : it.after.length
  f.byTool[it.tool] = (f.byTool[it.tool] ?? 0) + 1
}

// ---- What v0.3 shortens besides results: old notices that are user rows, and old briefs to
// subagents. Every other tool input has to come out of a prune as it went in.
// What the assistant passed to a tool that a prune may shorten: the field that holds it.
const textInput = (tool, input) => (BRIEF_TOOLS.has(tool) && typeof input.prompt === 'string' ? { kind: 'briefs', fields: ['prompt'], text: input.prompt }
  : tool === 'SendMessage' && typeof (input.message ?? input.content) === 'string' ? { kind: 'messages', fields: ['message', 'content'], text: input.message ?? input.content }
    : tool === 'Write' && typeof input.content === 'string' ? { kind: 'fileBodies', fields: ['content'], text: input.content }
      : null)
const inputKind = () => ({ before: 0, shortened: 0, charsBefore: 0, charsAfter: 0, longLeftWhole: 0, otherFieldsChanged: 0 })
const shortened = {
  notices: { before: pre.totals.notices, whole: 0, shortened: 0, gone: 0, charsBefore: pre.totals.noticeChars, charsAfter: post.totals.noticeChars, longLeftWhole: 0 },
  briefs: inputKind(), messages: inputKind(), fileBodies: inputKind(),
  otherInputsChanged: {}, callsGone: 0,
}
// Files whose written body was shortened: reading one again afterwards is the cost of that cut.
const cutBodyFiles = new Map()
{
  const wholeAfter = new Set(post.noticeTexts)
  const shortAfter = post.noticeTexts.filter(isShortenedNotice)
  for (const t of pre.noticeTexts) {
    // A shortened notice keeps the start of the report, or of the summary when there is none.
    const mark = ((t.match(/<result>([\s\S]*?)(<\/result>|$)/)?.[1] ?? '').trimStart() || (t.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? '').trim()).slice(0, 80)
    if (wholeAfter.has(t)) { shortened.notices.whole++; if (t.length >= LONG && !isShortenedNotice(t)) shortened.notices.longLeftWhole++ }
    else if (mark && shortAfter.some((x) => x.includes(mark))) shortened.notices.shortened++
    else shortened.notices.gone++
  }
  for (const [toolId, before] of pre.inputs) {
    const after = post.inputs.get(toolId)
    if (!after) { shortened.callsGone++; continue }
    const was = textInput(before.tool, before.input)
    const now = textInput(after.tool, after.input)
    const k = was && shortened[was.kind]
    if (k) { k.before++; k.charsBefore += was.text.length; k.charsAfter += now?.text.length ?? 0 }
    if (stable(before.input) === stable(after.input)) { if (k && was.text.length >= LONG && !was.text.includes(NOTE)) k.longLeftWhole++; continue }
    const cut = k && now && now.text.includes(NOTE) && now.text.length < was.text.length
    if (!cut) { shortened.otherInputsChanged[before.tool] = (shortened.otherInputsChanged[before.tool] ?? 0) + 1; continue }
    k.shortened++
    const blank = (input) => stable({ ...input, ...Object.fromEntries(was.fields.filter((f) => f in input).map((f) => [f, ''])) })
    if (blank(before.input) !== blank(after.input)) k.otherFieldsChanged++
    if (was.kind === 'fileBodies' && typeof before.input.file_path === 'string') cutBodyFiles.set(norm(before.input.file_path), was.text.length)
  }
}
const inputCharsCut = (kind) => shortened[kind].charsBefore - shortened[kind].charsAfter
// Notices carried inside tool results after the prune: how many, and how many of them shortened.
{
  const inside = { carried: 0, shortened: 0, chars: 0 }
  for (const { text } of post.results.values()) for (const part of text.split(/\n\n(?=<system-reminder>\n)/).slice(1)) {
    if (!/^<system-reminder>\s*\[SYSTEM NOTIFICATION - NOT USER INPUT\]/.test(part)) continue
    inside.carried++
    inside.chars += part.length
    if (part.includes(NOTE)) inside.shortened++
  }
  shortened.noticesInsideResults = inside
}

// ---- Token weights, fitted on this session: the growth of the context from one call to the
// next against what was added in between.
const pngSize = (im) => {
  try {
    const head = Buffer.from((im.source?.data ?? '').slice(0, 64), 'base64')
    if (head.toString('latin1', 1, 4) !== 'PNG') return null
    return { w: head.readUInt32BE(16), h: head.readUInt32BE(20) }
  } catch { return null }
}
function added(fromRow, toRow) {
  const a = { resultChars: 0, images: 0, megapixels: 0, unsizedImages: 0, textChars: 0 }
  for (let i = fromRow + 1; i < toRow; i++) {
    const r = rows[i]
    if (!conv(r)) continue
    if (r.type === 'attachment') { a.textChars += renderedChars(r); continue }
    if (r.type !== 'user') continue
    for (const b of blocksOf(r)) {
      if (b.type === 'text') a.textChars += b.text.length
      else if (b.type === 'tool_result') {
        a.resultChars += resultText(b).length
        for (const im of resultImages(b)) { a.images++; const s = pngSize(im); if (s) a.megapixels += (s.w * s.h) / 1e6; else a.unsizedImages++ }
      }
    }
  }
  return a
}
const steps = []
for (let k = 0; k + 1 < calls.length; k++) {
  const a = calls[k], b = calls[k + 1]
  if (boundaries.some((x) => a.i < x && b.i > x)) continue
  steps.push({ side: a.i < B ? 'pre' : 'post', delta: b.ctx - a.ctx, think: a.think, visible: a.out - a.think, ...added(a.i, b.i) })
}
function fit(data, features) {
  const X = data.map((d) => [1, ...features.map((f) => d[f])])
  const y = data.map((d) => d.delta)
  const n = features.length + 1
  const A = Array.from({ length: n }, () => new Array(n + 1).fill(0))
  X.forEach((x, r) => { for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) A[i][j] += x[i] * x[j]; A[i][n] += x[i] * y[r] } })
  for (let i = 0; i < n; i++) {
    let p = i
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r
    ;[A[i], A[p]] = [A[p], A[i]]
    if (Math.abs(A[i][i]) < 1e-12) return null
    for (let r = 0; r < n; r++) if (r !== i) { const m = A[r][i] / A[i][i]; for (let j = i; j <= n; j++) A[r][j] -= m * A[i][j] }
  }
  const beta = A.map((row, i) => row[n] / row[i])
  const mean = y.reduce((s, v) => s + v, 0) / y.length
  const ssTot = y.reduce((s, v) => s + (v - mean) ** 2, 0)
  const ssRes = X.reduce((s, x, r) => s + (y[r] - x.reduce((t, v, i) => t + v * beta[i], 0)) ** 2, 0)
  return { intercept: beta[0], ...Object.fromEntries(features.map((f, i) => [f, beta[i + 1]])), r2: 1 - ssRes / ssTot, n: data.length }
}
// A kind of content the session never had cannot be weighed: a column of zeros has no fit.
const present = (features) => features.filter((f) => steps.some((s) => s[f] !== 0))
const weights = fit(steps, present(['think', 'visible', 'resultChars', 'megapixels', 'unsizedImages', 'textChars']))
const weightsByCount = fit(steps, present(['think', 'visible', 'resultChars', 'images', 'textChars']))
// The cleanest reading of one image: a step that added images and almost nothing else.
const imageOnly = steps.filter((s) => s.images > 0 && s.resultChars < 400 && s.textChars < 400).map((s) => (s.delta - s.visible - s.think * (weights?.think ?? 1)) / s.images)
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null }
// The same for thinking: steps that added next to nothing but the assistant's own turn.
const thinkOnly = steps.filter((s) => s.images === 0 && s.resultChars < 400 && s.textChars < 400 && s.think > 300)
const thinkRetained = thinkOnly.length ? thinkOnly.reduce((a, s) => a + (s.delta - s.visible), 0) / thinkOnly.reduce((a, s) => a + s.think, 0) : null

// ---- Where the freed tokens came from.
const w = weights ?? {}
const tokPerResultChar = w.resultChars ?? 1 / 3
const tokPerTextChar = w.textChars && w.textChars > 0.1 ? w.textChars : 1 / 3.5
const thinkWeight = w.think ?? thinkRetained ?? 0.44
const imageTokens = (list) => list.reduce((a, im) => { const s = pngSize(im); return a + (s ? ((s.w * s.h) / 1e6) * (w.megapixels ?? 1333) : (w.unsizedImages ?? 1000)) }, 0)
const imagesOf = (m) => [...m.results.values()].flatMap((r) => r.images)
const thinkPre = preCalls.reduce((a, c) => a + c.think, 0)
const attChars = (m, t) => m.totals.attachments[t]?.chars ?? 0
const attTypes = [...new Set([...Object.keys(pre.totals.attachments), ...Object.keys(post.totals.attachments)])]
const attDelta = Object.fromEntries(attTypes.map((t) => [t, { before: { rows: pre.totals.attachments[t]?.rows ?? 0, chars: attChars(pre, t) }, after: { rows: post.totals.attachments[t]?.rows ?? 0, chars: attChars(post, t) } }]).filter(([, v]) => v.before.chars !== v.after.chars || v.before.rows !== v.after.rows))
const attCharsRemoved = attTypes.reduce((a, t) => a + attChars(pre, t) - attChars(post, t), 0)
const placeholderChars = (byFate.placeholder?.charsBefore ?? 0) - (byFate.placeholder?.charsAfter ?? 0)
const resultCharsRemoved = pre.totals.resultChars - post.totals.resultChars + placeholderChars
const freed = lastPre.ctx - firstPost.ctx
const parts = {
  resultText: round(resultCharsRemoved * tokPerResultChar),
  images: round(imageTokens(imagesOf(pre)) - imageTokens(imagesOf(post))),
  thinking: round(thinkPre * thinkWeight),
  skillBodies: round((pre.totals.skillBodyChars - post.totals.skillBodyChars) * tokPerTextChar),
  notices: round((pre.totals.noticeChars - post.totals.noticeChars) * tokPerTextChar),
  briefs: round(inputCharsCut('briefs') * tokPerTextChar),
  messages: round(inputCharsCut('messages') * tokPerTextChar),
  fileBodies: round(inputCharsCut('fileBodies') * tokPerTextChar),
  attachments: round(attCharsRemoved * tokPerTextChar),
  toolsUnloaded: 0,
  promptsAdded: -round((post.totals.promptChars + post.totals.otherMetaChars - pre.totals.promptChars - pre.totals.otherMetaChars) * tokPerTextChar),
}

// ---- Notices from background tasks and subagents: is each one still in the conversation?
const postText = JSON.stringify(postRows.map((r) => r.message ?? ''))
const notices = { before: 0, after: 0, chars: 0, charsLost: 0 }
for (const r of preRows) {
  if (r.attachment?.type !== 'queued_command') continue
  const prompt = String(r.attachment.prompt ?? '')
  if (!prompt.includes('<task-id>')) continue
  const body = (prompt.match(/<result>([\s\S]{20,80})/) ?? prompt.match(/<summary>([^<]{10,80})/) ?? [])[1]
  if (!body) continue
  notices.before++
  notices.chars += prompt.length
  if (postText.includes(JSON.stringify(body).slice(1, -1))) notices.after++
  else notices.charsLost += prompt.length
}

// ---- Request shape: tools whose schemas were loaded before and are not after.
const shapes = new Map(rows.filter((r) => r.type === 'api-request-shape').map((r) => [r.shapeHash, r.shape]))
const reqs = rows.map((r, i) => ({ r, i })).filter(({ r }) => r.type === 'api-request')
const reqBefore = [...reqs].reverse().find(({ i }) => i < B)?.r
const reqAfter = reqs.find(({ i }) => i > B)?.r
const toolsOf = (q) => new Map((shapes.get(q?.shapeHash)?.tools ?? []).map((t) => [t.name, JSON.stringify(t).length]))
const tb = toolsOf(reqBefore), ta = toolsOf(reqAfter)
const toolsUnloaded = [...tb].filter(([n]) => !ta.has(n)).map(([name, chars]) => ({ name, chars }))
parts.toolsUnloaded = round(toolsUnloaded.reduce((a, t) => a + t.chars, 0) * tokPerTextChar)
parts.unexplained = freed - Object.values(parts).reduce((a, v) => a + v, 0)

// ---- Regret: what the agent fetched again after the prune.
const cutItems = items.filter((it) => it.fate !== 'whole' && it.fate !== 'shortened-earlier')
const cutByFile = new Map()
for (const it of cutItems) if (it.file) cutByFile.set(norm(it.file), [...(cutByFile.get(norm(it.file)) ?? []), it])
const cutCommands = new Map(cutItems.filter((it) => !it.file).map((it) => [`${it.tool}:${JSON.stringify(it.input)}`, it]))
const drawer = norm(`${file.replace(/\.jsonl$/, '')}/pruned`)
// Lines that only the removed part of a shortened result held.
const removedOwner = new Map()
const stillThere = new Set()
for (const it of items) for (const k of keysOf(it.fate === 'placeholder' ? '' : it.after)) stillThere.add(k)
for (const it of cutItems) for (const k of keysOf(it.before)) if (!stillThere.has(k) && !removedOwner.has(k)) removedOwner.set(k, it)
const postUses = []
const postResults = new Map()
for (let i = firstPost.i; i < END; i++) {
  const r = rows[i]
  if (!r.uuid || r.isSidechain) continue
  if (r.type === 'assistant' && r.message?.model !== '<synthetic>') for (const b of blocksOf(r)) if (b.type === 'tool_use') postUses.push({ id: b.id, tool: b.name, input: b.input ?? {}, i })
  if (r.type === 'user') for (const b of blocksOf(r)) if (b.type === 'tool_result' && !postResults.has(b.tool_use_id)) postResults.set(b.tool_use_id, { text: resultText(b), images: resultImages(b).length })
}
const regret = { callsAfter: postUses.length, byTool: {}, reads: 0, readsOfImages: 0, rereadsOfCutFile: [], rerunsOfCutCommand: [], drawerReads: [], skillCalls: [], toolSearches: [], broughtBack: { results: 0, chars: 0, ofCutItems: 0 } }
const backItems = new Set()
for (const u of postUses) {
  regret.byTool[u.tool] = (regret.byTool[u.tool] ?? 0) + 1
  const res = postResults.get(u.id)
  const target = typeof u.input.file_path === 'string' ? norm(u.input.file_path) : undefined
  if (u.tool === 'Read') { regret.reads++; if (res?.images) regret.readsOfImages++ }
  if (u.tool === 'Skill') regret.skillCalls.push(u.input.skill)
  if (u.tool === 'ToolSearch') regret.toolSearches.push(u.input.query)
  if (target?.startsWith(drawer)) regret.drawerReads.push(u.input.file_path)
  else if (u.tool === 'Read' && target && cutByFile.has(target)) regret.rereadsOfCutFile.push({ file: u.input.file_path, cut: cutByFile.get(target).map((it) => it.fate).join('+'), chars: res?.text.length ?? 0, image: !!res?.images })
  const key = `${u.tool}:${JSON.stringify(u.input)}`
  if (!target && cutCommands.has(key)) regret.rerunsOfCutCommand.push({ tool: u.tool, chars: res?.text.length ?? 0 })
  if (JSON.stringify(u.input).toLowerCase().replace(/\\\\/g, '/').includes(drawer)) regret.drawerReads.push(`${u.tool} input`)
  // Content of a removed part that a later result put back.
  let chars = 0
  for (const k of keysOf(res?.text ?? '')) { const it = removedOwner.get(k); if (it) { chars += k.length; backItems.add(it.toolId) } }
  if (chars) { regret.broughtBack.results++; regret.broughtBack.chars += chars }
}
regret.broughtBack.ofCutItems = backItems.size
regret.cutItems = cutItems.length
regret.distinctFilesReread = new Set(regret.rereadsOfCutFile.map((x) => norm(x.file))).size
// A file whose written body was shortened and that was read afterwards: what that cut gave back.
regret.rereadsOfCutBody = postUses.filter((u) => u.tool === 'Read' && typeof u.input.file_path === 'string' && cutBodyFiles.has(norm(u.input.file_path))).map((u) => ({ file: u.input.file_path, bodyChars: cutBodyFiles.get(norm(u.input.file_path)), chars: postResults.get(u.id)?.text.length ?? 0 }))
regret.cutBodies = { files: cutBodyFiles.size, filesReadAgain: new Set(regret.rereadsOfCutBody.map((x) => norm(x.file))).size, charsReadBack: regret.rereadsOfCutBody.reduce((a, x) => a + x.chars, 0) }

// ---- What the prune left alone: tool call inputs. Visible output tokens (billed output minus
// thinking) are exactly the assistant's text plus its tool calls.
const toolInputs = { byTool: {}, writes: { calls: 0, chars: 0, rewrittenLater: { calls: 0, chars: 0 }, touchedLater: { calls: 0, chars: 0 } } }
{
  const before = [...uses.values()].filter((u) => u.i < B)
  const lastWrite = new Map(), lastTouch = new Map()
  for (const u of before) if (typeof u.input.file_path === 'string' && (u.tool === 'Write' || u.tool === 'Edit')) { const f = norm(u.input.file_path); lastTouch.set(f, u.i); if (u.tool === 'Write') lastWrite.set(f, u.i) }
  for (const u of before) {
    const chars = JSON.stringify(u.input).length
    const t = (toolInputs.byTool[u.tool] ??= { calls: 0, chars: 0 })
    t.calls++
    t.chars += chars
    if (u.tool !== 'Write' || typeof u.input.file_path !== 'string') continue
    const f = norm(u.input.file_path), wr = toolInputs.writes
    wr.calls++
    wr.chars += chars
    if (lastWrite.get(f) > u.i) { wr.rewrittenLater.calls++; wr.rewrittenLater.chars += chars }
    if (lastTouch.get(f) > u.i) { wr.touchedLater.calls++; wr.touchedLater.chars += chars }
  }
}
// Counted from the session's start: no compaction answered by the plugin removes them.
const visiblePre = calls.filter((c) => c.i < B).reduce((a, c) => a + c.out - c.think, 0)
const injectedChars = (m) => Object.values(m.totals.attachments).reduce((a, x) => a + x.chars, 0) + m.totals.promptChars + m.totals.otherMetaChars + m.totals.skillBodyChars + m.totals.noticeChars
const remaining = {
  total: firstPost.ctx,
  cachedPrefixSystemAndTools: firstPost.read,
  // Less what was cut from briefs, messages and file bodies, which are tool call inputs.
  assistantTextAndToolCalls: visiblePre - parts.briefs - parts.messages - parts.fileBodies,
  toolResults: round((post.totals.resultChars - placeholderChars) * tokPerResultChar),
  injectedText: round(injectedChars(post) * tokPerTextChar),
}
remaining.rest = remaining.total - remaining.cachedPrefixSystemAndTools - remaining.assistantTextAndToolCalls - remaining.toolResults - remaining.injectedText
const errorsAfter = {}
for (let i = firstPost.i; i < END; i++) if (rows[i].type === 'user' && rows[i].uuid) for (const b of blocksOf(rows[i])) if (b.type === 'tool_result' && b.is_error) { const t = uses.get(b.tool_use_id)?.tool ?? '?'; errorsAfter[t] = (errorsAfter[t] ?? 0) + 1 }
const pace = { tokensPerCallBefore: round((lastPre.ctx - preCalls[0].ctx) / (preCalls.length - 1)), tokensPerCallAfter: round((postCalls.at(-1).ctx - firstPost.ctx) / Math.max(1, postCalls.length - 1)) }

// ---- Regrowth after the prune.
const lastCall = postCalls.at(-1)
const grown = { resultChars: 0, images: 0, megapixels: 0, unsizedImages: 0, textChars: 0, visibleOut: 0, thinking: 0 }
for (const s of steps.filter((x) => x.side === 'post')) { grown.resultChars += s.resultChars; grown.images += s.images; grown.megapixels += s.megapixels; grown.unsizedImages += s.unsizedImages; grown.textChars += s.textChars; grown.visibleOut += s.visible; grown.thinking += s.think }
const regrowth = {
  from: firstPost.ctx, to: lastCall.ctx, tokens: lastCall.ctx - firstPost.ctx, calls: postCalls.length - 1,
  added: grown,
  estimatedTokens: {
    images: round(grown.megapixels * (w.megapixels ?? 1333) + grown.unsizedImages * (w.unsizedImages ?? 1000)), resultText: round(grown.resultChars * tokPerResultChar),
    assistantVisible: grown.visibleOut, thinking: round(grown.thinking * thinkWeight), injectedText: round(grown.textChars * tokPerTextChar),
  },
  contentBroughtBackChars: regret.broughtBack.chars,
}

// ---- Cost of the rewrite, in units of one uncached input token. Cache prices are the public
// multipliers (1-hour write 2x, 5-minute write 1.25x, read 0.1x), not read from this transcript.
const WRITE = firstPost.write1h ? 2 : 1.25
const READ = 0.1
const idle = (Date.parse(firstPost.ts) - Date.parse(lastPre.ts)) / 1000
// Past its lifetime the cache is gone: the next call writes the whole context, pruned or not,
// and a prune then makes that write smaller instead of adding one.
const cacheWasCold = idle > (firstPost.write1h ? 3600 : 300)
const paid = firstPost.write * WRITE + firstPost.read * READ
const wouldHavePaid = lastPre.ctx * (cacheWasCold ? WRITE : READ)
const perCallSaving = freed * READ
const cost = {
  firstCallAfter: { cacheWrite: firstPost.write, cacheRead: firstPost.read, ttl: firstPost.write1h ? '1h' : '5m' },
  secondsSinceLastCall: round(idle),
  cacheWasCold,
  extraForTheRewrite: round(paid - wouldHavePaid),
  savedPerLaterCall: round(perCallSaving),
  callsToBreakEven: paid > wouldHavePaid ? round((paid - wouldHavePaid) / perCallSaving, 1) : 0,
  callsAfter: postCalls.length - 1,
  netOverTheSession: round(perCallSaving * (postCalls.length - 1) - (paid - wouldHavePaid)),
}

// ---- What the person saw: the toast is rebuilt from the plugin's own wording.
const shortenedChars = (byFate.shortened?.charsBefore ?? 0) - (byFate.shortened?.charsAfter ?? 0)
const boundary = rows[B].compactMetadata ?? {}
const seen = {
  trigger: boundary.trigger, engineTokensBefore: boundary.preTokens, engineTokensAfterEstimate: boundary.postTokens, durationMs: boundary.durationMs,
  toastOpening: `compact-by-pruning: ${byFate.shortened?.results ?? 0} tool results shortened (~${Math.round(shortenedChars / 2.2).toLocaleString('en')} tokens)`,
  imagesRemoved: (byFate['image-removed']?.results ?? 0) + (byFate['emptied-and-called-an-image']?.results ?? 0),
  hookEstimateOfShare: round(shortenedChars / 2.2 / lastPre.ctx, 3),
}
// From v0.3 the hook's estimate also counts the thinking that is dropped, sized from the
// signatures, and what is cut from notices and briefs. Rebuilt here with the plugin's constants.
{
  const textChars = shortened.notices.charsBefore - shortened.notices.charsAfter + inputCharsCut('briefs') + inputCharsCut('messages') + inputCharsCut('fileBodies')
  // Thinking as the plugin sizes it: each signature less its fixed 900 characters, at 3.5 a token.
  const tokens = Math.round(shortenedChars / 2.2 + textChars / 2.5) + Math.round(pre.totals.thinkingTokensFromSignatures)
  seen.hookEstimateWithThinkingAndText = { tokens, share: round(tokens / lastPre.ctx, 3), signatureCharsPerThinkingToken: thinkPre ? round(pre.totals.thinkingSignatureChars / thinkPre, 2) : null }
}

const strip = (m) => m.totals
console.log(JSON.stringify({
  session: id, compaction: nth, transcript: file, asOf: postCalls.at(-1).ts,
  tokens: { before: lastPre.ctx, after: firstPost.ctx, freed, share: round(freed / lastPre.ctx, 3), last: lastCall.ctx, callsBefore: preCalls.length, callsAfter: postCalls.length },
  content: { before: strip(pre), after: strip(post) },
  results: byFate,
  shortened,
  placeholders: placeholders.map((t) => ({ tool: uses.get(t)?.tool, chars: pre.results.get(t)?.text.length })),
  lost: {
    skillBodies: { before: pre.totals.skillBodies, after: post.totals.skillBodies, chars: pre.totals.skillBodyChars },
    notices,
    attachments: attDelta,
    toolsUnloaded,
    thinkingBlocks: { before: pre.totals.thinkingBlocks, after: post.totals.thinkingBlocks, engineReport: postRows.find((r) => r.attachment?.type === 'thinking_drop')?.attachment ?? rows.slice(B, firstPost.i).find((r) => r.attachment?.type === 'thinking_drop')?.attachment ?? null },
  },
  weights: { fit: weights && Object.fromEntries(Object.entries(weights).map(([k, v]) => [k, round(v, 4)])), fitByImageCount: weightsByCount && Object.fromEntries(Object.entries(weightsByCount).map(([k, v]) => [k, round(v, 4)])), tokensPerImageOnlySteps: { median: round(median(imageOnly) ?? 0), samples: imageOnly.length }, thinkingRetained: { value: thinkRetained && round(thinkRetained, 3), steps: thinkOnly.length }, charsPerToken: { results: round(1 / tokPerResultChar, 2), text: round(1 / tokPerTextChar, 2) }, thinkingTokensBilledBefore: thinkPre },
  freedSplit: parts,
  remaining, toolInputs, pace, errorsAfter,
  regret: { ...regret, rereadsOfCutFile: regret.rereadsOfCutFile.slice(0, 40) },
  regrowth, cost, seen,
}, null, 2))
