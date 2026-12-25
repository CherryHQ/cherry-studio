import * as z from 'zod'

import ryzen from './ryzen-hybrid-bridge'
import strata from './strata'
import type { EngineDefinition } from './types'

const engines = [ryzen, strata] satisfies EngineDefinition[]
export const engineRuntimes = engines.flatMap(({ id, version, archiveUrl, platforms }) =>
  platforms.map((platform) => ({
    engine: id,
    ...platform,
    version,
    url: archiveUrl(version, platform.target)
  }))
)

export function matchesRuntime(archive: { engine: string; version: string }, engine: string, compatible: string) {
  return archive.engine === engine && archive.version.startsWith(compatible + '.')
}

export function hasEngine(id: string) {
  return engines.some((engine) => engine.id === id)
}

export const engineDistribution = z.union(engines.map((engine) => engine.distribution))
export const engineArchive = z.union(engines.map((engine) => engine.archive))
