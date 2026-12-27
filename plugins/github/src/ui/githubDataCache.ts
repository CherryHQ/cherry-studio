import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'

import type {
  AccountIssueDetail,
  AccountIssueList,
  AccountPullRequestDetail,
  AccountPullRequestInbox,
  GhAuthStatus,
  PrArtifactsResult,
  PullRequestCheck,
  PullRequestSummary,
  WorkspaceGitHubStatus
} from '../server/rpcContract'
import { reviewDraftStore } from './prReviewDraftStore'

interface MemoryEntry<T> {
  value: T
  updatedAt: number
}

export interface CachedSnapshot<T> {
  readonly value: T
  readonly updatedAt: number
  readonly isStale: boolean
  readonly source: 'memory'
}

export interface SwrCacheOptions {
  readonly staleTimeMs: number
  readonly maxMemory: number
}

export interface SwrCache<T> {
  get(key: string): CachedSnapshot<T> | null
  getGeneration(): number
  set(key: string, value: T): void
  /** Marks an entry stale without dropping its value or aborting an in-flight revalidation. */
  markStale(key: string): void
  fetch(
    key: string,
    fetcher: () => Promise<T>,
    opts?: { readonly force?: boolean; readonly shouldCache?: (value: T) => boolean }
  ): Promise<T>
  delete(key: string): void
  deletePrefix(prefix: string): void
  clear(): void
}

const LEGACY_STORAGE_KEYS = [
  'cherry.plugin.github.prInbox.v1',
  'cherry.plugin.github.prDetails.v2',
  'cherry.plugin.github.issueList.v1',
  'cherry.plugin.github.issueDetails.v1',
  'cherry.plugin.github.reviewDrafts.v1',
  'cherry.plugin.github.prMergeMethod.v1'
] as const
const LEGACY_VIEWED_PREFIX = 'cherry.github.pr.viewed.'

/** Removes legacy un-managed localStorage entries left by earlier builds. */
export function purgeLegacyGitHubLocalStorage(): void {
  if (typeof window === 'undefined') return
  let storage: Storage
  try {
    // oxlint-disable-next-line no-restricted-properties -- Purge legacy pre-migration localStorage entries.
    storage = window.localStorage
  } catch {
    return
  }
  try {
    for (const key of LEGACY_STORAGE_KEYS) {
      storage.removeItem(key)
    }
    const dynamicKeys: string[] = []
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i)
      if (k && k.startsWith(LEGACY_VIEWED_PREFIX)) dynamicKeys.push(k)
    }
    for (const k of dynamicKeys) {
      storage.removeItem(k)
    }
  } catch {
    // Ignore blocked storage.
  }
}

purgeLegacyGitHubLocalStorage()

/**
 * In-memory LRU SWR cache with generation-fenced clears so host Clear Cache and account switches
 * immediately purge remote projections and suppress pre-clear in-flight repopulation.
 */
