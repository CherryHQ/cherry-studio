import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function packageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [process.env.CHERRY_DOCTOR_ASSETS, join(here, '..'), join(here, '..', '..')]
  for (const candidate of candidates) {
    if (candidate && existsSync(join(candidate, 'crush', 'AGENTS.md'))) return candidate
  }
  return join(here, '..')
}

export function crushAssetsDir(): string {
  return join(packageRoot(), 'crush')
}

export function registryPath(): string | null {
  const candidates = [
    process.env.CHERRY_DOCTOR_REGISTRY,
    join(packageRoot(), 'provider-registry', 'providers.json'),
    join(packageRoot(), '..', 'provider-registry', 'data', 'providers.json')
  ].filter((value): value is string => Boolean(value))
  return candidates.find((path) => existsSync(path)) ?? null
}
