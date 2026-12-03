// The pruning itself, as pure functions over the message list a `session.compact` hook is handed.
// No engine calls here, so it runs under plain Node in the tests and the bench.
//
// What it never does: rewrite, reorder or remove what the user typed or what the assistant said.
// A notice from a background task is a user row, and a brief or a later message to a subagent is
// something the assistant wrote, but none is one of those: they are shortened when old and large.
// The body of a file the assistant wrote stays whole unless a setting asks otherwise, and then
// only for prose files: the agent rewrites code from what it wrote before.
//
// What the engine forces (found in the end-to-end runs, see the design document):
//   - A message handed back with its `handle` is kept whole; one without is rebuilt from its
//     text and tool blocks, which is what drops its thinking.
//   - A kept assistant row keeps the id of the response it came from. When the session is
//     resumed the engine gathers every stored block with that id, the ones from before the
//     compaction too: the reply goes out twice and its thinking comes back. So no assistant
//     row keeps its handle. A kept prompt has no such id, and the engine keeps what it injected
//     after it (a skill run as a slash command) by itself.
//   - A tool-result row handed back with its handle stays attached to the ORIGINAL row of its
//     call, and through it to the whole original conversation, whether or not that call row was
//     kept too. So no tool-result row ever keeps its handle here, and neither does a call row.
//   - A rebuilt tool result is text only. An image it held is gone, and a note says so.
//
//   - A thinking block is bound to everything sent before it. Once an older message is rebuilt,
//     the blocks after it fail the API's prefix check (a 400 error on some models), so none is
//     handed back. Anthropic's rule for a client that cuts older turns is the same.
//   - Rebuilt rows are sent as one message each. A call has to be followed at once by its result.
//
// Before the protected tail: large old tool results, notices from background tasks, and briefs
// and messages to subagents are shortened to a head plus a note saying where the rest is. In the
// tail nothing is shortened.
// Everywhere: prompts keep their handles, assistant rows are rebuilt, thinking rows are dropped,
// duplicate rows removed, each result is sent right after its call, and the calls of one
// response go back as one message.

export type ToolUse = {
  tool_use_id: string
  tool: string
  input: Record<string, unknown>
  result?: unknown
  text?: string
  isError?: true
}
export type ToolResult = { tool_use_id: string; text: string; isError: boolean; result?: unknown }
export type Message = {
  role: 'user' | 'assistant'
  text: string
  toolUses: ToolUse[]
  toolResults?: ToolResult[]
  handle?: string
  uuid?: string
}

export type Options = {
  /** Messages at the end in which no tool result is shortened (about ten API calls). */
  keepNewestMessages: number
  /** Newest tool output, in characters, that is never shortened (about 40K tokens). */
  protectToolOutputChars: number
  /** Results below this size are not worth shortening. */
  minDropChars: number
  /** Characters of a shortened result that stay in place. */
  headChars: number
  /** Tools whose results always stay whole: a subagent's report is the work it was asked for. */
  keepTools: readonly string[]
  /**
   * How calls the model made together are handed back: `batch` puts the calls of one response
   * in one message and their results in the next, as the request had them and as the API
   * documents parallel calls; `pair` gives every call its own message followed by its result.
   * `batch` needs the request (readRequest) to know which calls went together, and is `pair`
   * without it.
   */
  calls: 'pair' | 'batch'
  /**
   * The bodies of files in old Write calls: `off` leaves every one whole, `prose` shortens the
   * ones written to prose files, `prose-small` only those under `smallBodyChars`. On real
   * sessions the agent used one prose body in ten again and never rewrote one from memory;
   * for code it was up to one in two.
   */
  writeBodies: 'off' | 'prose' | 'prose-small'
  /**
   * Messages at the end in which no file body is shortened (about fifty API calls): a document
   * written lately is still being worked from.
   */
  keepNewestBodyMessages: number
  /** With `prose-small`, a body of this size or more stays whole. */
  smallBodyChars: number
}

export const DEFAULTS: Options = {
  keepNewestMessages: 30,
  protectToolOutputChars: 100_000,
  minDropChars: 1500,
  headChars: 300,
  keepTools: ['Agent', 'Task'],
  calls: 'batch',
  writeBodies: 'off',
  keepNewestBodyMessages: 150,
  smallBodyChars: 12_000,
}

