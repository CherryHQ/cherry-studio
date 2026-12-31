import { useCallback, useEffect, useSyncExternalStore } from 'react'

import { ipcApi } from '@renderer/ipc'
import type { AbsoluteFilePath, FileStat } from '@shared/types/file'

const CACHE_TTL_MS = 15_000
const MAX_CACHE_ENTRIES = 1000
const MAX_BATCH_SIZE = 200

interface CacheEntry {
  value: FileStat | null
  expiresAt: number
}

const statCache = new Map<AbsoluteFilePath, CacheEntry>()
const pathListeners = new Map<AbsoluteFilePath, Set<() => void>>()
const pendingBatch = new Set<AbsoluteFilePath>()
const inFlight = new Map<AbsoluteFilePath, Promise<FileStat | null>>()
const pendingResolvers = new Map<AbsoluteFilePath, Array<(value: FileStat | null) => void>>()

let flushScheduled = false
let cacheGeneration = 0

const noopUnsubscribe = () => {}

function isSameStat(a: FileStat | null | undefined, b: FileStat | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.kind === b.kind && a.size === b.size && a.createdAt === b.createdAt && a.modifiedAt === b.modifiedAt
}

function notifyPath(path: AbsoluteFilePath): void {
  const listeners = pathListeners.get(path)
  if (!listeners) return
  for (const listener of listeners) {
    listener()
  }
}

function setCachedStat(path: AbsoluteFilePath, value: FileStat | null, expiresAt: number): void {
  const existing = statCache.get(path)
  const unchanged = existing !== undefined && isSameStat(existing.value, value)
  const storedValue = unchanged ? existing.value : value

  // Delete before re-inserting so Map iteration order tracks LRU recency.
  statCache.delete(path)
  statCache.set(path, { value: storedValue, expiresAt })

  if (statCache.size > MAX_CACHE_ENTRIES) {
    const oldest = statCache.keys().next().value
    if (oldest !== undefined) statCache.delete(oldest)
  }

  if (!unchanged) notifyPath(path)
}

function resolveWaiters(path: AbsoluteFilePath, value: FileStat | null): void {
  inFlight.delete(path)
  const resolvers = pendingResolvers.get(path)
  if (!resolvers) return
  pendingResolvers.delete(path)
  for (const resolve of resolvers) {
    resolve(value)
  }
}

function flushBatch(): void {
  flushScheduled = false
  if (pendingBatch.size === 0) return

  const queued = Array.from(pendingBatch)
  pendingBatch.clear()
  const generation = cacheGeneration

  for (let offset = 0; offset < queued.length; offset += MAX_BATCH_SIZE) {
    const chunk = queued.slice(offset, offset + MAX_BATCH_SIZE)
    void ipcApi
      .request('file.batch_stat', { paths: chunk })
      .then((results) => {
        const expiresAt = Date.now() + CACHE_TTL_MS
        for (const path of chunk) {
          const value = results[path] ?? null
          if (generation === cacheGeneration) {
            setCachedStat(path, value, expiresAt)
          }
          resolveWaiters(path, value)
        }
      })
      .catch(() => {
        // Leave cache untouched on transport failures so a later retry can succeed.
        for (const path of chunk) {
          resolveWaiters(path, null)
        }
      })
  }
}

function subscribePath(path: AbsoluteFilePath, listener: () => void): () => void {
  let listeners = pathListeners.get(path)
  if (!listeners) {
    listeners = new Set()
    pathListeners.set(path, listeners)
  }
  listeners.add(listener)
  return () => {
    const current = pathListeners.get(path)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) pathListeners.delete(path)
  }
}

/** Pure cache read for `useSyncExternalStore`; never mutates or reads wall-clock time. */
export function getCachedFileStat(path: AbsoluteFilePath): FileStat | null | undefined {
  return statCache.get(path)?.value
}

function isCacheFresh(path: AbsoluteFilePath): boolean {
  const entry = statCache.get(path)
  return entry !== undefined && Date.now() < entry.expiresAt
}

/**
 * Request a filesystem stat for `path`, coalescing concurrent calls within the
 * same microtask into a single `file.batch_stat` IPC round-trip.
 */
export function requestFileStat(path: AbsoluteFilePath): Promise<FileStat | null> {
  const entry = statCache.get(path)
  if (entry !== undefined && Date.now() < entry.expiresAt) {
    return Promise.resolve(entry.value)
  }

  const existing = inFlight.get(path)
  if (existing) return existing

  const promise = new Promise<FileStat | null>((resolve) => {
    const resolvers = pendingResolvers.get(path)
    if (resolvers) {
      resolvers.push(resolve)
    } else {
      pendingResolvers.set(path, [resolve])
    }
  })

  inFlight.set(path, promise)
  pendingBatch.add(path)

  if (!flushScheduled) {
    flushScheduled = true
    queueMicrotask(flushBatch)
  }

  return promise
}

/** Drop cached stat entries (all paths when omitted) so subsequent reads re-probe disk. */
export function invalidateFileStatCache(paths?: readonly AbsoluteFilePath[]): void {
  if (!paths) {
    cacheGeneration += 1
    const affected = Array.from(pathListeners.keys())
    statCache.clear()
    for (const path of affected) notifyPath(path)
    return
  }

  for (const path of paths) {
    if (statCache.delete(path)) notifyPath(path)
  }
}

/** Reset all module-level batcher and cache state (for tests). */
export function resetFileStatCache(): void {
  cacheGeneration += 1
  flushScheduled = false
  statCache.clear()
  pendingBatch.clear()
  inFlight.clear()
  pendingResolvers.clear()
  pathListeners.clear()
}

export interface UseFileStatOptions {
  enabled?: boolean
  /** Optional debounce (ms) before enqueueing a cache-miss probe (useful while streaming). */
  delayMs?: number
}

/**
 * Subscribe to the cached filesystem stat of an absolute path, triggering a
 * micro-batched `file.batch_stat` IPC call on cache miss or TTL expiry.
 *
 * Returns `undefined` while pending or disabled, `null` when confirmed missing,
 * and `FileStat` when the path exists on disk.
 */
export function useFileStat(
  path: AbsoluteFilePath | null | undefined,
  options?: UseFileStatOptions
): FileStat | null | undefined {
  const enabled = options?.enabled ?? true
  const delayMs = options?.delayMs ?? 0
  const activePath = enabled && path ? path : null

  const subscribe = useCallback(
    (listener: () => void) => (activePath ? subscribePath(activePath, listener) : noopUnsubscribe),
    [activePath]
  )
  const getSnapshot = useCallback(() => (activePath ? getCachedFileStat(activePath) : undefined), [activePath])

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => undefined)

  useEffect(() => {
    if (!activePath || isCacheFresh(activePath)) return
    if (delayMs <= 0) {
      void requestFileStat(activePath)
      return
    }
    const timer = setTimeout(() => {
      void requestFileStat(activePath)
    }, delayMs)
    return () => clearTimeout(timer)
  }, [activePath, delayMs])

  return snapshot
}
