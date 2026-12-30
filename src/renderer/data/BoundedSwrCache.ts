import { useCallback, useLayoutEffect, useRef } from 'react'
import { type Cache, type Middleware, type ScopedMutator, type State, unstable_serialize } from 'swr'
import { infinite, type SWRInfiniteConfiguration, type SWRInfiniteKeyLoader } from 'swr/infinite'

export interface RootDataApiSwrTarget {
  cache: Cache
  mutate: ScopedMutator
}

let activeRootDataApiSwrTarget: RootDataApiSwrTarget | null = null

/**
 * Register the active window's root SWR cache and mutator so non-React
 * `invalidateDataApiCache` calls invalidate the bounded root cache.
 */
export function registerRootDataApiSwrTarget(target: RootDataApiSwrTarget): () => void {
  activeRootDataApiSwrTarget = target
  return () => {
    if (activeRootDataApiSwrTarget === target) {
      activeRootDataApiSwrTarget = null
    }
  }
}

export function getActiveRootDataApiSwrTarget(): RootDataApiSwrTarget | null {
  return activeRootDataApiSwrTarget
}

export const DEFAULT_MAX_INACTIVE_SWR_ENTRIES = 256

export interface BoundedSwrCacheOptions {
  /** Maximum number of inactive (unmounted) SWR cache entries retained before LRU eviction. */
  maxInactiveEntries?: number
}

const INFINITE_KEY_PREFIX = '$inf$'

/**
 * SWR-compatible Cache that caps inactive (unmounted) entries with O(1) LRU eviction
 * while pinning all currently mounted keys via reference-counted `acquire` / release.
 */
export class BoundedSwrCache implements Cache<any> {
  private readonly store = new Map<string, State<any, any>>()
  private readonly activeCounts = new Map<string, number>()
  private readonly inactiveOrder = new Map<string, true>()
  private readonly maxInactiveEntries: number

  constructor(options?: BoundedSwrCacheOptions) {
    const cap = options?.maxInactiveEntries ?? DEFAULT_MAX_INACTIVE_SWR_ENTRIES
    this.maxInactiveEntries = Math.max(0, Math.floor(cap))
  }

  get size(): number {
    return this.store.size
  }

  get activeSize(): number {
    return this.activeCounts.size
  }

  get inactiveSize(): number {
    return this.inactiveOrder.size
  }

  private isPinned(key: string): boolean {
    return (this.activeCounts.get(key) ?? 0) > 0
  }

  private touchInactive(key: string): void {
    this.inactiveOrder.delete(key)
    this.inactiveOrder.set(key, true)
  }

  private evictInactiveOverflow(): void {
    if (this.inactiveOrder.size <= this.maxInactiveEntries) return
    for (const candidate of this.inactiveOrder.keys()) {
      if (this.inactiveOrder.size <= this.maxInactiveEntries) break
      if (this.isPinned(candidate)) {
        this.inactiveOrder.delete(candidate)
        continue
      }
      this.inactiveOrder.delete(candidate)
      this.store.delete(candidate)
    }
  }

  /** Read a cached state without mutating inactive LRU recency. */
  peek(key: string): State<any, any> | undefined {
    return this.store.get(key)
  }

  acquire(key: string): () => void {
    if (!key) return () => {}
    const next = (this.activeCounts.get(key) ?? 0) + 1
    this.activeCounts.set(key, next)
    this.inactiveOrder.delete(key)

    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.activeCounts.get(key)
      if (!current) return
      if (current > 1) {
        this.activeCounts.set(key, current - 1)
        return
      }
      this.activeCounts.delete(key)
      if (this.store.has(key)) {
        this.touchInactive(key)
      }
      this.evictInactiveOverflow()
    }
  }

  get(key: string): State<any, any> | undefined {
    const value = this.store.get(key)
    if (value !== undefined && this.inactiveOrder.has(key)) {
      this.touchInactive(key)
    }
    return value
  }

  set(key: string, value: State<any, any>): void {
    this.store.set(key, value)
    if (this.isPinned(key)) {
      this.inactiveOrder.delete(key)
      return
    }
    this.touchInactive(key)
    this.evictInactiveOverflow()
  }

  delete(key: string): void {
    this.store.delete(key)
    this.inactiveOrder.delete(key)
  }

  keys(): IterableIterator<string> {
    return this.store.keys()
  }
}

function resolveSerializedKey(key: unknown): string {
  try {
    const resolved = typeof key === 'function' ? (key as () => unknown)() : key
    if (!resolved) return ''
    return unstable_serialize(resolved as Parameters<typeof unstable_serialize>[0])
  } catch {
    return ''
  }
}

function resolveInfiniteOwnerKey(getKey: SWRInfiniteKeyLoader): string {
  try {
    const firstPageKey = resolveSerializedKey(getKey(0, null))
    return firstPageKey ? `${INFINITE_KEY_PREFIX}${firstPageKey}` : ''
  } catch {
    return ''
  }
}