/** Tools that start a subagent: the `prompt` they are passed is its brief. */
const BRIEF_TOOLS = new Set(['Agent', 'Task'])
/** The fields that hold a message to a running subagent; the engine keeps a copy in the second. */
const MESSAGE_FIELDS = ['message', 'content'] as const
/** What the assistant told a subagent after its brief. */
const messageOf = (use: ToolUse): string | undefined => {
  if (use.tool !== 'SendMessage') return undefined
  for (const field of MESSAGE_FIELDS) if (typeof use.input[field] === 'string') return use.input[field] as string
  return undefined
}
/** Files whose body is prose: a plan, a spec, notes. */
const PROSE_FILE = /\.(md|mdx|txt)$/i
/** How every note this plugin leaves in a conversation begins. */
const NOTE = '[compact-by-pruning:'
/**
 * A row that is a notice from a background task or a subagent and nothing else. Such a notice
 * arrives as a user row when the task ends between turns; the words are the task's. A prompt that
 * quotes one does not start with it.
 */
const isNotice = (m: Message): boolean => m.role === 'user' && (m.toolResults?.length ?? 0) === 0 && /^\s*<task-notification>\s*<task-id>/.test(m.text)

/** Tools whose output is a file on disk: a wrong cut costs one more Read. */
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit'])

export type Truncation = { tool_use_id: string; tool: string; text: string; file?: string }
/** Text other than a tool result that a prune shortens: `key` names its saved copy. */
export type Cut = { key: string; text: string }
export type Plan = {
  tail: number
  /** Tool results to shorten, by tool_use_id. */
  truncations: Map<string, Truncation>
  /** Notices from background tasks to shorten, by the position of their row. */
  notices: Map<number, Cut>
  /** Briefs to subagents to shorten, by the tool_use_id of the call that sent them. */
  briefs: Map<string, Cut>
  /** Later messages to subagents to shorten, by the tool_use_id of the call that sent them. */
  messages: Map<string, Cut>
  /** Bodies of prose files to shorten, by the tool_use_id of the Write that held them. */
  bodies: Map<string, Cut & { file: string }>
  /**
   * Notices carried inside tool results to shorten, by their `key`: the tool_use_id of the
   * result and the notice's position among what follows its output.
   */
  carried: Map<string, Cut>
}
export type Stats = {
  messagesBefore: number
  messagesAfter: number
  rebuilt: number
  thinkingRowsDropped: number
  duplicatesDropped: number
  resultsShortened: number
  resultsKeptUnsaved: number
  charsRemoved: number
  imagesRemoved: number
  imagesRemovedInTail: number
  /** What the removed images weighed, in tokens: sized from their dimensions where known. */
  imageTokensRemoved: number
  toolSearchesCleared: number
  injectedKept: number
  injectedChars: number
  noticesShortened: number
  /** Notices shortened inside tool results; `noticesShortened` counts the ones in rows of their own. */
  carriedNoticesShortened: number
  briefsShortened: number
  messagesShortened: number
  bodiesShortened: number
  /** Characters removed from notices and from what tools were passed; `charsRemoved` counts tool results. */
  textCharsRemoved: number
  /** The same, by kind: the four add up to `textCharsRemoved`. */
  noticeCharsRemoved: number
  briefCharsRemoved: number
  messageCharsRemoved: number
  bodyCharsRemoved: number
}

const isImage = (x: unknown): boolean =>
  typeof x === 'object' && x !== null && (x as { type?: unknown }).type === 'image'
/**
 * What an image of unknown size is counted as, in tokens: on four real prunes the images
 * removed weighed 1,300 to 2,000 each.
 */
export const IMAGE_TOKENS_UNSIZED = 1400
/** An image costs about its displayed width times height over 750, in tokens. */
const PIXELS_PER_TOKEN = 750
/** What the images of a tool result weigh in context. A read file says how large it is shown. */
export function imageTokens(result: unknown): number {
  const shown = (result as { file?: { dimensions?: { displayWidth?: unknown; displayHeight?: unknown } } } | undefined)?.file?.dimensions
  if (isImage(result) && typeof shown?.displayWidth === 'number' && typeof shown.displayHeight === 'number') return Math.round((shown.displayWidth * shown.displayHeight) / PIXELS_PER_TOKEN)
  const images = Array.isArray(result) ? result.filter(isImage).length : 1
  return Math.max(1, images) * IMAGE_TOKENS_UNSIZED
}
/** A result that holds something a text rebuild cannot carry. */
export function holdsImage(r: ToolResult): boolean {
  if (isImage(r.result)) return true
  if (Array.isArray(r.result) && r.result.some(isImage)) return true
  // A result with no text at all only makes sense as non-text content.
  return r.text.trim().length === 0 && !r.isError
}

/**
 * The tools a ToolSearch result loaded, when the result is nothing but that: its content is a
 * reference with no text, which a text rebuild cannot carry, so the prune unloads them.
 */
export function loadedTools(r: ToolResult, use: ToolUse | undefined): string[] | undefined {
  if (use?.tool !== 'ToolSearch' || r.isError || r.text.trim().length > 0) return undefined
  const matches = (r.result as { matches?: unknown } | undefined)?.matches
  return Array.isArray(matches) ? matches.filter((m): m is string => typeof m === 'string') : []
}

