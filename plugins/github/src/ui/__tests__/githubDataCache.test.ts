import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchIssueListFresh,
  fetchPrInboxFresh,
  sessionPrListCacheKey,
  sessionPrListCache,
  workspaceStatusCache,
  invalidatePrCaches,
  dedupeSessionOverviewPrEntries,
  sessionOverviewPrKey,
  workspaceStatusCacheKey,
  clearAllGitHubUiCaches,
  createSwrCache,
  issueListCache,
  fetchWorkspaceStatusFresh,
  prInboxCache,
  purgeLegacyGitHubLocalStorage,
  subscribeGitHubCacheCleared,
  subscribeGitHubPrCacheReset,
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

  it('markStale keeps the cached value readable and deduplicates the next revalidation', async () => {
    const cache = createSwrCache<number>({ staleTimeMs: 10_000, maxMemory: 10 })
    let seq = 0
    const fetcher = vi.fn(async () => ++seq)

    await cache.fetch('stale-k', fetcher)
    cache.markStale('stale-k')
    expect(cache.get('stale-k')).toMatchObject({ value: 1, isStale: true })

    const [a, b] = await Promise.all([cache.fetch('stale-k', fetcher), cache.fetch('stale-k', fetcher)])
    expect([a, b]).toEqual([2, 2])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(cache.get('stale-k')?.isStale).toBe(false)
  })

  it('coalesces forced workspace status refreshes across mounted consumers', async () => {
    workspaceStatusCache.clear()
    let resolveStatus!: (value: Record<string, unknown>) => void
    const fetcher = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveStatus = resolve
        })
    )
    const key = workspaceStatusCacheKey('/ws-coalesce', 'session-1')

    const first = fetchWorkspaceStatusFresh(key, fetcher as never)
    const second = fetchWorkspaceStatusFresh(key, fetcher as never)
    expect(fetcher).toHaveBeenCalledTimes(1)

    resolveStatus({ isGitRepo: true })
    await Promise.all([first, second])
    expect(workspaceStatusCache.get(key)?.value).toEqual({ isGitRepo: true })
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

    const clearListener = vi.fn()
    const prResetListener = vi.fn()
    const unsubClear = subscribeGitHubCacheCleared(clearListener)
    const unsubPrReset = subscribeGitHubPrCacheReset(prResetListener)
    const beforeSwitchGen = sessionPrListCache.getGeneration()
    syncGitHubIdentity({ installed: true, authenticated: true, host: 'github.com', username: 'charlie' })
    expect(clearListener).not.toHaveBeenCalled()
    expect(prResetListener).toHaveBeenCalledTimes(1)
    expect(sessionPrListCache.getGeneration()).toBeGreaterThan(beforeSwitchGen)

    const beforeFullClearGen = sessionPrListCache.getGeneration()
    reviewDraftStore.addComment('o/r#2', {
      path: 'b.ts',
      line: 2,
      side: 'RIGHT',
      body: 'bob draft',
      commitOid: 'b'.repeat(40)
    })
    clearAllGitHubUiCaches()
    unsubClear()
    unsubPrReset()

    expect(clearListener).toHaveBeenCalledTimes(1)
    expect(prResetListener).toHaveBeenCalledTimes(2)
    expect(sessionPrListCache.getGeneration()).toBeGreaterThan(beforeFullClearGen)
    expect(reviewDraftStore.get('o/r#2').comments).toEqual([])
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

  it('fences pre-delete and prefix-deleted in-flight writes and protects subsequent fresh fetches', async () => {
    const cache = createSwrCache<string>({ staleTimeMs: 10_000, maxMemory: 10 })

    let resolveStale!: (val: string) => void
    const stalePromise = cache.fetch(
      'pr#1',
      () =>
        new Promise<string>((resolve) => {
          resolveStale = resolve
        })
    )
    let resolveDeletedOnly!: (val: string) => void
    const deletedOnlyPromise = cache.fetch(
      'pr#deleted',
      () =>
        new Promise<string>((resolve) => {
          resolveDeletedOnly = resolve
        })
    )

    cache.delete('pr#1')
    cache.delete('pr#deleted')

    const fresh = await cache.fetch('pr#1', async () => 'post-mutation')
    expect(fresh).toBe('post-mutation')
    expect(cache.get('pr#1')?.value).toBe('post-mutation')

    resolveStale('stale')
    resolveDeletedOnly('stale-deleted')
    await expect(stalePromise).resolves.toBe('stale')
    await expect(deletedOnlyPromise).resolves.toBe('stale-deleted')

    expect(cache.get('pr#1')?.value).toBe('post-mutation')
    expect(cache.get('pr#deleted')).toBeNull()

    let resolveDiffMatch!: (val: string) => void
    const diffMatchPromise = cache.fetch(
      'pr#1@all',
      () =>
        new Promise<string>((resolve) => {
          resolveDiffMatch = resolve
        })
    )
    let resolveDiffOther!: (val: string) => void
    const diffOtherPromise = cache.fetch(
      'pr#2@all',
      () =>
        new Promise<string>((resolve) => {
          resolveDiffOther = resolve
        })
    )

    cache.deletePrefix('pr#1@')
    resolveDiffMatch('stale-diff')
    resolveDiffOther('other-val')
    await expect(diffMatchPromise).resolves.toBe('stale-diff')
    await expect(diffOtherPromise).resolves.toBe('other-val')

    expect(cache.get('pr#1@all')).toBeNull()
    expect(cache.get('pr#2@all')?.value).toBe('other-val')
  })

  it('prevents older in-flight fetches from overwriting set() values or faster forced fetches', async () => {
    const cache = createSwrCache<string>({ staleTimeMs: 10_000, maxMemory: 10 })

    let resolveForSet!: (val: string) => void
    const beforeSetPromise = cache.fetch(
      'k-set',
      () =>
        new Promise<string>((resolve) => {
          resolveForSet = resolve
        })
    )
    cache.set('k-set', 'optimistic')
    resolveForSet('stale')
    await expect(beforeSetPromise).resolves.toBe('stale')
    expect(cache.get('k-set')?.value).toBe('optimistic')

    let resolveSlow!: (val: string) => void
    const slowPromise = cache.fetch(
      'k-force',
      () =>
        new Promise<string>((resolve) => {
          resolveSlow = resolve
        })
    )
    const forcedResult = await cache.fetch('k-force', async () => 'forced-fresh', { force: true })
    expect(forcedResult).toBe('forced-fresh')

    resolveSlow('stale-slow')
    await expect(slowPromise).resolves.toBe('stale-slow')
    expect(cache.get('k-force')?.value).toBe('forced-fresh')

    let resolveNormal!: (val: string) => void
    const normalPromise = cache.fetch(
      'k-force-err',
      () =>
        new Promise<string>((resolve) => {
          resolveNormal = resolve
        })
    )
    await expect(
      cache.fetch(
        'k-force-err',
        async () => {
          throw new Error('network')
        },
        { force: true }
      )
    ).rejects.toThrow('network')

    resolveNormal('valid-fallback')
    await expect(normalPromise).resolves.toBe('valid-fallback')
    expect(cache.get('k-force-err')?.value).toBe('valid-fallback')
  })

  it('does not let a later ordinary cache hit suppress an earlier in-flight forced refresh while preserving mutation and newer-force fencing', async () => {
    const cache = createSwrCache<string>({ staleTimeMs: 10_000, maxMemory: 10 })

    // 1. Forced refresh starts first, later ordinary fetch resolves first with cached old data,
    // then the forced refresh resolves and updates the cache.
    let resolveForced!: (val: string) => void
    const forcedPromise = cache.fetch(
      'auth',
      () =>
        new Promise<string>((resolve) => {
          resolveForced = resolve
        }),
      { force: true }
    )

    const ordinaryCachedPromise = cache.fetch('auth', async () => 'cached-old')
    await expect(ordinaryCachedPromise).resolves.toBe('cached-old')
    expect(cache.get('auth')?.value).toBe('cached-old')

    resolveForced('forced-fresh')
    await expect(forcedPromise).resolves.toBe('forced-fresh')
    expect(cache.get('auth')?.value).toBe('forced-fresh')

    // 2. Reverse settlement: forced refresh finishes first while an ordinary request is still in-flight;
    // the lagging ordinary request must not overwrite the forced result.
    cache.clear()
    let resolveForcedFast!: (val: string) => void
    const forcedFastPromise = cache.fetch(
      'auth-reverse',
      () =>
        new Promise<string>((resolve) => {
          resolveForcedFast = resolve
        }),
      { force: true }
    )
    let resolveOrdinaryLagging!: (val: string) => void
    const ordinaryLaggingPromise = cache.fetch(
      'auth-reverse',
      () =>
        new Promise<string>((resolve) => {
          resolveOrdinaryLagging = resolve
        })
    )

    resolveForcedFast('forced-fresh')
    await expect(forcedFastPromise).resolves.toBe('forced-fresh')
    resolveOrdinaryLagging('cached-old')
    await expect(ordinaryLaggingPromise).resolves.toBe('cached-old')
    expect(cache.get('auth-reverse')?.value).toBe('forced-fresh')

    // 3. Newer forced refresh still fences an older forced refresh, and set()/delete() still fence forced refreshes.
    let resolveOlderForced!: (val: string) => void
    const olderForcedPromise = cache.fetch(
      'k-forced-order',
      () =>
        new Promise<string>((resolve) => {
          resolveOlderForced = resolve
        }),
      { force: true }
    )
    const newerForced = await cache.fetch('k-forced-order', async () => 'newer-forced', { force: true })
    expect(newerForced).toBe('newer-forced')
    resolveOlderForced('older-forced')
    await expect(olderForcedPromise).resolves.toBe('older-forced')
    expect(cache.get('k-forced-order')?.value).toBe('newer-forced')

    let resolveMutatedForced!: (val: string) => void
    const mutatedForcedPromise = cache.fetch(
      'k-forced-set',
      () =>
        new Promise<string>((resolve) => {
          resolveMutatedForced = resolve
        }),
      { force: true }
    )
    cache.set('k-forced-set', 'explicit-set')
    resolveMutatedForced('stale-forced')
    await expect(mutatedForcedPromise).resolves.toBe('stale-forced')
    expect(cache.get('k-forced-set')?.value).toBe('explicit-set')

    let resolveDeletedForced!: (val: string) => void
    const deletedForcedPromise = cache.fetch(
      'k-forced-del',
      () =>
        new Promise<string>((resolve) => {
          resolveDeletedForced = resolve
        }),
      { force: true }
    )
    cache.delete('k-forced-del')
    resolveDeletedForced('stale-forced')
    await expect(deletedForcedPromise).resolves.toBe('stale-forced')
    expect(cache.get('k-forced-del')).toBeNull()
  })
})

