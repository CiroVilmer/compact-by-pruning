#!/usr/bin/env node
// What the model is really sent after a prune, read from a dump written by e2e/probe.
//
//   node e2e/request.mjs <dump.json>
// Prints one summary line; exits 1 when a call does not have its result in the next message
// (the engine then sends a placeholder in its place) or when a reply is in a message twice.
import fs from 'node:fs'

const file = process.argv[2]
if (!file || !fs.existsSync(file)) { console.log(`no dump at ${file}`); process.exit(2) }
const { api } = JSON.parse(fs.readFileSync(file, 'utf8'))
if (!Array.isArray(api)) { console.log(`the request could not be read: ${JSON.stringify(api).slice(0, 200)}`); process.exit(2) }

const MISSING = 'Tool result missing due to internal error'
const blocksOf = (m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [])
const inside = (b) => (Array.isArray(b.content) ? b.content : [])
const textOf = (b) => (typeof b.content === 'string' ? b.content : inside(b).map((x) => x.text ?? '').join('\n'))
const all = api.flatMap((m, at) => blocksOf(m).map((b) => ({ ...b, at, role: m.role })))
const results = all.filter((b) => b.type === 'tool_result')
const calls = all.filter((b) => b.type === 'tool_use')
const answered = new Map(results.map((r) => [r.tool_use_id, r]))
// A call is answered when its result is in the very next message.
const unanswered = calls.filter((c) => answered.get(c.id)?.at !== c.at + 1)
const perMessage = api.map((m) => blocksOf(m).filter((b) => b.type === 'tool_use').length)
const skills = all.filter((b) => b.type === 'text' && /^Base directory for this skill:/.test(b.text))
// A skill body is in place when the message that holds it, or the one before, holds what loaded
// it: the result of a Skill call, or the prompt of a slash command.
const launched = (at) => all.some((b) => (b.at === at || b.at === at - 1) && ((b.type === 'tool_result' && /^Launching skill:/.test(textOf(b))) || (b.type === 'text' && b.text.includes('<command-name>/'))))
const placeholders = results.filter((r) => textOf(r).includes(MISSING)).length
// A notice from a background task: appended to a tool result, or a block of its own.
const notices = all.reduce((n, b) => n + ((b.type === 'tool_result' ? textOf(b) : b.type === 'text' ? b.text : '').split('<task-notification>\n<task-id>').length - 1), 0)
// The same text twice in one assistant message: a kept reply gathered with its stored original.
const repeated = api.filter((m) => { const texts = blocksOf(m).filter((b) => b.type === 'text').map((b) => b.text); return m.role === 'assistant' && new Set(texts).size < texts.length }).length
const chars = (list, of) => list.reduce((n, b) => n + of(b).length, 0)
const own = all.filter((b) => b.type === 'text' && !/^\s*<system-reminder>/.test(b.text))
console.log(JSON.stringify({
  messages: api.length,
  calls: calls.length,
  results: results.length,
  placeholders,
  callsWithoutResultNext: unanswered.length,
  repliesSentTwice: repeated,
  mostCallsInOneMessage: Math.max(0, ...perMessage),
  messagesWithSeveralCalls: perMessage.filter((n) => n > 1).length,
  skillBodies: skills.length,
  skillBodiesInPlace: skills.filter((s) => s.role === 'user' && launched(s.at)).length,
  backgroundNotices: notices,
  shortenedNotices: all.filter((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? textOf(b) : '').includes('[compact-by-pruning: a background task reported here')).length,
  briefs: calls.filter((c) => typeof c.input?.prompt === 'string').length,
  shortenedBriefs: calls.filter((c) => typeof c.input?.prompt === 'string' && c.input.prompt.includes('characters of this brief were removed')).length,
  fileBodies: calls.filter((c) => c.name === 'Write' && typeof c.input?.content === 'string').length,
  shortenedFileBodies: calls.filter((c) => c.name === 'Write' && typeof c.input?.content === 'string' && c.input.content.includes('characters of this file body were removed')).length,
  shortened: results.filter((r) => textOf(r).includes('[compact-by-pruning:')).length,
  images: results.reduce((n, r) => n + inside(r).filter((x) => x.type === 'image').length, 0),
  toolReferences: results.reduce((n, r) => n + inside(r).filter((x) => x.type === 'tool_reference').length, 0),
  thinking: all.filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking').length,
  resultChars: chars(results, textOf),
  textChars: chars(own, (b) => b.text),
}))
process.exit(placeholders || unanswered.length || repeated ? 1 : 0)
