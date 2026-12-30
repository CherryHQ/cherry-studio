import { MemoryCache } from '../../src/main/data/MemoryCache'
import { createPluginQueries, createServerCache } from '../../src/main/services/plugins/pluginCache'

/** Real activation-scoped queries and namespace fencing with a replaceable disk for plugin tests. */
export function pluginServerFixture(disk = new Map<string, unknown>(), canWrite = () => true) {
  let epoch = 0
  const lifetime = new AbortController()
  const query = createPluginQueries(lifetime.signal)
  const memory = new MemoryCache('at', 500)
  const cache = createServerCache(
    'fixture',
    memory,
    {
      get: <T>(_id: string, key: string) => disk.get(key) as T | undefined,
      set: (_id, key, value, { prefix, maxEntries } = {}) => {
        if (!canWrite()) return false
        if (prefix && maxEntries) {
          const siblings = [...disk.keys()].filter((id) => id !== key && id.startsWith(prefix))
          for (const id of siblings.slice(0, Math.max(0, siblings.length + 1 - maxEntries))) disk.delete(id)
        }
        disk.set(key, structuredClone(value))
        return true
      },
      delete: (_id, key) => disk.delete(key),
      deletePrefix: (_id, prefix) => {
        for (const key of disk.keys()) if (key.startsWith(prefix)) disk.delete(key)
      }
    },
    () => epoch,
    () => lifetime.signal.aborted
  )
  return {
    query,
    cache,
    clearCache() {
      epoch++
      memory.clear()
      disk.clear()
      query.clear()
    },
    dispose() {
      lifetime.abort()
      memory.clear()
    }
  }
}
