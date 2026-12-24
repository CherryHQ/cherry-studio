import { engineRuntimes, matchesRuntime } from '../engines'
import type { EngineModel } from './types'

// Preserve installed release IDs while maintaining weights once per variant.
export function expandEngineModels(models: EngineModel[], archives = engineRuntimes) {
  return models.flatMap(({ engines, ...variant }) =>
    engines.flatMap(({ compatible, ...binding }) => {
      const matches = archives.filter((a) => matchesRuntime(a, binding.engine, compatible))
      if (!matches.length) throw new Error(`No compatible runtime for ${binding.id}: ${binding.engine} ${compatible}`)
      return matches.map(({ target }) => ({
        ...variant,
        ...binding,
        id: `${binding.id}-${target}`,
        runtime: { target, compatible }
      }))
    })
  )
}