/** What stands in for the tools a ToolSearch result had loaded. */
export function toolSearchNote(tools: readonly string[]): string {
  const which = tools.length ? tools.join(', ') : 'the tools it found'
  return `[compact-by-pruning: this ToolSearch result had loaded ${which}. Freeing context unloaded what it loaded: run ToolSearch again first.]`
}

/** One message of the request, as `$.session.messages({ as: 'api' })` returns it. */
export type ApiMessage = { role: string; content: unknown }
export type Request = {
  /** tool_use_id to the injected text that followed that call's result, in order. */
  after: Map<string, string[]>
  /** tool_use_id to the injected text the request holds inside that call's result, in order. */
  inside: Map<string, string[]>
  /** Injected text next to tool results that is not kept: listings, reminders, hook output. */
  left: { blocks: number; chars: number }
  /** tool_use_id to the position of the assistant message that made the call. */
  batchOf: Map<string, number>
  /**
   * Characters of the signatures of every thinking block. Thinking is not readable, but its
   * signature grows with it: 4.35 to 4.53 characters per billed thinking token on the three real
   * sessions measured.
   */
  thinkingChars: number
  /**
   * What that thinking weighs in context, in tokens, sized block by block. A signature is not
   * proportional to its thinking: it is about 900 characters whatever the block holds, plus 3.5
   * for each token. A flat ratio counted that fixed part as thinking and ran up to 30% over on
   * sessions that think in many short blocks; this is within 7% on nine real prunes.
   */
  thinkingTokens: number
}

/** The part of a thinking block's signature that does not grow with the thinking, in characters. */
const SIGNATURE_FIXED_CHARS = 900
/** Characters a signature grows by for each token of thinking. */
const SIGNATURE_CHARS_PER_TOKEN = 3.5
const thinkingTokensOf = (signatureChars: number): number => Math.max(0, (signatureChars - SIGNATURE_FIXED_CHARS) / SIGNATURE_CHARS_PER_TOKEN)

/**
 * Injected text worth keeping, by how the engine opens it. Anything else the engine puts next
 * to a tool result it either sends again after a compaction (listings, instructions) or is a
 * note about one moment (hook output, reminders).
 */
const INJECTED_KEPT: readonly RegExp[] = [
  // The body of a loaded skill.
  /^Base directory for this skill:/,
  // A background task or subagent reporting back.
  /^<system-reminder>\s*\[SYSTEM NOTIFICATION - NOT USER INPUT\]/,
  // What the user typed while the agent was working.
  /^<system-reminder>\s*The user sent a new message while you were working:/,
]

const isKept = (text: string): boolean => INJECTED_KEPT.some((opening) => opening.test(text))
/** How a notice from a background task opens when the engine puts it inside a tool result. */
const NOTICE_INSIDE = /^<system-reminder>\s*\[SYSTEM NOTIFICATION - NOT USER INPUT\]/
/** Where one injected block ends and the next begins inside a tool result. */
const INJECTED_BREAK = /\n\n(?=<system-reminder>\n)/

/**
 * Splits a tool result into the tool's own output and what was appended to it: a notice that
 * arrives while a tool runs is not a block of its own, the request puts it at the end of that
 * tool's result. After a prune the rows hold both, so this is also how a later prune tells them
 * apart: `own` ends where the first block worth keeping begins.
 */
export function splitInjected(text: string): { own: string; tail: string[] } {
  const parts = text.split(INJECTED_BREAK)
  const first = parts.findIndex((part, k) => k > 0 && isKept(part))
  return first === -1 ? { own: text, tail: [] } : { own: parts.slice(0, first).join('\n\n'), tail: parts.slice(first) }
}

/**
 * What follows a result's own output: what an earlier prune carried inside it, then what the
 * request holds there now and the rows do not, in that order. Planning and applying both read
 * it here, so a part has the same position in both.
 */
function appendedTo(r: ToolResult, inside?: ReadonlyMap<string, readonly string[]>): { own: string; appended: string[]; fresh: string[] } {
  const { own, tail } = splitInjected(r.text)
  const fresh = (inside?.get(r.tool_use_id) ?? []).filter((extra) => !tail.includes(extra))
  return { own, appended: [...tail, ...fresh], fresh }
}

/**
 * Reads from the request what the rows handed to the hook do not say: the text the engine
 * injected next to tool results and inside them, and which calls were made in the same
 * response. A compaction answered by a hook does not put injected text back, so the pruner has
 * to.
 * @param rows the rows handed to the hook: a result's text there is the tool's output alone,
 *   which is how the part the request appended to it is told from the output.
 */
