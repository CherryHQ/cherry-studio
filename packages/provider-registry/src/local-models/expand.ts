import { engineRuntimes, matchesRuntime } from '../engines'
import type { LocalModel } from './types'

// Keep the v5 wire format at the publication boundary.
export function expandLocalModels(families: LocalModel[], archives = engineRuntimes) {
  const releases = families.flatMap(({ variants, ...family }) =>
    variants.flatMap(({ bindings, ...weights }) => bindings.map((binding) => ({ ...family, ...weights, ...binding })))
  )
  const models = releases.filter((release) => !('compatible' in release))
  const engineModels = releases.flatMap((release) => {
    if (!('compatible' in release)) return []
    const { compatible, ...binding } = release
    const matches = archives.filter((a) => matchesRuntime(a, binding.engine, compatible))
    if (!matches.length) throw new Error(`No compatible runtime for ${binding.id}: ${binding.engine} ${compatible}`)
    return matches.map(({ target }) => ({ ...binding, id: `${binding.id}-${target}`, runtime: { target, compatible } }))
  })
  return { models, engineModels }
}