export function createSwrCache<T>(options: SwrCacheOptions): SwrCache<T> {
  interface FlightToken {
    readonly seq: number
    readonly force: boolean
    invalidated: boolean
  }

  interface InFlightEntry {
    readonly promise: Promise<T>
    readonly seq: number
  }

  const memory = new Map<string, MemoryEntry<T>>()
  const inFlight = new Map<string, InFlightEntry>()
  const activeFlights = new Map<string, Set<FlightToken>>()
  let generation = 0
  let flightSeq = 0

  const invalidateKeyFlights = (
    key: string,
    opts?: { readonly beforeSeq?: number; readonly includeForced?: boolean; readonly allOrdinary?: boolean }
  ): void => {
    const flights = activeFlights.get(key)
    if (!flights) return
    const beforeSeq = opts?.beforeSeq
    const includeForced = opts?.includeForced ?? true
    const allOrdinary = opts?.allOrdinary ?? false
    for (const token of flights) {
      if (!token.force && allOrdinary) {
        token.invalidated = true
        continue
      }
      if (!includeForced && token.force) continue
      if (beforeSeq === undefined || token.seq < beforeSeq) {
        token.invalidated = true
      }
    }
  }

  const touchMemory = (key: string, entry: MemoryEntry<T>): void => {
    memory.delete(key)
    while (memory.size >= options.maxMemory) {
      const oldest = memory.keys().next().value
      if (oldest === undefined) break
      memory.delete(oldest)
    }
    memory.set(key, entry)
  }

  return {
    get(key) {
      const mem = memory.get(key)
      if (!mem) return null
      touchMemory(key, mem)
      return {
        value: mem.value,
        updatedAt: mem.updatedAt,
        isStale: Date.now() - mem.updatedAt >= options.staleTimeMs,
        source: 'memory'
      }
    },

    getGeneration() {
      return generation
    },

    set(key, value) {
      invalidateKeyFlights(key)
      inFlight.delete(key)
      touchMemory(key, { value, updatedAt: Date.now() })
    },

    markStale(key) {
      const mem = memory.get(key)
      if (!mem) return
      touchMemory(key, { value: mem.value, updatedAt: 0 })
    },

    async fetch(key, fetcher, opts) {
      const force = opts?.force === true
      if (!force) {
        const mem = memory.get(key)
        if (mem && Date.now() - mem.updatedAt < options.staleTimeMs) {
          touchMemory(key, mem)
          return mem.value
        }
        const existingFlight = inFlight.get(key)
        if (existingFlight) return existingFlight.promise
      }

      const flightGen = generation
      const token: FlightToken = { seq: ++flightSeq, force, invalidated: false }
      let flights = activeFlights.get(key)
      if (!flights) {
        flights = new Set()
        activeFlights.set(key, flights)
      }
      flights.add(token)

      const releaseToken = (): void => {
        const keyFlights = activeFlights.get(key)
        if (!keyFlights) return
        keyFlights.delete(token)
        if (keyFlights.size === 0) activeFlights.delete(key)
      }

      let rawPromise: Promise<T>
      try {
        rawPromise = fetcher()
      } catch (err) {
        releaseToken()
        throw err
      }

      const promise = rawPromise
        .then((value) => {
          if (generation === flightGen && !token.invalidated && (opts?.shouldCache?.(value) ?? true)) {
            // Forced reads supersede concurrent ordinary flights and older forced ones;
            // ordinary reads only fence older ordinary flights so a cache hit cannot suppress a forced refresh.
            invalidateKeyFlights(key, {
              beforeSeq: token.seq,
              includeForced: force,
              allOrdinary: force
            })
            const currentFlight = inFlight.get(key)
            if (currentFlight && (force || currentFlight.seq < token.seq)) {
              inFlight.delete(key)
            }
            touchMemory(key, { value, updatedAt: Date.now() })
          }
          return value
        })
        .finally(() => {
          releaseToken()
          if (inFlight.get(key)?.promise === promise) {
            inFlight.delete(key)
          }
        })

      if (!force) {
        inFlight.set(key, { promise, seq: token.seq })
      }
      return promise
    },

    delete(key) {
      memory.delete(key)
      inFlight.delete(key)
      invalidateKeyFlights(key)
    },

    deletePrefix(prefix) {
      for (const k of [...memory.keys()]) {
        if (k.startsWith(prefix)) memory.delete(k)
      }
      for (const k of [...inFlight.keys()]) {
        if (k.startsWith(prefix)) inFlight.delete(k)
      }
      for (const [k, flights] of activeFlights) {
        if (k.startsWith(prefix)) {
          for (const token of flights) token.invalidated = true
        }
      }
    },

    clear() {
      generation += 1
      for (const flights of activeFlights.values()) {
        for (const token of flights) token.invalidated = true
      }
      activeFlights.clear()
      memory.clear()
      inFlight.clear()
    }
  }
}

export interface SessionOverviewPrEntry {
  readonly host?: string
  readonly owner?: string
  readonly repo?: string
  readonly number: number
  readonly title: string
  readonly state: PullRequestSummary['state']
  readonly isDraft: boolean
  readonly checksFailed: number
  readonly checksPending?: number
  readonly checksPassed?: number
  readonly reviewDecision: PullRequestSummary['reviewDecision']
}