export function readRequest(api: readonly ApiMessage[], rows: readonly Message[] = []): Request {
  const after = new Map<string, string[]>()
  const inside = new Map<string, string[]>()
  const left = { blocks: 0, chars: 0 }
  const batchOf = new Map<string, number>()
  const own = new Map<string, string>()
  for (const m of rows) for (const r of m.toolResults ?? []) if (!own.has(r.tool_use_id)) own.set(r.tool_use_id, r.text)
  let thinkingChars = 0
  let thinkingTokens = 0
  const thought = (chars: number): void => {
    thinkingChars += chars
    thinkingTokens += thinkingTokensOf(chars)
  }
  api.forEach((m, position) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return
    for (const b of m.content as { type?: unknown; id?: unknown; signature?: unknown; data?: unknown }[]) {
      if (b?.type === 'tool_use' && typeof b.id === 'string') batchOf.set(b.id, position)
      else if (b?.type === 'thinking' && typeof b.signature === 'string') thought(b.signature.length)
      else if (b?.type === 'redacted_thinking' && typeof b.data === 'string') thought(b.data.length)
    }
  })
  for (const m of api) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue
    // Only text after a tool result: what follows a prompt the engine keeps by itself.
    let anchor: string | undefined
    for (const b of m.content as { type?: unknown; text?: unknown; tool_use_id?: unknown; content?: unknown }[]) {
      if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        anchor = b.tool_use_id
        // What the request holds past the tool's own output was appended by the engine.
        // A result that is a list of blocks (an image, a subagent's launch) gets each appended
        // text as a block of its own: joined with a blank line they read like a text result, where
        // a blank line comes before each. An image block has no text.
        const sent = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? (b.content as { text?: unknown }[]).map((x) => (typeof x?.text === 'string' ? x.text : '')).join('\n\n') : ''
        const output = own.get(anchor)
        const appended = output !== undefined && sent.startsWith(output) ? sent.slice(output.length).split(INJECTED_BREAK) : splitInjected(sent).tail
        for (const part of appended) {
          if (isKept(part)) inside.set(anchor, [...(inside.get(anchor) ?? []), part])
          else if (part.trim()) {
            left.blocks++
            left.chars += part.length
          }
        }
      }
      if (b?.type !== 'text' || typeof b.text !== 'string' || anchor === undefined) continue
      const text = b.text
      if (isKept(text)) after.set(anchor, [...(after.get(anchor) ?? []), text])
      else {
        left.blocks++
        left.chars += text.length
      }
    }
  }
  return { after, inside, left, batchOf, thinkingChars, thinkingTokens: Math.round(thinkingTokens) }
}

/**
 * Decides where the tail starts and what to shorten. Nothing is changed yet.
 * @param request what readRequest found inside tool results: a notice that arrived while a tool
 *   ran is not in the rows until a prune has carried it there.
 */
