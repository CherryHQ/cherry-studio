import { useLayoutEffect } from 'react'
import { type Cache, type Middleware, type ScopedMutator, type State, unstable_serialize } from 'swr'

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

const INTERNAL_COMPANION_PREFIXES = ['$len$', '$ctx$'] as const

function resolveInfiniteBaseKey(key: string): string | undefined {
  for (const prefix of INTERNAL_COMPANION_PREFIXES) {
    if (key.startsWith(prefix)) return `$inf$${key.slice(prefix.length)}`
  }
  return undefined
}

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
    if ((this.activeCounts.get(key) ?? 0) > 0) return true
    const infiniteOwner = resolveInfiniteBaseKey(key)
    return infiniteOwner !== undefined && (this.activeCounts.get(infiniteOwner) ?? 0) > 0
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
      // Also release any companion infinite keys that were kept alive by this `$inf$` owner.
      if (key.startsWith('$inf$')) {
        const suffix = key.slice(5)
        for (const prefix of INTERNAL_COMPANION_PREFIXES) {
          const companion = `${prefix}${suffix}`
          if (this.store.has(companion) && !this.isPinned(companion)) {
            this.touchInactive(companion)
          }
        }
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

/**
 * SWR middleware that pins every mounted `useSWR` key inside a `BoundedSwrCache`
 * and releases it into the bounded inactive LRU pool on unmount.
 */
export function createBoundedSwrRetentionMiddleware(cache: BoundedSwrCache): Middleware {
  return (useSWRNext) => {
    return function useBoundedSwrRetention(key, fetcher, config) {
      const serializedKey = resolveSerializedKey(key)

      useLayoutEffect(() => {
        if (!serializedKey) return
        return cache.acquire(serializedKey)
      }, [serializedKey])

      return useSWRNext(key, fetcher, config)
    }
  }
}