export function countPullRequestChecksByState(checks: readonly PullRequestCheck[]): {
  readonly checksFailed: number
  readonly checksPending: number
  readonly checksPassed: number
} {
  let checksFailed = 0
  let checksPending = 0
  let checksPassed = 0
  for (const check of checks) {
    if (check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED') checksFailed += 1
    else if (check.normalizedState === 'PENDING') checksPending += 1
    else if (check.normalizedState === 'SUCCESS') checksPassed += 1
  }
  return { checksFailed, checksPending, checksPassed }
}

export function sessionOverviewPrKey(entry: {
  readonly host?: string
  readonly owner?: string
  readonly repo?: string
  readonly number: number
}): string {
  const host = entry.host?.trim().toLowerCase()
  if (entry.owner && entry.repo) {
    const repoPart = `${entry.owner}/${entry.repo}#${entry.number}`
    return host ? `${host}\0${repoPart}` : repoPart
  }
  return `#${entry.number}`
}

export function dedupeSessionOverviewPrEntries(entries: readonly SessionOverviewPrEntry[]): SessionOverviewPrEntry[] {
  const seen = new Set<string>()
  const result: SessionOverviewPrEntry[] = []
  for (const entry of entries) {
    const key = sessionOverviewPrKey(entry).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(entry)
  }
  return result
}

export const authStatusCache = createSwrCache<GhAuthStatus>({
  staleTimeMs: 60_000,
  maxMemory: 4
})

export const workspaceStatusCache = createSwrCache<WorkspaceGitHubStatus>({
  staleTimeMs: 30_000,
  maxMemory: 30
})

export const sessionPrListCache = createSwrCache<readonly SessionOverviewPrEntry[]>({
  staleTimeMs: 30_000,
  maxMemory: 50
})

export const prInboxCache = createSwrCache<AccountPullRequestInbox>({
  staleTimeMs: 60_000,
  maxMemory: 20
})

export const prDetailCache = createSwrCache<AccountPullRequestDetail>({
  staleTimeMs: 60_000,
  maxMemory: 50
})

export const prArtifactsCache = createSwrCache<PrArtifactsResult>({
  staleTimeMs: 120_000,
  maxMemory: 10
})

// Only a full reset clears reports. Ordinary PR edits leave this generation intact.
export const getGitHubPrResetGeneration = prArtifactsCache.getGeneration

export const prDiffCache = createSwrCache<{
  readonly diff: string
  readonly truncated: boolean
  readonly commitOid?: string
}>({
  staleTimeMs: 120_000,
  maxMemory: 30
})

export const issueListCache = createSwrCache<AccountIssueList>({
  staleTimeMs: 30_000,
  maxMemory: 20
})

export const issueDetailCache = createSwrCache<AccountIssueDetail>({
  staleTimeMs: 30_000,
  maxMemory: 50
})

export function useLoadGitHubListOnEntry<T>(
  requestSequence: { current: number },
  load: (force: boolean, revalidate: boolean, displayed?: T) => Promise<void>,
  displayed?: T
): void {
  const entering = useRef(true)
  const getDisplayed = useEffectEvent(() => displayed)

  // React Activity disconnects effects when a tab is hidden but preserves its refs.
  useLayoutEffect(
    () => () => {
      entering.current = true
      requestSequence.current += 1
    },
    [requestSequence]
  )

  useLayoutEffect(() => {
    const revalidate = entering.current
    entering.current = false
    void load(false, revalidate, getDisplayed())
  }, [load])
}

const cacheClearListeners = new Set<() => void>()
const prCacheResetListeners = new Set<() => void>()
let lastActiveIdentityKey: string | null = null

export function subscribeGitHubCacheCleared(listener: () => void): () => void {
  cacheClearListeners.add(listener)
  return () => {
    cacheClearListeners.delete(listener)
  }
}

export function subscribeGitHubPrCacheReset(listener: () => void): () => void {
  prCacheResetListeners.add(listener)
  return () => {
    prCacheResetListeners.delete(listener)
  }
}

const SIDEBAR_PR_FETCH_CONCURRENCY = 2
const GH_UNAVAILABLE_BACKOFF_MS = 30_000
let activeSidebarPrFetches = 0
let ghUnavailableUntil = 0
const sidebarPrQueue: Array<{
  readonly signal: AbortSignal
  readonly run: () => Promise<void>
  readonly resolve: () => void
}> = []

function drainSidebarPrQueue(): void {
  while (activeSidebarPrFetches < SIDEBAR_PR_FETCH_CONCURRENCY && sidebarPrQueue.length > 0) {
    const task = sidebarPrQueue.shift()!
    if (task.signal.aborted) {
      task.resolve()
      continue
    }
    activeSidebarPrFetches += 1
    void task
      .run()
      .catch(() => {
        // Callers handle their own errors; keep the queue draining.
      })
      .finally(() => {
        activeSidebarPrFetches -= 1
        task.resolve()
        drainSidebarPrQueue()
      })
  }
}

export function scheduleSidebarPrFetch(run: () => Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      const idx = sidebarPrQueue.findIndex((item) => item.signal === signal)
      if (idx >= 0) {
        sidebarPrQueue.splice(idx, 1)
        resolve()
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    sidebarPrQueue.push({
      signal,
      run,
      resolve: () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
    })
    drainSidebarPrQueue()
  })
}

