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

export interface CachedDiffSessionSnapshot {
  primaryScopes: readonly CachedScopeRecord[]
  selectedScopeKey: string | null
  filesByScopeKey: Map<string, readonly DiffFileSummary[]>
  selectedFileByScopeKey: Map<string, string | null>
}

export interface RegistryDiffCache {
  readonly previews: DiffFileCache<DiffFileContent>
  readonly contexts: DiffFileCache<DiffFileFullContents | null>
  readonly sessions: LRUCache<string, CachedDiffSessionSnapshot>
}

const MAX_CACHED_SESSIONS = 16
const MAX_SCOPES_PER_SESSION = 6
const PREVIEW_CACHE_BYTES = 8 * 1024 * 1024
const CONTEXT_CACHE_BYTES = 4 * 1024 * 1024

// Keyed per UiPluginRegistry instance so production shares warm caches across page switches while tests stay isolated.
const registryCaches = new WeakMap<object, RegistryDiffCache>()

export function getRegistryDiffCache(registry: object): RegistryDiffCache {
  let cache = registryCaches.get(registry)
  if (!cache) {
    cache = {
      previews: new DiffFileCache<DiffFileContent>(PREVIEW_CACHE_BYTES, 64),
      contexts: new DiffFileCache<DiffFileFullContents | null>(CONTEXT_CACHE_BYTES, 32),
      sessions: new LRUCache<string, CachedDiffSessionSnapshot>({ max: MAX_CACHED_SESSIONS })
    }
    registryCaches.set(registry, cache)
  }
  return cache
}

export function saveCachedSessionFiles(
  snapshot: CachedDiffSessionSnapshot,
  scopeKey: string,
  files: readonly DiffFileSummary[],
  selectedFilePath: string | null
): void {
  snapshot.filesByScopeKey.delete(scopeKey)
  snapshot.filesByScopeKey.set(scopeKey, files)
  snapshot.selectedFileByScopeKey.set(scopeKey, selectedFilePath)
  while (snapshot.filesByScopeKey.size > MAX_SCOPES_PER_SESSION) {
    const oldest = snapshot.filesByScopeKey.keys().next().value
    if (oldest === undefined) break
    snapshot.filesByScopeKey.delete(oldest)
    snapshot.selectedFileByScopeKey.delete(oldest)
  }
}
