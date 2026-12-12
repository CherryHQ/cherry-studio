import { useCallback, useEffect, useRef } from 'react'

import type {
  AccountIssueDetail,
  AccountIssueList,
  AccountPullRequestDetail,
  AccountPullRequestInbox,
  GhAuthStatus,
  PullRequestSummary,
  WorkspaceGitHubStatus
} from '../server/rpcContract'

interface MemoryEntry<T> {
  value: T
  updatedAt: number
}

interface PersistedEntry<T> {
  readonly key: string
  readonly value: T
  readonly updatedAt: number
}

export interface CachedSnapshot<T> {
  readonly value: T
  readonly updatedAt: number
  readonly isStale: boolean
  readonly source: 'memory' | 'storage'
}

export interface SwrCacheOptions {
  readonly staleTimeMs: number
  readonly maxMemory: number
  readonly storageKey?: string
  readonly maxPersisted?: number
}

export interface SwrCache<T> {
  get(key: string): CachedSnapshot<T> | null
  set(key: string, value: T, opts?: { readonly persist?: boolean }): void
  fetch(
    key: string,
    fetcher: () => Promise<T>,
    opts?: { readonly force?: boolean; readonly persist?: boolean }
  ): Promise<T>
  delete(key: string): void
  clear(): void
}

function getSafeStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function readPersistedList<T>(storage: Storage | null, storageKey: string): PersistedEntry<T>[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(storageKey)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is PersistedEntry<T> =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as PersistedEntry<T>).key === 'string' &&
        typeof (item as PersistedEntry<T>).updatedAt === 'number' &&
        'value' in item
    )
  } catch {
    return []
  }
}

function writePersistedList<T>(storage: Storage | null, storageKey: string, list: readonly PersistedEntry<T>[]): void {
  if (!storage) return
  try {
    storage.setItem(storageKey, JSON.stringify(list))
  } catch {
    // Ignore storage quota or blocked storage errors.
  }
}

/**
 * Module-level SWR + optional localStorage LRU cache so plugin pages survive unmount/tab switches
 * and cold-start immediately while revalidating stale entries in the background.
 */
export function createSwrCache<T>(options: SwrCacheOptions): SwrCache<T> {
  const memory = new Map<string, MemoryEntry<T>>()
  const inFlight = new Map<string, Promise<T>>()
  const maxPersisted = options.maxPersisted ?? 0

  const touchMemory = (key: string, entry: MemoryEntry<T>): void => {
    memory.delete(key)
    if (memory.size >= options.maxMemory) {
      const oldest = memory.keys().next().value
      if (oldest !== undefined) memory.delete(oldest)
    }
    memory.set(key, entry)
  }

  const persistEntry = (key: string, entry: MemoryEntry<T>): void => {
    if (!options.storageKey || maxPersisted <= 0) return
    const storage = getSafeStorage()
    if (!storage) return
    const current = readPersistedList<T>(storage, options.storageKey).filter((item) => item.key !== key)
    current.push({ key, value: entry.value, updatedAt: entry.updatedAt })
    if (current.length > maxPersisted) {
      current.splice(0, current.length - maxPersisted)
    }
    writePersistedList(storage, options.storageKey, current)
  }

  return {
    get(key) {
      const mem = memory.get(key)
      if (mem) {
        touchMemory(key, mem)
        return {
          value: mem.value,
          updatedAt: mem.updatedAt,
          isStale: Date.now() - mem.updatedAt >= options.staleTimeMs,
          source: 'memory'
        }
      }

      if (options.storageKey) {
        const persisted = readPersistedList<T>(getSafeStorage(), options.storageKey).find((item) => item.key === key)
        if (persisted) {
          touchMemory(key, { value: persisted.value, updatedAt: persisted.updatedAt })
          return {
            value: persisted.value,
            updatedAt: persisted.updatedAt,
            isStale: Date.now() - persisted.updatedAt >= options.staleTimeMs,
            source: 'storage'
          }
        }
      }

      return null
    },

    set(key, value, opts) {
      const entry: MemoryEntry<T> = { value, updatedAt: Date.now() }
      touchMemory(key, entry)
      if (opts?.persist !== false) {
        persistEntry(key, entry)
      }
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
        if (existingFlight) return existingFlight
      }

      const promise = fetcher()
        .then((value) => {
          const entry: MemoryEntry<T> = { value, updatedAt: Date.now() }
          touchMemory(key, entry)
          if (opts?.persist !== false) {
            persistEntry(key, entry)
          }
          return value
        })
        .finally(() => {
          if (inFlight.get(key) === promise) {
            inFlight.delete(key)
          }
        })

      inFlight.set(key, promise)
      return promise
    },

    delete(key) {
      memory.delete(key)
      inFlight.delete(key)
      if (options.storageKey) {
        const storage = getSafeStorage()
        if (!storage) return
        const next = readPersistedList<T>(storage, options.storageKey).filter((item) => item.key !== key)
        writePersistedList(storage, options.storageKey, next)
      }
    },

    clear() {
      memory.clear()
      inFlight.clear()
      if (options.storageKey) {
        const storage = getSafeStorage()
        try {
          storage?.removeItem(options.storageKey)
        } catch {
          // Ignore blocked storage.
        }
      }
    }
  }
}