export function isGhUnavailableBackoffActive(): boolean {
  return Date.now() < ghUnavailableUntil
}

export function markGhUnavailableBackoff(): void {
  ghUnavailableUntil = Date.now() + GH_UNAVAILABLE_BACKOFF_MS
}

export function clearGhUnavailableBackoff(): void {
  ghUnavailableUntil = 0
}

export function clearAllGitHubUiCaches(opts?: { readonly preserveAuth?: boolean }): void {
  if (!opts?.preserveAuth) {
    authStatusCache.clear()
    lastActiveIdentityKey = null
  }
  clearGhUnavailableBackoff()
  while (sidebarPrQueue.length > 0) {
    sidebarPrQueue.shift()?.resolve()
  }
  workspaceStatusCache.clear()
  sessionPrListCache.clear()
  prInboxCache.clear()
  prDetailCache.clear()
  prArtifactsCache.clear()
  prDiffCache.clear()
  issueListCache.clear()
  issueDetailCache.clear()
  reviewDraftStore.clearAll()
  purgeLegacyGitHubLocalStorage()
  for (const listener of [...prCacheResetListeners]) {
    try {
      listener()
    } catch {
      // Isolate subscriber errors.
    }
  }
  if (!opts?.preserveAuth) {
    for (const listener of [...cacheClearListeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}

export function getGitHubIdentityKey(
  auth: Pick<GhAuthStatus, 'installed' | 'authenticated' | 'host' | 'username'> | null
): string | null {
  if (!auth?.installed || !auth.authenticated || !auth.username?.trim()) return null
  return gitHubViewerKey(auth.host, auth.username)
}

export function gitHubViewerKey(host: string, login: string): string {
  return `${host.trim().toLowerCase()}::${login.trim().toLowerCase()}`
}

export function getLastGitHubIdentityKey(): string | null {
  return lastActiveIdentityKey
}

export function syncGitHubIdentity(
  auth: Pick<GhAuthStatus, 'installed' | 'authenticated' | 'host' | 'username'> | null
): string | null {
  const next = getGitHubIdentityKey(auth)
  if (lastActiveIdentityKey !== null && next !== lastActiveIdentityKey) {
    clearAllGitHubUiCaches({ preserveAuth: true })
  }
  lastActiveIdentityKey = next
  return next
}

export function prInboxCacheKey(params: {
  readonly identityKey: string
  readonly query: string
  readonly filter: string
  readonly state: string
  readonly sort: string
  readonly repo?: string
  readonly author?: string
  readonly labels?: readonly string[]
  readonly draft?: string
  readonly review?: string
  readonly checks?: string
  readonly limit: number
}): string {
  return JSON.stringify([
    params.identityKey,
    params.filter,
    params.state,
    params.sort,
    params.repo ?? '',
    params.author ?? '',
    [...(params.labels ?? [])].sort(),
    params.draft ?? 'all',
    params.review ?? 'all',
    params.checks ?? 'all',
    params.limit,
    params.query
  ])
}

export function prDetailCacheKey(identityKey: string, owner: string, repo: string, number: number): string {
  return `${identityKey}\0${owner}/${repo}#${number}`
}

export function prRevisionCacheKey(
  identityKey: string,
  owner: string,
  repo: string,
  number: number,
  revision: string
): string {
  return `${prDetailCacheKey(identityKey, owner, repo, number)}@${revision}`
}

export function issueListCacheKey(params: {
  readonly identityKey: string
  readonly query: string
  readonly scope: string
  readonly repo: string | null
  readonly label: string | null
  readonly state: string
  readonly sort: string
  readonly limit: number
}): string {
  return JSON.stringify([
    params.identityKey,
    params.scope,
    params.repo ?? '',
    params.label ?? '',
    params.state,
    params.sort,
    params.limit,
    params.query
  ])
}

export function issueDetailCacheKey(identityKey: string, owner: string, repo: string, number: number): string {
  return `${identityKey}\0${owner}/${repo}#${number}`
}

export function workspaceStatusCacheKey(workspacePath: string, sessionId?: string | null): string {
  return `${workspacePath}\0${sessionId ?? ''}`
}

let workspaceStatusStaleEpoch = 0
let staleEpochPending = false

export function markWorkspaceStatusStale(workspacePath: string, sessionId?: string | null): void {
  workspaceStatusCache.markStale(workspaceStatusCacheKey(workspacePath, sessionId))
  // Sibling listeners fire for the same invalidation; share one epoch so they share one revalidation.
  if (!staleEpochPending) {
    staleEpochPending = true
    workspaceStatusStaleEpoch += 1
    queueMicrotask(() => {
      staleEpochPending = false
    })
  }
}

export function markSessionPrListStale(sessionId: string | null | undefined, workspacePath?: string | null): void {
  sessionPrListCache.markStale(sessionPrListCacheKey(sessionId, workspacePath))
}

const freshWorkspaceStatusFlights = new Map<string, Promise<WorkspaceGitHubStatus>>()

/**
 * Coalesces forced workspace status revalidation across mounted consumers so a
 * stale cache triggers one `gh`/`git` round-trip instead of one per component.
 */
export function fetchWorkspaceStatusFresh(
  key: string,
  fetcher: () => Promise<WorkspaceGitHubStatus>
): Promise<WorkspaceGitHubStatus> {
  const flightKey = `${workspaceStatusCache.getGeneration()}\0${workspaceStatusStaleEpoch}\0${key}`
  const existing = freshWorkspaceStatusFlights.get(flightKey)
  if (existing) return existing
  const promise = workspaceStatusCache.fetch(key, fetcher, { force: true }).finally(() => {
    if (freshWorkspaceStatusFlights.get(flightKey) === promise) freshWorkspaceStatusFlights.delete(flightKey)
  })
  freshWorkspaceStatusFlights.set(flightKey, promise)
  return promise
}

function createForcedFetchCoalescer<T>(
  cache: SwrCache<T>
): (key: string, fetcher: () => Promise<T>, shouldCache?: (value: T) => boolean) => Promise<T> {
  const flights = new Map<string, Promise<T>>()
  return (key, fetcher, shouldCache) => {
    const flightKey = `${cache.getGeneration()}\0${key}`
    const existing = flights.get(flightKey)
    if (existing) return existing
    const pending = cache
      .fetch(key, fetcher, shouldCache ? { force: true, shouldCache } : { force: true })
      .finally(() => {
        if (flights.get(flightKey) === pending) flights.delete(flightKey)
      })
    flights.set(flightKey, pending)
    return pending
  }
}

/**
 * Reuses an in-flight forced auth check so a remounted list page does not start
 * another `gh auth status` round-trip while the first check is still running.
 */
export const fetchAuthStatusFresh = createForcedFetchCoalescer(authStatusCache)

/**
 * Reuses an in-flight forced PR inbox refresh for the same account and query so a
 * remount or a manual refresh during revalidation runs one GitHub search.
 */
export const fetchPrInboxFresh = createForcedFetchCoalescer(prInboxCache)

/** Same in-flight reuse for the Issues list refresh. */
export const fetchIssueListFresh = createForcedFetchCoalescer(issueListCache)

export function sessionPrListCacheKey(
  sessionId: string | null | undefined,
  workspacePath: string | null | undefined
): string {
  return `${sessionId ?? ''}\0${workspacePath ?? ''}`
}

export function invalidatePrCaches(detailKey?: string): void {
  clearGhUnavailableBackoff()
  workspaceStatusCache.clear()
  sessionPrListCache.clear()
  prInboxCache.clear()
  if (detailKey) {
    prDetailCache.delete(detailKey)
    prDiffCache.deletePrefix(`${detailKey}@`)
  } else {
    prDetailCache.clear()
    prDiffCache.clear()
  }
}

export function invalidateIssueCaches(detailKey?: string): void {
  issueListCache.clear()
  if (detailKey) {
    issueDetailCache.delete(detailKey)
  } else {
    issueDetailCache.clear()
  }
}

/**
 * Debounced hover/focus intent prefetcher matching T3 Code's 150ms dwell heuristic so moving
 * across rows avoids wasted requests while resting on a row preloads its detail before click.
 */
export function useIntentPrefetch<T>(
  onPrefetch: (target: T) => void,
  delayMs = 150
): {
  readonly schedule: (target: T) => void
  readonly cancel: () => void
} {
  const timerRef = useRef<number | null>(null)
  const callbackRef = useRef(onPrefetch)
  callbackRef.current = onPrefetch

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const schedule = useCallback(
    (target: T) => {
      cancel()
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        callbackRef.current(target)
      }, delayMs)
    },
    [cancel, delayMs]
  )

  useEffect(() => cancel, [cancel])

  return { schedule, cancel }
}
