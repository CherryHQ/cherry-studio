import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSwrCache,
  dedupeSessionOverviewPrEntries,
  invalidatePrCaches,
  sessionOverviewPrKey,
  sessionPrListCache,
  sessionPrListCacheKey,
  workspaceStatusCache,
  workspaceStatusCacheKey
} from '../githubDataCache'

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

  it('hydrates from localStorage snapshot and enforces LRU eviction across persisted entries', async () => {
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const storageKey = 'test.swr.lru'
    const cacheA = createSwrCache<string>({
      staleTimeMs: 5_000,
      maxMemory: 5,
      storageKey,
      maxPersisted: 2
    })

    await cacheA.fetch('a', async () => 'val-a')
    now += 100
    await cacheA.fetch('b', async () => 'val-b')
    now += 100
    await cacheA.fetch('c', async () => 'val-c')

    // Cold-start instance reads the same localStorage backend.
    const cacheB = createSwrCache<string>({
      staleTimeMs: 5_000,
      maxMemory: 5,
      storageKey,
      maxPersisted: 2
    })
    expect(cacheB.get('a')).toBeNull()
    expect(cacheB.get('b')).toMatchObject({ value: 'val-b', isStale: false, source: 'storage' })
    expect(cacheB.get('c')).toMatchObject({ value: 'val-c', isStale: false, source: 'storage' })

    now += 6_000
    expect(cacheB.get('b')).toMatchObject({ value: 'val-b', isStale: true })
  })

  it('skips localStorage persistence when persist is false', async () => {
    const storageKey = 'test.swr.no_persist'
    const cacheA = createSwrCache<string>({
      staleTimeMs: 10_000,
      maxMemory: 5,
      storageKey,
      maxPersisted: 5
    })
    await cacheA.fetch('search:query', async () => 'ephemeral', { persist: false })
    expect(cacheA.get('search:query')?.value).toBe('ephemeral')

    const cacheB = createSwrCache<string>({
      staleTimeMs: 10_000,
      maxMemory: 5,
      storageKey,
      maxPersisted: 5
    })
    expect(cacheB.get('search:query')).toBeNull()
  })

  it('caches session PR entries and workspace status across remounts and clears on invalidation', () => {
    const key = sessionPrListCacheKey('session-1', '/workspace')
    sessionPrListCache.set(key, [
      {
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        number: 26349,
        title: 'feat(agent-workspace-environment): add host workspace environments',
        state: 'OPEN',
        isDraft: false,
        checksFailed: 0,
        reviewDecision: 'APPROVED'
      }
    ])
    workspaceStatusCache.set('/workspace', {
      isGitRepo: true,
      isGitHubRepo: true,
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      branch: 'pr/26349-feat-derived-workspace',
      defaultBranch: 'main',
      isDefaultBranch: false,
      hasUpstream: true,
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      workingTreeClean: true,
      hasConflicts: false,
      ghInstalled: true,
      ghAuthenticated: true,
      pr: null
    })

    expect(sessionPrListCache.get(key)?.value).toHaveLength(1)
    expect(workspaceStatusCache.get('/workspace')?.value.branch).toBe('pr/26349-feat-derived-workspace')

    invalidatePrCaches()
    expect(sessionPrListCache.get(key)).toBeNull()
    expect(workspaceStatusCache.get('/workspace')).toBeNull()
  })

  it('deduplicates overview PR entries by owner/repo#number without dropping cross-repo same-numbered PRs', () => {
    const entries = dedupeSessionOverviewPrEntries([
      {
        owner: 'orgA',
        repo: 'repoA',
        number: 42,
        title: 'Repo A PR',
        state: 'OPEN',
        isDraft: false,
        checksFailed: 0,
        reviewDecision: null
      },
      {
        owner: 'orgB',
        repo: 'repoB',
        number: 42,
        title: 'Repo B PR',
        state: 'OPEN',
        isDraft: false,
        checksFailed: 1,
        reviewDecision: null
      },
      {
        owner: 'orgA',
        repo: 'repoA',
        number: 42,
        title: 'Repo A PR duplicate',
        state: 'OPEN',
        isDraft: false,
        checksFailed: 0,
        reviewDecision: null
      }
    ])

    expect(entries).toHaveLength(2)
    expect(entries.map(sessionOverviewPrKey)).toEqual(['orgA/repoA#42', 'orgB/repoB#42'])
  })

  it('builds distinct workspaceStatusCacheKey values per session and defaults omitted sessionId cleanly', () => {
    expect(workspaceStatusCacheKey('/workspace', 's1')).not.toBe(workspaceStatusCacheKey('/workspace', 's2'))
    expect(workspaceStatusCacheKey('/workspace')).toBe('/workspace\0')
    expect(workspaceStatusCacheKey('/workspace', null)).toBe('/workspace\0')
  })
})