export interface SessionOverviewPrEntry {
  readonly owner?: string
  readonly repo?: string
  readonly number: number
  readonly title: string
  readonly state: PullRequestSummary['state']
  readonly isDraft: boolean
  readonly checksFailed: number
  readonly reviewDecision: PullRequestSummary['reviewDecision']
}

export function sessionOverviewPrKey(entry: {
  readonly owner?: string
  readonly repo?: string
  readonly number: number
}): string {
  return entry.owner && entry.repo ? `${entry.owner}/${entry.repo}#${entry.number}` : `#${entry.number}`
}

export function dedupeSessionOverviewPrEntries(entries: readonly SessionOverviewPrEntry[]): SessionOverviewPrEntry[] {
  const seen = new Set<string>()
  const result: SessionOverviewPrEntry[] = []
  for (const entry of entries) {
    const key = sessionOverviewPrKey(entry)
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
  maxMemory: 30,
  storageKey: 'cherry.plugin.github.workspaceStatus.v1',
  maxPersisted: 15
})

export const sessionPrListCache = createSwrCache<readonly SessionOverviewPrEntry[]>({
  staleTimeMs: 30_000,
  maxMemory: 50,
  storageKey: 'cherry.plugin.github.sessionPrs.v2',
  maxPersisted: 25
})

export const prInboxCache = createSwrCache<AccountPullRequestInbox>({
  staleTimeMs: 60_000,
  maxMemory: 20,
  storageKey: 'cherry.plugin.github.prInbox.v1',
  maxPersisted: 8
})

export const prDetailCache = createSwrCache<AccountPullRequestDetail>({
  staleTimeMs: 60_000,
  maxMemory: 50,
  storageKey: 'cherry.plugin.github.prDetails.v2',
  maxPersisted: 20
})

export const prDiffCache = createSwrCache<{ readonly diff: string; readonly truncated: boolean }>({
  staleTimeMs: 120_000,
  maxMemory: 30
})

export const issueListCache = createSwrCache<AccountIssueList>({
  staleTimeMs: 30_000,
  maxMemory: 20,
  storageKey: 'cherry.plugin.github.issueList.v1',
  maxPersisted: 8
})

export const issueDetailCache = createSwrCache<AccountIssueDetail>({
  staleTimeMs: 30_000,
  maxMemory: 50,
  storageKey: 'cherry.plugin.github.issueDetails.v1',
  maxPersisted: 20
})

export function prInboxCacheKey(params: {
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

export function prDetailCacheKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`
}

export function prDiffCacheKey(owner: string, repo: string, number: number, commitOid: string | null): string {
  return `${owner}/${repo}#${number}@${commitOid ?? 'all'}`
}

export function issueListCacheKey(params: {
  readonly query: string
  readonly scope: string
  readonly repo: string | null
  readonly label: string | null
  readonly state: string
  readonly sort: string
  readonly limit: number
}): string {
  return JSON.stringify([
    params.scope,
    params.repo ?? '',
    params.label ?? '',
    params.state,
    params.sort,
    params.limit,
    params.query
  ])
}

export function issueDetailCacheKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`
}

export function workspaceStatusCacheKey(workspacePath: string, sessionId?: string | null): string {
  return `${workspacePath}\0${sessionId ?? ''}`
}

export function sessionPrListCacheKey(
  sessionId: string | null | undefined,
  workspacePath: string | null | undefined
): string {
  return `${sessionId ?? ''}\0${workspacePath ?? ''}`
}

export function invalidatePrCaches(detailKey?: string): void {
  prInboxCache.clear()
  if (detailKey) {
    prDetailCache.delete(detailKey)
    prDiffCache.delete(`${detailKey}@all`)
  } else {
    workspaceStatusCache.clear()
    sessionPrListCache.clear()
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