export function planPrune(messages: readonly Message[], options: Options = DEFAULTS, request: { inside?: ReadonlyMap<string, readonly string[]> } = {}): Plan {
  const results = new Map<string, { index: number; result: ToolResult }>()
  messages.forEach((m, index) => {
    for (const result of m.toolResults ?? []) results.set(result.tool_use_id, { index, result })
  })

  // The tail starts at a user prompt or right after tool results, and never while a call is
  // still waiting for its result: only complete exchanges are shortened.
  const open: number[] = []
  // By id, so a call row the engine hands over twice is still one pending call.
  const waiting = new Set<string>()
  messages.forEach((m, index) => {
    open[index] = waiting.size
    if (m.role === 'assistant') for (const use of m.toolUses) if ((results.get(use.tool_use_id)?.index ?? Infinity) > index) waiting.add(use.tool_use_id)
    for (const result of m.toolResults ?? []) waiting.delete(result.tool_use_id)
  })
  const hasResults = (m: Message | undefined): boolean => (m?.toolResults?.length ?? 0) > 0
  const safe = (t: number): boolean => {
    const m = messages[t]
    if (t === 0 || !m) return true
    if (open[t] !== 0) return false
    return m.role === 'user' ? !hasResults(m) : hasResults(messages[t - 1])
  }
  let tail = Math.max(0, messages.length - options.keepNewestMessages)
  while (!safe(tail)) tail--

  const calls: { index: number; use: ToolUse }[] = []
  const seen = new Set<string>()
  messages.forEach((m, index) => {
    if (m.role !== 'assistant') return
    for (const use of m.toolUses) {
      if (seen.has(use.tool_use_id)) continue
      seen.add(use.tool_use_id)
      calls.push({ index, use })
    }
  })
  // The output alone: a notice carried inside a result by an earlier prune is not the tool's.
  const outputOf = (use: ToolUse): string => splitInjected(results.get(use.tool_use_id)?.result.text ?? use.text ?? '').own

  const recent = new Set<string>()
  let protectedChars = 0
  for (let k = calls.length - 1; k >= 0 && protectedChars < options.protectToolOutputChars; k--) {
    protectedChars += outputOf(calls[k]!.use).length
    recent.add(calls[k]!.use.tool_use_id)
  }

  const truncations = new Map<string, Truncation>()
  for (const { index, use } of calls) {
    const found = results.get(use.tool_use_id)
    if (index >= tail || (found && found.index >= tail)) continue
    if (recent.has(use.tool_use_id) || options.keepTools.includes(use.tool)) continue
    // A failure is evidence the agent still learns from; it stays.
    if (found?.result.isError || use.isError) continue
    const text = outputOf(use)
    if (text.length < options.minDropChars) continue
    const file = FILE_TOOLS.has(use.tool) && typeof use.input.file_path === 'string' ? use.input.file_path : undefined
    truncations.set(use.tool_use_id, { tool_use_id: use.tool_use_id, tool: use.tool, text, ...(file ? { file } : {}) })
  }

  // Old notices from background tasks. What the assistant took from one it said in its own
  // words, which stay; measured on real sessions, no old notice had a line used again.
  const notices = new Map<number, Cut>()
  messages.forEach((m, index) => {
    if (index < tail && isNotice(m) && m.text.length >= options.minDropChars) notices.set(index, { key: `notice-${index}`, text: m.text })
  })
  // Old briefs to subagents: the instructions served their purpose when the subagent answered.
  // No other tool input is touched: a Write body is often the only copy of the file in context.
  const briefs = new Map<string, Cut>()
  for (const { index, use } of calls) {
    const brief = use.input.prompt
    if (index >= tail || !BRIEF_TOOLS.has(use.tool) || typeof brief !== 'string') continue
    if (brief.length >= options.minDropChars && !brief.includes(NOTE)) briefs.set(use.tool_use_id, { key: `${use.tool_use_id}.brief`, text: brief })
  }
  // Old messages to subagents: the same kind of text as a brief, and no line of one was used
  // again on real sessions.
  const sent = new Map<string, Cut>()
  for (const { index, use } of calls) {
    const text = messageOf(use)
    if (index >= tail || text === undefined) continue
    if (text.length >= options.minDropChars && !text.includes(NOTE)) sent.set(use.tool_use_id, { key: `${use.tool_use_id}.message`, text })
  }
  // File bodies, only when asked for and only prose. The file is on disk, so the note sends the
  // agent there. Code stays: its body is often what the agent rewrites the file from.
  const bodies = new Map<string, Cut & { file: string }>()
  const bodyTail = Math.min(tail, messages.length - options.keepNewestBodyMessages)
  if (options.writeBodies !== 'off') for (const { index, use } of calls) {
    const body = use.input.content
    const file = use.input.file_path
    if (index >= bodyTail || use.tool !== 'Write' || typeof body !== 'string' || typeof file !== 'string' || !PROSE_FILE.test(file)) continue
    if (body.length < options.minDropChars || body.includes(NOTE)) continue
    if (options.writeBodies === 'prose-small' && body.length >= options.smallBodyChars) continue
    bodies.set(use.tool_use_id, { key: `${use.tool_use_id}.body`, text: body, file })
  }
  // Old notices that arrived while a tool ran. They sit inside that tool's result, where a prune
  // carries them, and are shortened like the ones in rows of their own. A message the user typed
  // mid-turn travels the same way and is never touched.
  const carried = new Map<string, Cut>()
  for (const [id, { index, result }] of results) {
    if (index >= tail) continue
    appendedTo(result, request.inside).appended.forEach((part, k) => {
      if (NOTICE_INSIDE.test(part) && part.length >= options.minDropChars && !part.includes(NOTE)) carried.set(`${id}.carried-${k}`, { key: `${id}.carried-${k}`, text: part })
    })
  }
  return { tail, truncations, notices, briefs, messages: sent, bodies, carried }
}

/** Characters of a notice's summary that stay in its shortened form. */
const SUMMARY_CHARS = 160

/** What a shortened notice reads as: whose words it held, how the report began, where it is. */
export function shortenedNotice(text: string, savedAt: string, headChars: number): string {
  // The summary of a background command is its whole command line: it gets a short start too.
  const summary = text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim()
  const what = summary === undefined ? '' : ` (${summary.length > SUMMARY_CHARS ? `${summary.slice(0, SUMMARY_CHARS)}…` : summary})`
  const head = (text.match(/<result>([\s\S]*?)(<\/result>|$)/)?.[1] ?? '').trimStart().slice(0, headChars)
  const began = head ? ` Its report began:]\n${head}\n[` : ' '
  return `${NOTE} a background task reported here${what}. This is its notice, shortened to free context, not a message from the user.${began}${text.length - head.length} of ${text.length} characters were removed. The full notice is saved at ${savedAt}.]`
}

