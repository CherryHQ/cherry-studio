import { LRUCache } from 'lru-cache'

import type {
  DiffFileContent,
  DiffFileFullContents,
  DiffFileSummary,
  DiffScopeDescriptor
} from '@cherrystudio/plugin-sdk/ui/agent'

import { DiffFileCache } from './fileCache'

export interface CachedScopeRecord {
  readonly key: string
  readonly pluginId?: string
  readonly sourceId: string
  readonly descriptor: DiffScopeDescriptor
}

export interface CachedScopeFilesEntry {
  readonly files: readonly DiffFileSummary[]
  readonly selectedFilePath: string | null
  readonly estimatedBytes: number
}

export interface CachedDiffSessionSnapshot {
  primaryScopes: readonly CachedScopeRecord[]
  selectedScopeKey: string | null
}

export interface RegistryDiffCache {
  readonly previews: DiffFileCache<DiffFileContent>
  readonly contexts: DiffFileCache<DiffFileFullContents | null>
  readonly sessions: LRUCache<string, CachedDiffSessionSnapshot>
  readonly scopeFiles: LRUCache<string, CachedScopeFilesEntry>
}

export const MAX_CACHED_SESSIONS = 16
export const MAX_CACHED_SCOPE_FILE_ENTRIES = 48
export const MAX_CACHED_FILES_PER_SCOPE = 500
export const SCOPE_FILES_CACHE_BYTES = 2 * 1024 * 1024
const PREVIEW_CACHE_BYTES = 8 * 1024 * 1024
const CONTEXT_CACHE_BYTES = 4 * 1024 * 1024

// Keyed per UiPluginRegistry instance so production shares warm caches across page switches while tests stay isolated.
const registryCaches = new WeakMap<object, RegistryDiffCache>()

export function estimateScopeFilesBytes(files: readonly DiffFileSummary[]): number {
  let bytes = 64
  for (const file of files) {
    bytes +=
      128 +
      2 *
        (file.path.length +
          (file.previousPath?.length ?? 0) +
          (file.contentDigest?.length ?? 0) +
          (file.fingerprint?.length ?? 0))
  }
  return bytes
}

export function getRegistryDiffCache(registry: object): RegistryDiffCache {
  let cache = registryCaches.get(registry)
  if (!cache) {
    cache = {
      previews: new DiffFileCache<DiffFileContent>(PREVIEW_CACHE_BYTES, 64),
      contexts: new DiffFileCache<DiffFileFullContents | null>(CONTEXT_CACHE_BYTES, 32),
      sessions: new LRUCache<string, CachedDiffSessionSnapshot>({ max: MAX_CACHED_SESSIONS }),
      scopeFiles: new LRUCache<string, CachedScopeFilesEntry>({
        max: MAX_CACHED_SCOPE_FILE_ENTRIES,
        maxSize: SCOPE_FILES_CACHE_BYTES,
        sizeCalculation: (entry) => entry.estimatedBytes
      })
    }
    registryCaches.set(registry, cache)
  }
  return cache
}

function makeScopeFilesCacheKey(sessionKey: string, scopeKey: string): string {
  return `${sessionKey}\0${scopeKey}`
}

export function getCachedSessionFiles(
  cache: RegistryDiffCache,
  sessionKey: string,
  scopeKey: string
): CachedScopeFilesEntry | undefined {
  return cache.scopeFiles.get(makeScopeFilesCacheKey(sessionKey, scopeKey))
}

export function saveCachedSessionFiles(
  cache: RegistryDiffCache,
  sessionKey: string,
  scopeKey: string,
  files: readonly DiffFileSummary[],
  selectedFilePath: string | null
): void {
  const key = makeScopeFilesCacheKey(sessionKey, scopeKey)
  if (files.length > MAX_CACHED_FILES_PER_SCOPE) {
    cache.scopeFiles.delete(key)
    return
  }
  const estimatedBytes = estimateScopeFilesBytes(files)
  if (estimatedBytes > SCOPE_FILES_CACHE_BYTES) {
    cache.scopeFiles.delete(key)
    return
  }
  cache.scopeFiles.set(key, { files, selectedFilePath, estimatedBytes })
}

export function clearCachedSession(cache: RegistryDiffCache, sessionKey: string): void {
  cache.sessions.delete(sessionKey)
  const prefix = `${sessionKey}\0`
  for (const key of cache.scopeFiles.keys()) {
    if (key.startsWith(prefix)) cache.scopeFiles.delete(key)
  }
}
