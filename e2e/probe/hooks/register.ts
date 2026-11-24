// request-probe: a test helper, loaded by e2e/run.sh with --plugin-dir and never seated.
//
// Before each prompt it writes the conversation in both forms a plugin can read: the rows a
// `session.compact` hook is handed, and the messages as the request carries them. The second is
// the only place that shows what the model is really sent after a prune: placeholders, injected
// text, which calls share a message.
import type { Register } from 'claude-code'

export const register: Register = (on) => {
  on('prompt.submit', async ($, e, next) => {
    let out: string | undefined
    try {
      out = await $.env.get('PROBE_OUT')
    } catch {
      out = undefined
    }
    if (out) {
      try {
        const rows = await $.session.messages()
        const api = await $.session.messages({ as: 'api' })
        await $.fs.write(out, JSON.stringify({ rows, api }))
      } catch (err) {
        try {
          await $.fs.write(`${out}.err`, String(err))
        } catch {
          // Nothing to report to: the check that reads the file says it is missing.
        }
      }
    }
    return next(e)
  })
}