/**
 * What a notice shortened inside a tool result reads as: the same note, in the wrapper the
 * engine gave it, so that a later prune still tells it from the tool's own output.
 */
export function shortenedCarriedNotice(text: string, savedAt: string, headChars: number): string {
  return `<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n${shortenedNotice(text, savedAt, headChars)}\n</system-reminder>`
}

/** What a shortened brief reads as: its start, then where the rest went. */
export function shortenedBrief(text: string, savedAt: string, headChars: number): string {
  return `${text.slice(0, headChars)}\n${NOTE} ${text.length - headChars} of ${text.length} characters of this brief were removed to free context. The full brief is saved at ${savedAt}.]`
}

/** What a shortened message to a subagent reads as: its start, then where the rest went. */
export function shortenedMessage(text: string, savedAt: string, headChars: number): string {
  return `${text.slice(0, headChars)}\n${NOTE} ${text.length - headChars} of ${text.length} characters of this message to a subagent were removed to free context. The full message is saved at ${savedAt}.]`
}

/**
 * What a shortened file body reads as. The body is what was written at that moment and the file
 * may have changed since, so the note sends the agent to the file, not to the saved copy.
 */
export function shortenedBody(text: string, file: string, savedAt: string, headChars: number): string {
  return `${text.slice(0, headChars)}\n${NOTE} ${text.length - headChars} of ${text.length} characters of this file body were removed to free context. It is what was written then, not what the file holds now: read ${file} before changing it. The body as written is saved at ${savedAt}.]`
}

/** What a shortened result reads as: its start, then where the rest went. */
export function shortened(t: Truncation, savedAt: string | undefined, headChars: number): string {
  const removed = t.text.length - headChars
  const where = [
    t.file ? `Read ${t.file} again if you need it.` : '',
    savedAt ? `The full output is saved at ${savedAt}.` : '',
  ].filter(Boolean).join(' ')
  return `${t.text.slice(0, headChars)}\n[compact-by-pruning: ${removed} of ${t.text.length} characters of this ${t.tool} result were removed to free context. What is above is not the whole output. ${where}]`
}

/** What stands in for an image a rebuilt result cannot carry. */
export function imageNote(tool: string, file: string | undefined): string {
  return `[compact-by-pruning: this ${tool} result held an image, which was removed to free context. ${file ? `Read ${file} again to see it.` : 'It cannot be shown again; take a new one if you need it.'}]`
}

/**
 * Builds the pruned message list.
 * @param saved where each full text was saved: a result's by its tool_use_id, a notice's and a
 *   brief's by their `key`. A result that is neither saved nor a file on disk is left whole, and
 *   so is a notice or a brief that is not saved: there would be nowhere to get it back from.
 * @param request what readRequest found: injected text is handed back whole, in the same place,
 *   and with `calls: 'batch'` the calls of one response share a message.
 */