describe('forced list refresh coalescing', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal('window', { localStorage: createMemoryStorage() })
    clearAllGitHubUiCaches()
  })

  it('shares one forced inbox refresh while in flight and runs a fresh one after it settles', async () => {
    const inbox = {
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 0, review_requested: 0, assigned: 0, mentioned: 0 }
    }
    let resolveFlight!: (value: typeof inbox) => void
    const fetcher = vi.fn(
      () =>
        new Promise<typeof inbox>((resolve) => {
          resolveFlight = resolve
        })
    )

    const first = fetchPrInboxFresh('alice-inbox', fetcher)
    const second = fetchPrInboxFresh('alice-inbox', fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)

    resolveFlight(inbox)
    await expect(Promise.all([first, second])).resolves.toEqual([inbox, inbox])
    expect(prInboxCache.get('alice-inbox')?.value).toBe(inbox)

    const nextFetcher = vi.fn(async () => ({ ...inbox, repositories: [] }))
    await fetchPrInboxFresh('alice-inbox', nextFetcher)
    expect(nextFetcher).toHaveBeenCalledTimes(1)
  })

  it('does not join a flight from a cleared cache generation', async () => {
    let resolveOld!: (value: number) => void
    const oldFlight = fetchIssueListFresh(
      'issues-k',
      () =>
        new Promise<number>((resolve) => {
          resolveOld = resolve
        })
    )
    clearAllGitHubUiCaches()
    const freshFetcher = vi.fn(async () => 2)

    await expect(fetchIssueListFresh('issues-k', freshFetcher)).resolves.toBe(2)
    expect(freshFetcher).toHaveBeenCalledTimes(1)

    resolveOld(1)
    await expect(oldFlight).resolves.toBe(1)
    expect(issueListCache.get('issues-k')?.value).toBe(2)
  })
})
