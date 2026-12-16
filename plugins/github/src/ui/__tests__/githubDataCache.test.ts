import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearAllGitHubUiCaches,
  createSwrCache,
  prInboxCache,
  purgeLegacyGitHubLocalStorage,
  subscribeGitHubCacheCleared,
  syncGitHubIdentity
} from '../githubDataCache'
import { reviewDraftStore } from '../prReviewDraftStore'

function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key) {
      return store.get(key) ?? null
    },
    key(index) {
      return [...store.keys()][index] ?? null
    },
    removeItem(key) {
      store.delete(key)
    },
    setItem(key, value) {
      store.set(key, value)
    }
  }
}

describe('createSwrCache', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal('window', { localStorage: createMemoryStorage() })
  })

  it('serves fresh memory hits without calling fetcher again and bypasses when forced', async () => {
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const cache = createSwrCache<{ readonly v: number }>({ staleTimeMs: 5_000, maxMemory: 10 })
    let seq = 0
    const fetcher = vi.fn(async () => ({ v: ++seq }))

    const first = await cache.fetch('k1', fetcher)
    expect(first).toEqual({ v: 1 })
    expect(fetcher).toHaveBeenCalledTimes(1)

    now = 3_000
    const second = await cache.fetch('k1', fetcher)
    expect(second).toEqual({ v: 1 })
    expect(fetcher).toHaveBeenCalledTimes(1)

    const forced = await cache.fetch('k1', fetcher, { force: true })
    expect(forced).toEqual({ v: 2 })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('deduplicates concurrent in-flight fetches for the same key and never caches errors', async () => {
    const cache = createSwrCache<string>({ staleTimeMs: 10_000, maxMemory: 10 })

    let resolveFlight!: (value: string) => void
    const slowFetcher = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveFlight = resolve
        })
    )

    const p1 = cache.fetch('shared', slowFetcher)
    const p2 = cache.fetch('shared', slowFetcher)
    expect(slowFetcher).toHaveBeenCalledTimes(1)

    resolveFlight('ok')
    await expect(Promise.all([p1, p2])).resolves.toEqual(['ok', 'ok'])

    const failing = vi.fn(async () => {
      throw new Error('HTTP 504')
    })
    await expect(cache.fetch('err-key', failing)).rejects.toThrow('HTTP 504')
    expect(cache.get('err-key')).toBeNull()
  })

  it('enforces in-memory LRU eviction, skips localStorage writes, and supports shouldCache', async () => {
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const cache = createSwrCache<string>({
      staleTimeMs: 5_000,
      maxMemory: 2
    })

    await cache.fetch('a', async () => 'val-a')
    now += 100
    await cache.fetch('b', async () => 'val-b')
    now += 100
    await cache.fetch('c', async () => 'val-c')

    expect(window.localStorage.length).toBe(0)
    expect(cache.get('a')).toBeNull()
    expect(cache.get('b')).toMatchObject({ value: 'val-b', isStale: false, source: 'memory' })
    expect(cache.get('c')).toMatchObject({ value: 'val-c', isStale: false, source: 'memory' })

    now += 6_000
    expect(cache.get('b')).toMatchObject({ value: 'val-b', isStale: true })

    await expect(cache.fetch('partial', async () => 'partial-result', { shouldCache: () => false })).resolves.toBe(
      'partial-result'
    )
    expect(cache.get('partial')).toBeNull()
  })

  it('purges legacy localStorage keys, fences pre-clear in-flight writes, and isolates identities', async () => {
    window.localStorage.setItem('cherry.plugin.github.prInbox.v1', '{"stale":true}')
    window.localStorage.setItem('cherry.github.pr.viewed.o/r#1', '["a.ts"]')
    window.localStorage.setItem('unrelated.key', 'keep-me')

    purgeLegacyGitHubLocalStorage()
    expect(window.localStorage.getItem('cherry.plugin.github.prInbox.v1')).toBeNull()
    expect(window.localStorage.getItem('cherry.github.pr.viewed.o/r#1')).toBeNull()
    expect(window.localStorage.getItem('unrelated.key')).toBe('keep-me')

    const cache = createSwrCache<string>({ staleTimeMs: 10_000, maxMemory: 5 })
    let resolveInFlight!: (val: string) => void
    const inflightPromise = cache.fetch(
      'k-clear',
      () =>
        new Promise<string>((resolve) => {
          resolveInFlight = resolve
        })
    )
    cache.clear()
    resolveInFlight('stale-flight-value')
    await expect(inflightPromise).resolves.toBe('stale-flight-value')
    expect(cache.get('k-clear')).toBeNull()

    syncGitHubIdentity({ installed: true, authenticated: true, host: 'github.com', username: 'alice' })
    prInboxCache.set('alice-inbox', {
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: [],
      items: [],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 0, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    reviewDraftStore.addComment('o/r#1', {
      path: 'a.ts',
      line: 1,
      side: 'RIGHT',
      body: 'alice draft',
      commitOid: 'a'.repeat(40)
    })

    // Same identity (different case) retains caches; switching user wipes them.
    syncGitHubIdentity({ installed: true, authenticated: true, host: 'GITHUB.COM', username: 'Alice' })
    expect(prInboxCache.get('alice-inbox')).not.toBeNull()

    syncGitHubIdentity({ installed: true, authenticated: true, host: 'github.com', username: 'bob' })
    expect(prInboxCache.get('alice-inbox')).toBeNull()
    expect(reviewDraftStore.get('o/r#1').comments).toEqual([])

    const listener = vi.fn()
    const unsub = subscribeGitHubCacheCleared(listener)
    reviewDraftStore.addComment('o/r#2', {
      path: 'b.ts',
      line: 2,
      side: 'RIGHT',
      body: 'bob draft',
      commitOid: 'b'.repeat(40)
    })
    clearAllGitHubUiCaches()
    unsub()

    expect(listener).toHaveBeenCalledTimes(1)
    expect(reviewDraftStore.get('o/r#2').comments).toEqual([])
  })
})
