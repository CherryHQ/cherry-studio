import { describe, expect, it } from 'vitest'

import { createPluginCache, type PluginCacheHandle } from '../../src/server'

function createHandle(maxEntries = Number.POSITIVE_INFINITY): {
  handle: PluginCacheHandle
  store: Map<string, unknown>
} {
  const store = new Map<string, unknown>()
  return {
    store,
    handle: {
      get: <T>(key: string) => store.get(key) as T | undefined,
      set: <T>(key: string, value: T) => {
        if (store.size >= maxEntries && !store.has(key)) {
          const oldest = store.keys().next().value
          if (oldest !== undefined) store.delete(oldest)
        }
        store.set(key, value)
      },
      delete: (key: string) => {
        store.delete(key)
      },
      clear: () => {
        store.clear()
      },
      deletePrefix: (prefix: string) => {
        for (const key of [...store.keys()]) {
          if (key.startsWith(prefix)) store.delete(key)
        }
      }
    }
  }
}

describe('createPluginCache', () => {
  it('returns singleton namespaces per name so repeated lookups share single-flight and force ordering', async () => {
    const memory = createHandle()
    let seq = 0
    const cache = createPluginCache({ memoryCache: memory.handle, allocateSeq: () => ++seq })

    const ns1 = cache.namespace<string>('repo')
    const ns2 = cache.namespace<string>('repo')
    expect(ns1).toBe(ns2)

    let resolveSlow!: (value: string) => void
    let resolveForced!: (value: string) => void
    const slowRead = ns1.read(
      'k',
      () =>
        new Promise<string>((resolve) => {
          resolveSlow = resolve
        })
    )
    const forcedRead = ns2.read(
      'k',
      () =>
        new Promise<string>((resolve) => {
          resolveForced = resolve
        }),
      { force: true }
    )

    resolveForced('fresh-forced')
    await expect(forcedRead).resolves.toEqual({ value: 'fresh-forced', source: 'loader' })
    resolveSlow('stale-ordinary')
    await expect(slowRead).resolves.toEqual({ value: 'stale-ordinary', source: 'loader' })

    // Stale ordinary flight must not overwrite fresher forced result.
    expect(ns1.get('k')).toBe('fresh-forced')
  })

  it('coalesces concurrent forced reads without stampeding the loader', async () => {
    const memory = createHandle()
    const cache = createPluginCache({ memoryCache: memory.handle })
    const ns = cache.namespace<number>('status')
    let calls = 0
    let resolveLoad!: (v: number) => void
    const loader = () => {
      calls += 1
      return new Promise<number>((resolve) => {
        resolveLoad = resolve
      })
    }

    const p1 = ns.read('k', loader, { force: true })
    const p2 = ns.read('k', loader, { force: true })
    resolveLoad(42)
    expect(await Promise.all([p1, p2])).toEqual([
      { value: 42, source: 'loader' },
      { value: 42, source: 'loader' }
    ])
    expect(calls).toBe(1)
  })

  it('uses out-of-band host epoch fencing immune to memoryCache FIFO eviction', async () => {
    const memory = createHandle(5)
    let epoch = 1
    let active = true
    const cache = createPluginCache({
      memoryCache: memory.handle,
      getEpoch: () => epoch,
      isActive: () => active
    })
    const ns = cache.namespace<string>('items')

    let resolveInFlight!: (v: string) => void
    const readPromise = ns.read(
      'target',
      () =>
        new Promise<string>((resolve) => {
          resolveInFlight = resolve
        })
    )

    // Overflow FIFO capacity with unrelated keys — must NOT trigger false cache clear.
    for (let i = 0; i < 10; i += 1) {
      memory.handle.set(`other\0${i}`, { value: i })
    }
    resolveInFlight('survived-eviction')
    await readPromise
    expect(ns.get('target')).toBe('survived-eviction')

    // Now simulate an out-of-band host cache clear (epoch bump).
    let resolvePreClear!: (v: string) => void
    const preClear = ns.read(
      'k2',
      () =>
        new Promise<string>((resolve) => {
          resolvePreClear = resolve
        })
    )
    memory.handle.clear()
    epoch += 1
    resolvePreClear('stale-pre-clear')
    await preClear
    expect(ns.get('k2')).toBeUndefined()

    // Direct write after host clear must persist (not vanish on subsequent read).
    ns.set('after-clear', 'kept')
    expect(await ns.read('after-clear', async () => 'loader-value')).toEqual({ value: 'kept', source: 'memory' })

    // Deactivated session cannot commit writes.
    active = false
    ns.set('zombie', 'blocked')
    expect(ns.get('zombie')).toBeUndefined()
  })

  it('maintains L1/L2 coherence on persist hit hydration, set invalidation, and cross-activation prefix clears', async () => {
    const memory = createHandle()
    const persist = createHandle()
    const cache = createPluginCache({ memoryCache: memory.handle, persistCache: persist.handle })
    const ns = cache.namespace<string>('repo', { persistKeyPrefix: 'repo:v1:' })

    let calls = 0
    const loader = async () => `loaded-${++calls}`
    await ns.read('a', loader, { persistTtlMs: 60_000 })
    expect(persist.store.get('repo:v1:a')).toBe('loaded-1')

    // Drop memory only; read from persist must hydrate L1 memory so the next read hits memory.
    memory.store.clear()
    const fromPersist = await ns.read('a', loader, { persistTtlMs: 60_000 })
    expect(fromPersist).toEqual({ value: 'loaded-1', source: 'persist' })
    expect(await ns.read('a', loader, { persistTtlMs: 60_000 })).toEqual({ value: 'loaded-1', source: 'memory' })
    expect(calls).toBe(1)

    // set() without persist must invalidate stale persist copy so memory eviction cannot resurrect old data.
    ns.set('a', 'newer-memory-only')
    expect(persist.store.has('repo:v1:a')).toBe(false)

    // Simulate entries left in memory and persist from an earlier activation before clear().
    memory.store.set('repo\0legacy-from-prev-activation', { value: 'old' })
    persist.store.set('repo:v1:legacy-from-prev-activation', 'old-disk')
    ns.clear()
    expect(memory.store.has('repo\0legacy-from-prev-activation')).toBe(false)
    expect(persist.store.has('repo:v1:legacy-from-prev-activation')).toBe(false)
  })

  it('evicts stale persist entries when a newer write exceeds persist quota', async () => {
    const memory = createHandle()
    const basePersist = createHandle()
    let rejectPersist = false
    const persist: PluginCacheHandle = {
      ...basePersist.handle,
      set(key, value, opts) {
        if (rejectPersist) return false
        basePersist.handle.set(key, value, opts)
        return true
      }
    }
    const factory = createPluginCache({ memoryCache: memory.handle, persistCache: persist })
    const ns = factory.namespace<string>('quota', { persist: true, persistKeyPrefix: 'quota:' })

    ns.set('k1', 'old-persisted')
    expect(basePersist.handle.get('quota:k1')).toBe('old-persisted')

    // Newer write fits memory but persist rejects it -> stale disk value MUST be deleted.
    rejectPersist = true
    ns.set('k1', 'new-large-value')
    expect(ns.get('k1')).toBe('new-large-value')
    expect(basePersist.handle.get('quota:k1')).toBeUndefined()

    // Same guarantee for loader commits: after L1 eviction, obsolete disk value never resurrects.
    rejectPersist = false
    await ns.read('k2', async () => 'old-loader-disk')
    expect(basePersist.handle.get('quota:k2')).toBe('old-loader-disk')

    rejectPersist = true
    await ns.read('k2', async () => 'new-loader-large', { force: true })
    expect(basePersist.handle.get('quota:k2')).toBeUndefined()
  })

  it('clears tracked out-of-prefix persistKey aliases on namespace.clear() even after memory-only invalidateAll', async () => {
    const memory = createHandle()
    const persist = createHandle()
    const factory = createPluginCache({ memoryCache: memory.handle, persistCache: persist.handle })
    const ns = factory.namespace<string>('alias-ns', { persist: true, persistKeyPrefix: 'alias-ns:' })

    ns.set('k1', 'old-alias-value', { persistKey: 'custom.external.key' })
    expect(persist.store.get('custom.external.key')).toBe('old-alias-value')

    factory.invalidateAll({ persist: false })
    expect(persist.store.get('custom.external.key')).toBe('old-alias-value')

    ns.clear()
    expect(persist.store.has('custom.external.key')).toBe(false)

    const fresh = await ns.read('k1', async () => 'fresh-value', { persistKey: 'custom.external.key' })
    expect(fresh.value).toBe('fresh-value')
  })
})
