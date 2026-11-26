// The plugin's hooks module imports its siblings as `.js`, as the engine's bundler expects, while
// the files are `.ts`. This lets plain Node load it for tests: a relative `.js` that does not
// exist is tried as `.ts`.
//   node --import ./tests/resolve-ts.mjs --test tests/hook.test.ts
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try {
        return next(specifier, context)
      } catch {
        return next(`${specifier.slice(0, -3)}.ts`, context)
      }
    }
    return next(specifier, context)
  },
})
