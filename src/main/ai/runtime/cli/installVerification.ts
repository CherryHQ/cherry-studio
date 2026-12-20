import { stat } from 'node:fs/promises'

import { application } from '@application'
import type { MainPersistCacheSchema } from '@shared/data/cache/cacheSchemas'

import { resolveInstalledExecutable } from './installedVersion'

const key = 'local_agent.verification_failures'
type Failure = MainPersistCacheSchema[typeof key][string]

async function fingerprintExecutable(path: string) {
  const resolvedPath = await resolveInstalledExecutable(path)
  const { mtimeMs, size, ino, dev } = await stat(resolvedPath)
  return { path, resolvedPath, mtimeMs, size, ino, dev }
}

export function getInstallVerificationFailure(executable: string): Failure | undefined {
  return application.get('CacheService').getPersist?.(key)?.[executable]
}

export async function recordInstallVerificationFailure(executable: string, path: string, detail: string) {
  const fingerprint = await fingerprintExecutable(path).catch(() => ({
    path,
    resolvedPath: path,
    mtimeMs: 0,
    size: 0,
    ino: 0,
    dev: 0
  }))
  const cache = application.get('CacheService')
  cache.setPersist?.(key, {
    ...cache.getPersist?.(key),
    [executable]: { ...fingerprint, detail, failedAt: Date.now() }
  })
}

export function clearInstallVerificationFailure(executable: string) {
  const cache = application.get('CacheService')
  const failures = cache.getPersist?.(key)
  if (!failures?.[executable]) return
  const next = { ...failures }
  delete next[executable]
  cache.setPersist?.(key, next)
}

export async function matchesVerificationFailure(record: Failure, path: string) {
  const current = await fingerprintExecutable(path).catch(() => undefined)
  if (!current) return true
  return (
    current.path === record.path &&
    current.resolvedPath === record.resolvedPath &&
    current.mtimeMs === record.mtimeMs &&
    current.size === record.size &&
    current.ino === record.ino &&
    current.dev === record.dev
  )
}
