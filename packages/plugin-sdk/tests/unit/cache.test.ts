import { describe, expect, it } from 'vitest'

import { createPluginCache, type PluginCacheHandle } from '../../src/server'

function createHandle(): { handle: PluginCacheHandle; store: Map<string, unknown> } {
  const store = new Map<string, unknown>()
  return {
    store,
    handle: {
      get: <T>(key: string) => store.get(key) as T | undefined,
      set: <T>(key: string, value: T) => {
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
  it('coalesces ordinary reads, serves memory hits, and lets forced reads refresh', async () => {
    const memory = createHandle()
    let seq = 0
    const cache = createPluginCache({ memoryCache: memory.handle, allocateSeq: () => ++seq })
    const namespace = cache.namespace<{ value: number }>('demo')
    let calls = 0
    const loader = async () => {
      calls += 1
      await Promise.resolve()
      return { value: calls }
    }

    const [first, second] = await Promise.all([namespace.read('k', loader), namespace.read('k', loader)])
    expect(first).toEqual({ value: { value: 1 }, source: 'loader' })
    expect(second).toEqual({ value: { value: 1 }, source: 'loader' })
    expect(calls).toBe(1)

    const hit = await namespace.read('k', loader)
    expect(hit).toEqual({ value: { value: 1 }, source: 'memory' })
    expect(calls).toBe(1)

    const forced = await namespace.read('k', loader, { force: true })
    expect(forced).toEqual({ value: { value: 2 }, source: 'loader' })
    expect(calls).toBe(2)
  })

  it('falls back to persisted values with validation and clears only its namespace prefix', async () => {
    const memory = createHandle()
    const persist = createHandle()
    let seq = 0
    const cache = createPluginCache({
      memoryCache: memory.handle,
      persistCache: persist.handle,
      allocateSeq: () => ++seq
    })
    const namespace = cache.namespace<{ allow: boolean; data: string }>('repo', {
      persistKeyPrefix: 'repo:v1:'
    })
    let calls = 0
    const loader = async () => {
      calls += 1
      return { allow: true, data: `loaded-${calls}` }
    }

    const fresh = await namespace.read('host:path', loader, {
      persistTtlMs: 10_000,
      persistKey: 'repo:v1:host:path'
    })
    expect(fresh.source).toBe('loader')
    expect(persist.store.get('repo:v1:host:path')).toEqual({ allow: true, data: 'loaded-1' })

    const restartedMemory = createHandle()
    const restarted = createPluginCache({
      memoryCache: restartedMemory.handle,
      persistCache: persist.handle,
      allocateSeq: () => ++seq
    }).namespace<{ allow: boolean; data: string }>('repo', { persistKeyPrefix: 'repo:v1:' })

    const persisted = await restarted.read('host:path', loader, {
      persistTtlMs: 10_000,
      persistKey: 'repo:v1:host:path',
      shouldUsePersisted: (value) => value.allow
    })
    expect(persisted).toEqual({ value: { allow: true, data: 'loaded-1' }, source: 'persist' })
    expect(calls).toBe(1)

    const rejectedPersisted = await restarted.read('host:path', loader, {
      persistTtlMs: 10_000,
      persistKey: 'repo:v1:host:path',
      shouldUsePersisted: () => false
    })
    expect(rejectedPersisted.source).toBe('loader')
    expect(calls).toBe(2)

    persist.store.set('repo:v1:other', { allow: true, data: 'other' })
    persist.store.set('unrelated', { keep: true })
    restarted.clearPersist()
    expect(persist.store.has('repo:v1:host:path')).toBe(false)
    expect(persist.store.has('repo:v1:other')).toBe(false)
    expect(persist.store.has('unrelated')).toBe(true)
  })

  it('fences pre-clear in-flight writes and invalidates only older sequences', async () => {
    const memory = createHandle()
    let seq = 0
    const cache = createPluginCache({ memoryCache: memory.handle, allocateSeq: () => ++seq })
    const namespace = cache.namespace<string>('demo')

    let resolveSlow!: (value: string) => void
    const slow = namespace.read(
      'k',
      () =>
        new Promise<string>((resolve) => {
          resolveSlow = resolve
        })
    )
    memory.handle.clear()
    resolveSlow('stale')
    await slow
    expect(memory.store.has('demo\0k')).toBe(false)

    let resolveOld!: (value: string) => void
    const oldRead = namespace.read('old', () => new Promise<string>((resolve) => (resolveOld = resolve)))
    const newerSeq = seq + 2
    cache.invalidateBefore(newerSeq)
    resolveOld('old')
    await oldRead
    expect(memory.store.has('demo\0old')).toBe(false)
  })
})
