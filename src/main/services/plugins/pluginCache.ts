import { QueryClient } from '@tanstack/query-core'

import type { PluginCache, PluginCacheNamespaceOptions } from '@cherrystudio/plugin-sdk/server'
import type { MemoryCache } from '@main/data/MemoryCache'

import type { PluginPersistCacheStore } from './pluginPersistCache'

/** One client per activation, including private setup. Local Git works when the machine is offline. */
export function createPluginQueries(lifetime: AbortSignal) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, gcTime: 300_000, retry: false, networkMode: 'always' } }
  })
  lifetime.addEventListener(
    'abort',
    () => {
      for (const query of client.getQueryCache().getAll()) {
        for (const observer of [...query.observers]) observer.destroy()
      }
      client.clear()
    },
    { once: true }
  )
  return client
}

export function createServerCache(
  pluginId: string,
  memory: MemoryCache,
  disk: Pick<PluginPersistCacheStore, 'get' | 'set' | 'delete' | 'deletePrefix'>,
  getEpoch: () => number,
  unavailable: () => boolean
): PluginCache {
  return {
    namespace<T>(name: string, options: PluginCacheNamespaceOptions = {}) {
      const { persist = false, ttlMs, maxEntries } = options
      if (maxEntries !== undefined && (!Number.isSafeInteger(maxEntries) || maxEntries < 1))
        throw new RangeError('Invalid cache capacity')
      if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs < 0)) throw new RangeError('Invalid cache TTL')
      const epoch = getEpoch()
      const current = () => epoch === getEpoch() && !unavailable()
      // Escape the namespace segment so a dotted name cannot clear another namespace's entries.
      const prefix = name.replaceAll('%', '%25').replaceAll('.', '%2E') + '.'
      return {
        get(key) {
          if (!current()) return
          const id = prefix + key
          return persist ? disk.get<T>(pluginId, id) : memory.get<T>(id)
        },
        set(key, value) {
          if (!current()) return false
          const id = prefix + key
          if (persist) {
            memory.delete(id)
            const saved = disk.set(pluginId, id, value, { ttlMs, maxEntries, prefix })
            if (!saved) disk.delete(pluginId, id)
            return saved
          }
          disk.delete(pluginId, id)
          memory.set(id, value, ttlMs, { prefix, maxEntries })
          return true
        },
        delete(key) {
          if (!current()) return
          memory.delete(prefix + key)
          disk.delete(pluginId, prefix + key)
        },
        clear() {
          if (!current()) return
          memory.clear(prefix)
          disk.deletePrefix(pluginId, prefix)
        }
      }
    }
  }
}