export function applyPrune(
  messages: readonly Message[],
  plan: Plan,
  saved: ReadonlyMap<string, string>,
  options: Options = DEFAULTS,
  request: { after?: ReadonlyMap<string, readonly string[]>; inside?: ReadonlyMap<string, readonly string[]>; batchOf?: ReadonlyMap<string, number> } = {},
): { messages: Message[]; stats: Stats } {
  const stats: Stats = {
    messagesBefore: messages.length,
    messagesAfter: 0,
    rebuilt: 0,
    thinkingRowsDropped: 0,
    duplicatesDropped: 0,
    resultsShortened: 0,
    resultsKeptUnsaved: 0,
    charsRemoved: 0,
    imagesRemoved: 0,
    imagesRemovedInTail: 0,
    imageTokensRemoved: 0,
    toolSearchesCleared: 0,
    injectedKept: 0,
    injectedChars: 0,
    noticesShortened: 0,
    carriedNoticesShortened: 0,
    briefsShortened: 0,
    messagesShortened: 0,
    bodiesShortened: 0,
    textCharsRemoved: 0,
    noticeCharsRemoved: 0,
    briefCharsRemoved: 0,
    messageCharsRemoved: 0,
    bodyCharsRemoved: 0,
  }
  const replacement = new Map<string, string>()
  for (const t of plan.truncations.values()) {
    const savedAt = saved.get(t.tool_use_id)
    if (!savedAt && !t.file) {
      stats.resultsKeptUnsaved++
      continue
    }
    const text = shortened(t, savedAt, options.headChars)
    if (text.length >= t.text.length) continue
    replacement.set(t.tool_use_id, text)
    stats.resultsShortened++
    stats.charsRemoved += t.text.length - text.length
  }

  const uses = new Map<string, ToolUse>()
  for (const m of messages) for (const t of m.toolUses) if (!uses.has(t.tool_use_id)) uses.set(t.tool_use_id, t)

  // What changes in what a tool was passed: the fields to replace, by the call's tool_use_id.
  // Nothing is shortened unless its full text was saved first.
  const edits = new Map<string, Record<string, string>>()
  const cutInput = (id: string, cut: Cut, fields: readonly string[], write: (savedAt: string) => string): number => {
    const savedAt = saved.get(cut.key)
    const text = savedAt ? write(savedAt) : cut.text
    if (text.length >= cut.text.length) return 0
    // Every field that holds this very text: the engine keeps a second copy of some.
    const input = uses.get(id)?.input ?? {}
    edits.set(id, Object.fromEntries(fields.filter((field) => input[field] === cut.text).map((field) => [field, text])))
    stats.textCharsRemoved += cut.text.length - text.length
    return cut.text.length - text.length
  }
  for (const [id, cut] of plan.briefs ?? []) {
    const removed = cutInput(id, cut, ['prompt'], (at) => shortenedBrief(cut.text, at, options.headChars))
    if (removed) stats.briefsShortened++
    stats.briefCharsRemoved += removed
  }
  for (const [id, cut] of plan.messages ?? []) {
    const removed = cutInput(id, cut, MESSAGE_FIELDS, (at) => shortenedMessage(cut.text, at, options.headChars))
    if (removed) stats.messagesShortened++
    stats.messageCharsRemoved += removed
  }
  for (const [id, cut] of plan.bodies ?? []) {
    const removed = cutInput(id, cut, ['content'], (at) => shortenedBody(cut.text, cut.file, at, options.headChars))
    if (removed) stats.bodiesShortened++
    stats.bodyCharsRemoved += removed
  }

  // Where each result first appears, and how many results of each row are still to be sent: a
  // result is sent right after its call, and the text of its row rides with the row's last one.
  type Placed = { index: number; result: ToolResult }
  const home = new Map<string, Placed>()
  const pending: number[] = []
  messages.forEach((m, index) => {
    for (const result of m.toolResults ?? []) {
      if (home.has(result.tool_use_id)) continue
      home.set(result.tool_use_id, { index, result })
      pending[index] = (pending[index] ?? 0) + 1
    }
  })

  const out: Message[] = []
  let run = new Set<string>()
  const callsSent = new Set<string>()
  const resultsSent = new Set<string>()
  // After an earlier prune the rows already hold what was injected then.
  const userTexts = messages.filter((m) => m.role === 'user' && m.text).map((m) => m.text)
  /**
   * The results of these calls as rebuilt rows: the texts of every row they complete and of what
   * was injected after them, and the results themselves.
   */
  const rebuild = (list: Placed[]): { texts: string[]; toolResults: ToolResult[] } => {
    const texts: string[] = []
    const toolResults = list.map(({ index, result: r }) => {
      resultsSent.add(r.tool_use_id)
      pending[index]!--
      if (pending[index] === 0 && messages[index]!.text) texts.push(messages[index]!.text)
      for (const extra of request.after?.get(r.tool_use_id) ?? []) {
        if (userTexts.some((t) => t.includes(extra))) continue
        texts.push(extra)
        stats.injectedKept++
        stats.injectedChars += extra.length
      }
      // What an earlier prune carried inside this result, then what the request holds there now.
      const { own, appended: whole, fresh } = appendedTo(r, request.inside)
      stats.injectedKept += fresh.length
      stats.injectedChars += fresh.reduce((n, extra) => n + extra.length, 0)
      // An old notice among them is shortened, once its full text is saved.
      const appended = whole.map((part, k) => {
        const cut = plan.carried?.get(`${r.tool_use_id}.carried-${k}`)
        const savedAt = cut && cut.text === part ? saved.get(cut.key) : undefined
        const short = savedAt ? shortenedCarriedNotice(part, savedAt, options.headChars) : part
        if (short.length >= part.length) return part
        stats.carriedNoticesShortened++
        stats.noticeCharsRemoved += part.length - short.length
        stats.textCharsRemoved += part.length - short.length
        return short
      })
      let text = replacement.get(r.tool_use_id) ?? own
      const loaded = loadedTools(r, uses.get(r.tool_use_id))
      if (loaded) {
        text = toolSearchNote(loaded)
        stats.toolSearchesCleared++
      } else if (holdsImage(r)) {
        const use = uses.get(r.tool_use_id)
        const file = use && FILE_TOOLS.has(use.tool) && typeof use.input.file_path === 'string' ? use.input.file_path : undefined
        text = [text.trim(), imageNote(use?.tool ?? 'tool', file)].filter(Boolean).join('\n')
        stats.imagesRemoved++
        stats.imageTokensRemoved += imageTokens(r.result)
        if (index >= plan.tail) stats.imagesRemovedInTail++
      }
      // Appended the way the request had it: after the output, a blank line before each.
      return { tool_use_id: r.tool_use_id, text: [text, ...appended].join('\n\n'), isError: r.isError }
    })
    return { texts, toolResults }
  }
  /** The newest batch, while nothing has been sent after it: a call of the same response joins it. */
  let open: { batch: number; calls: Message; results: Message | undefined; texts: string[]; end: number } | undefined
  /** One user row holding these results, right after the calls they answer. */
  const sendResults = (list: Placed[], into?: NonNullable<typeof open>): void => {
    const { texts, toolResults } = rebuild(list)
    if (into?.results) {
      into.results.toolResults!.push(...toolResults)
      into.texts.push(...texts)
      into.results.text = into.texts.join('\n')
    } else {
      const row: Message = { role: 'user', text: texts.join('\n'), toolUses: [], toolResults }
      out.push(row)
      if (into) {
        into.results = row
        into.texts = texts
      }
    }
  }
  messages.forEach((m, index) => {
    if (m.role === 'user') {
      run = new Set()
      const own = m.toolResults ?? []
      // A prompt keeps its handle: it may carry more than text, and the engine links it in place,
      // together with what it injected after it.
      if (own.length === 0) {
        // A notice from a background task is not the user's text: an old one is shortened.
        const cut = plan.notices?.get(index)
        const savedAt = cut && saved.get(cut.key)
        const text = cut && savedAt ? shortenedNotice(cut.text, savedAt, options.headChars) : undefined
        if (text !== undefined && text.length < m.text.length) {
          out.push({ role: 'user', text, toolUses: [] })
          stats.noticesShortened++
          stats.textCharsRemoved += m.text.length - text.length
          stats.noticeCharsRemoved += m.text.length - text.length
        } else out.push(m)
        return
      }
      // Sent here only when its call was never handed over; otherwise it already went out.
      const fresh = own.filter((r) => !resultsSent.has(r.tool_use_id))
      if (fresh.length > 0) sendResults(fresh.map((result) => ({ index, result })))
      else if (own.some((r) => home.get(r.tool_use_id)!.index !== index)) stats.duplicatesDropped++
      return
    }
    const isCall = m.toolUses.length > 0
    // A thinking row goes, in the tail too: its block is bound to everything sent before it, and
    // older messages have just been rebuilt. Kept, it fails the API's prefix check.
    if (m.text.length === 0 && !isCall) {
      stats.thinkingRowsDropped++
      return
    }
    const key = isCall ? `tools:${m.toolUses.map((t) => t.tool_use_id).join(',')}` : `text:${m.text}`
    if (run.has(key) || (isCall && m.toolUses.every((t) => callsSent.has(t.tool_use_id)))) {
      stats.duplicatesDropped++
      return
    }
    run.add(key)
    for (const t of m.toolUses) callsSent.add(t.tool_use_id)
    stats.rebuilt++
    const toolUses = m.toolUses.map((t) => ({
      tool_use_id: t.tool_use_id,
      tool: t.tool,
      input: edits.has(t.tool_use_id) ? { ...t.input, ...edits.get(t.tool_use_id)! } : t.input,
      ...(replacement.has(t.tool_use_id) ? { text: replacement.get(t.tool_use_id)! } : t.text === undefined ? {} : { text: t.text }),
      ...(t.isError ? { isError: true as const } : {}),
    }))
    // Each call is followed at once by its own result. Left where the engine handed them, the
    // results of a batch of calls come after the whole batch, and every call but the last is
    // sent with "[Tool result missing due to internal error]" in place of its result.
    const answers = m.toolUses.map((t) => home.get(t.tool_use_id)).filter((h): h is Placed => h !== undefined && h.index > index && !resultsSent.has(h.result.tool_use_id))
    const batch = options.calls === 'batch' && isCall ? request.batchOf?.get(m.toolUses[0]!.tool_use_id) : undefined
    // A call of the response that made the newest batch joins it, unless something was said or
    // sent in between: then joining would move it.
    const joins = open !== undefined && batch === open.batch && out.length === open.end && m.text.length === 0
    if (joins) open!.calls.toolUses.push(...toolUses)
    else {
      const calls: Message = { role: 'assistant', text: m.text, toolUses }
      out.push(calls)
      open = batch === undefined ? undefined : { batch, calls, results: undefined, texts: [], end: out.length }
    }
    if (answers.length > 0) sendResults(answers, open)
    if (open) open.end = out.length
  })
  stats.messagesAfter = out.length
  return { messages: out, stats }
}