function collectInfiniteKeys(
  cache: BoundedSwrCache,
  getKey: SWRInfiniteKeyLoader,
  ownerKey: string,
  pageSize: number,
  parallel: boolean
): Set<string> {
  const keys = new Set<string>()
  if (!ownerKey) return keys
  keys.add(ownerKey)
  const aggregateData = cache.peek(ownerKey)?.data
  let previousPageData: unknown = null
  const limit = Math.max(1, pageSize)
  for (let i = 0; i < limit; i += 1) {
    if (i > 0 && !parallel && previousPageData === undefined) break
    let pageArg: unknown
    try {
      pageArg = getKey(i, parallel ? null : previousPageData)
    } catch {
      break
    }
    if (!pageArg) break
    const pageKey = resolveSerializedKey(pageArg)
    if (!pageKey) break
    keys.add(pageKey)
    if (!parallel) {
      const pageEntry = cache.peek(pageKey)
      previousPageData =
        pageEntry && 'data' in pageEntry ? pageEntry.data : Array.isArray(aggregateData) ? aggregateData[i] : undefined
    }
  }
  return keys
}

/**
 * SWR middleware that pins every mounted `useSWR` and `useSWRInfinite` key
 * (including `$inf$` aggregates and all active page records) inside a
 * `BoundedSwrCache` and releases them into the bounded inactive LRU pool on unmount.
 */
export function createBoundedSwrRetentionMiddleware(cache: BoundedSwrCache): Middleware {
  return (useSWRNext) => {
    return function useBoundedSwrRetention(key, fetcher, config) {
      const isInfinite = typeof key === 'function' && Boolean(config.use?.includes(infinite))
      const rawGetKey = isInfinite ? (key as SWRInfiniteKeyLoader) : undefined
      const parallel = isInfinite && Boolean((config as SWRInfiniteConfiguration).parallel)

      const activePinsRef = useRef<Map<string, () => void>>(new Map())
      const isMountedRef = useRef(false)
      const ownerKeyRef = useRef('')
      const rawGetKeyRef = useRef(rawGetKey)
      rawGetKeyRef.current = rawGetKey

      const pinKey = useCallback((cacheKey: string): void => {
        if (!cacheKey || activePinsRef.current.has(cacheKey)) return
        activePinsRef.current.set(cacheKey, cache.acquire(cacheKey))
      }, [])

      // Wrap infinite page loaders so pages fetched during `setSize`/revalidation are pinned
      // synchronously before SWR writes them to `cache.set(...)`.
      const effectiveKey = rawGetKey
        ? (((pageIndex: number, previousPageData: unknown) => {
            const loader = rawGetKeyRef.current
            const pageArg = loader ? loader(pageIndex, previousPageData) : null
            if (isMountedRef.current && pageArg) {
              const pageKey = resolveSerializedKey(pageArg)
              if (pageKey) {
                if (pageIndex === 0) {
                  const owner = `${INFINITE_KEY_PREFIX}${pageKey}`
                  if (ownerKeyRef.current === owner) {
                    pinKey(owner)
                    pinKey(pageKey)
                  }
                } else if (ownerKeyRef.current) {
                  pinKey(pageKey)
                }
              }
            }
            return pageArg
          }) as unknown as typeof key)
        : key

      const result = useSWRNext(effectiveKey, fetcher, config)

      const ownerKey = rawGetKey ? resolveInfiniteOwnerKey(rawGetKey) : resolveSerializedKey(key)
      const infiniteSize =
        isInfinite && 'size' in result && typeof (result as { size?: unknown }).size === 'number'
          ? (result as { size: number }).size
          : 0

      useLayoutEffect(() => {
        const activePins = activePinsRef.current
        isMountedRef.current = true
        return () => {
          isMountedRef.current = false
          ownerKeyRef.current = ''
          for (const release of activePins.values()) release()
          activePins.clear()
        }
      }, [])

      const desiredKeys = rawGetKey
        ? [...collectInfiniteKeys(cache, rawGetKey, ownerKey, infiniteSize, parallel)]
        : ownerKey
          ? [ownerKey]
          : []
      const desiredSignature = desiredKeys.join('\0')
      const isValidating = Boolean(ownerKey && cache.peek(ownerKey)?.isValidating)

      useLayoutEffect(() => {
        const ownerChanged = ownerKeyRef.current !== ownerKey
        ownerKeyRef.current = ownerKey

        const desired = new Set(desiredSignature ? desiredSignature.split('\0') : [])
        for (const cacheKey of desired) {
          pinKey(cacheKey)
        }

        if (ownerChanged || !isValidating) {
          for (const [pinnedKey, release] of activePinsRef.current) {
            if (!desired.has(pinnedKey)) {
              activePinsRef.current.delete(pinnedKey)
              release()
            }
          }
        }
      }, [desiredSignature, isValidating, ownerKey, pinKey])

      return result
    }
  }
}
