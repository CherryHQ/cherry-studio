import { LRUCache } from 'lru-cache'
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import useSWR, { type Cache, type State, useSWRConfig } from 'swr'

import type { BoundPluginScope } from '@cherrystudio/plugin-sdk/host'
import type { PluginQueryOptions, PluginQueryResult } from '@cherrystudio/plugin-sdk/ui'

import type { PluginBarrierSnapshot, UiPluginRegistry } from './uiPluginRegistry'

const DEFAULT_STALE_TIME_MS = 30_000
const DEFAULT_JITTER_RATIO = 0.15
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000
export const PLUGIN_QUERY_MAX_INACTIVE_ENTRIES = 200

interface PluginCachePartition {
  readonly activeCounts: Map<string, number>
  readonly active: Map<string, State<any, any>>
  readonly inactive: LRUCache<string, State<any, any>>
}

function extractPluginId(swrKey: string): string {
  const sep = swrKey.indexOf('\0')
  return sep >= 0 ? swrKey.slice(0, sep) : swrKey
}

/**
 * SWR `Cache` implementation partitioned by `pluginId`: active mounted keys stay
 * pinned while inactive keys are strictly bounded per plugin via `LRUCache`.
 */
export class PartitionedPluginSwrCache implements Cache<any> {
  private readonly partitions = new Map<string, PluginCachePartition>()

  constructor(private readonly maxInactivePerPlugin = PLUGIN_QUERY_MAX_INACTIVE_ENTRIES) {}

  private ensurePartition(pluginId: string): PluginCachePartition {
    let partition = this.partitions.get(pluginId)
    if (!partition) {
      partition = {
        activeCounts: new Map(),
        active: new Map(),
        inactive: new LRUCache<string, State<any, any>>({ max: this.maxInactivePerPlugin })
      }
      this.partitions.set(pluginId, partition)
    }
    return partition
  }

  acquire(swrKey: string): () => void {
    const pluginId = extractPluginId(swrKey)
    const partition = this.ensurePartition(pluginId)
    const nextCount = (partition.activeCounts.get(swrKey) ?? 0) + 1
    partition.activeCounts.set(swrKey, nextCount)
    if (nextCount === 1 && partition.inactive.has(swrKey)) {
      const existing = partition.inactive.get(swrKey)
      partition.inactive.delete(swrKey)
      if (existing !== undefined) partition.active.set(swrKey, existing)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const current = partition.activeCounts.get(swrKey) ?? 0
      if (current <= 1) {
        partition.activeCounts.delete(swrKey)
        const state = partition.active.get(swrKey)
        partition.active.delete(swrKey)
        if (state !== undefined) partition.inactive.set(swrKey, state)
      } else {
        partition.activeCounts.set(swrKey, current - 1)
      }
    }
  }

  isKeyActive(swrKey: string): boolean {
    const partition = this.partitions.get(extractPluginId(swrKey))
    return (partition?.activeCounts.get(swrKey) ?? 0) > 0
  }

  get(key: string): State<any, any> | undefined {
    const partition = this.partitions.get(extractPluginId(key))
    if (!partition) return undefined
    return partition.active.get(key) ?? partition.inactive.get(key)
  }

  set(key: string, value: State<any, any>): void {
    const partition = this.ensurePartition(extractPluginId(key))
    if ((partition.activeCounts.get(key) ?? 0) > 0) {
      partition.inactive.delete(key)
      partition.active.set(key, value)
    } else {
      partition.active.delete(key)
      partition.inactive.set(key, value)
    }
  }

  delete(key: string): void {
    const partition = this.partitions.get(extractPluginId(key))
    if (!partition) return
    partition.active.delete(key)
    partition.inactive.delete(key)
  }

  *keys(): IterableIterator<string> {
    for (const partition of this.partitions.values()) {
      for (const key of partition.active.keys()) yield key
      for (const key of partition.inactive.keys()) yield key
    }
  }

  clearPlugin(pluginId: string): void {
    const partition = this.partitions.get(pluginId)
    if (!partition) return
    partition.active.clear()
    partition.inactive.clear()
  }

  getPluginEntryCount(pluginId: string): number {
    const partition = this.partitions.get(pluginId)
    if (!partition) return 0
    return partition.active.size + partition.inactive.size
  }

  clearAll(): void {
    this.partitions.clear()
  }
}

/**
 * Window-scoped host manager bridging `usePluginQuery` onto the host's SWR runtime,
 * enforcing `(generation, cacheEpoch)` barrier aborts and per-plugin cache resets.
 */
export class PluginQueryHostManager {
  readonly cache: PartitionedPluginSwrCache
  private readonly keyControllers = new Map<string, Set<AbortController>>()
  private readonly pluginControllers = new Map<string, Set<AbortController>>()
  private readonly pendingForceKeys = new Set<string>()
  private readonly scheduledEventMutates = new Set<string>()
  private readonly failureCounts = new Map<string, number>()
  private readonly updatedAtMap = new Map<string, number>()
  private readonly flightSeqs = new Map<string, number>()
  private readonly barrierUnsubs = new Map<string, () => void>()
  private readonly lastBarriers = new Map<string, PluginBarrierSnapshot>()

  constructor(
    private readonly registry: UiPluginRegistry,
    maxInactivePerPlugin = PLUGIN_QUERY_MAX_INACTIVE_ENTRIES
  ) {
    this.cache = new PartitionedPluginSwrCache(maxInactivePerPlugin)
  }

  ensureBarrierSubscription(pluginId: string): void {
    if (this.barrierUnsubs.has(pluginId)) return
    this.lastBarriers.set(pluginId, this.registry.getBarrier(pluginId))
    const unsub = this.registry.onBarrierChange(pluginId, (next) => {
      const prev = this.lastBarriers.get(pluginId)
      this.lastBarriers.set(pluginId, next)
      const epochAdvanced = prev ? next.cacheEpoch !== prev.cacheEpoch : false
      const generationChanged = prev ? next.generation !== prev.generation : false
      const deactivated = next.registered && !next.active
      if (epochAdvanced || generationChanged || deactivated) {
        this.resetPlugin(pluginId)
      }
    })
    this.barrierUnsubs.set(pluginId, unsub)
  }

  resetPlugin(pluginId: string): void {
    const controllers = this.pluginControllers.get(pluginId)
    if (controllers) {
      for (const controller of [...controllers]) {
        controller.abort()
      }
      controllers.clear()
      this.pluginControllers.delete(pluginId)
    }
    const prefix = `${pluginId}\0`
    for (const key of [...this.keyControllers.keys()]) {
      if (key.startsWith(prefix)) this.keyControllers.delete(key)
    }
    for (const key of [...this.pendingForceKeys]) {
      if (key.startsWith(prefix)) this.pendingForceKeys.delete(key)
    }
    for (const key of [...this.scheduledEventMutates]) {
      if (key.startsWith(prefix)) this.scheduledEventMutates.delete(key)
    }
    for (const key of [...this.failureCounts.keys()]) {
      if (key.startsWith(prefix)) this.failureCounts.delete(key)
    }
    for (const key of [...this.updatedAtMap.keys()]) {
      if (key.startsWith(prefix)) this.updatedAtMap.delete(key)
    }
    for (const key of [...this.flightSeqs.keys()]) {
      if (key.startsWith(prefix)) this.flightSeqs.delete(key)
    }
    this.cache.clearPlugin(pluginId)
  }

  acquireKey(swrKey: string): () => void {
    const releaseCache = this.cache.acquire(swrKey)
    return () => {
      releaseCache()
      if (!this.cache.isKeyActive(swrKey)) {
        this.abortKey(swrKey)
      }
    }
  }

  trackController(pluginId: string, swrKey: string, controller: AbortController): () => void {
    let keySet = this.keyControllers.get(swrKey)
    if (!keySet) {
      keySet = new Set()
      this.keyControllers.set(swrKey, keySet)
    }
    keySet.add(controller)

    let pluginSet = this.pluginControllers.get(pluginId)
    if (!pluginSet) {
      pluginSet = new Set()
      this.pluginControllers.set(pluginId, pluginSet)
    }
    pluginSet.add(controller)

    return () => {
      keySet?.delete(controller)
      if (keySet && keySet.size === 0) this.keyControllers.delete(swrKey)
      pluginSet?.delete(controller)
      if (pluginSet && pluginSet.size === 0) this.pluginControllers.delete(pluginId)
    }
  }

  abortKey(swrKey: string): void {
    const controllers = this.keyControllers.get(swrKey)
    if (!controllers) return
    for (const controller of [...controllers]) {
      controller.abort()
    }
  }

  beginFlight(swrKey: string): number {
    const next = (this.flightSeqs.get(swrKey) ?? 0) + 1
    this.flightSeqs.set(swrKey, next)
    return next
  }

  bumpFlight(swrKey: string): void {
    this.flightSeqs.set(swrKey, (this.flightSeqs.get(swrKey) ?? 0) + 1)
  }

  isLatestFlight(swrKey: string, seq: number): boolean {
    return this.flightSeqs.get(swrKey) === seq
  }

  markForce(swrKey: string): void {
    this.pendingForceKeys.add(swrKey)
  }

  /** Coalesces synchronous multi-observer event triggers for the same key into one revalidation. */
  scheduleEventRevalidate(swrKey: string, trigger: () => void): void {
    if (this.scheduledEventMutates.has(swrKey)) return
    this.scheduledEventMutates.add(swrKey)
    queueMicrotask(() => {
      if (!this.scheduledEventMutates.delete(swrKey)) return
      if (!this.cache.isKeyActive(swrKey)) return
      trigger()
    })
  }

  consumeForce(swrKey: string): boolean {
    if (!this.pendingForceKeys.has(swrKey)) return false
    this.pendingForceKeys.delete(swrKey)
    return true
  }

  recordSuccess(swrKey: string): void {
    this.failureCounts.delete(swrKey)
    const prev = this.updatedAtMap.get(swrKey) ?? 0
    this.updatedAtMap.set(swrKey, Math.max(Date.now(), prev + 1))
  }

  recordError(swrKey: string): void {
    this.failureCounts.set(swrKey, (this.failureCounts.get(swrKey) ?? 0) + 1)
  }

  getFailureCount(swrKey: string): number {
    return this.failureCounts.get(swrKey) ?? 0
  }

  getUpdatedAt(swrKey: string | null): number | undefined {
    return swrKey ? this.updatedAtMap.get(swrKey) : undefined
  }

  dispose(): void {
    for (const unsub of this.barrierUnsubs.values()) unsub()
    this.barrierUnsubs.clear()
    for (const controllers of this.pluginControllers.values()) {
      for (const controller of [...controllers]) controller.abort()
    }
    this.pluginControllers.clear()
    this.keyControllers.clear()
    this.pendingForceKeys.clear()
    this.scheduledEventMutates.clear()
    this.failureCounts.clear()
    this.updatedAtMap.clear()
    this.flightSeqs.clear()
    this.cache.clearAll()
  }
}

export function useHostPluginQuery<T>(
  manager: PluginQueryHostManager,
  registry: UiPluginRegistry,
  pluginId: string,
  options: PluginQueryOptions<T>,
  subscribeEvent: BoundPluginScope['subscribeEvent']
): PluginQueryResult<T> {
  if (!options.key) {
    throw new Error('usePluginQuery requires a non-empty key')
  }

  manager.ensureBarrierSubscription(pluginId)

  const barrier = useSyncExternalStore(
    useCallback((listener) => registry.onBarrierChange(pluginId, listener), [pluginId, registry]),
    useCallback(() => registry.getBarrier(pluginId), [pluginId, registry]),
    useCallback(() => registry.getBarrier(pluginId), [pluginId, registry])
  )

  const enabled = options.enabled !== false && (!barrier.registered || barrier.active)
  const swrKey = enabled ? `${pluginId}\0${barrier.generation}\0${barrier.cacheEpoch}\0${options.key}` : null

  const optionsRef = useRef(options)
  optionsRef.current = options
  const barrierRef = useRef(barrier)
  barrierRef.current = barrier
  const latestDataRef = useRef<T | undefined>(undefined)
  const latestErrorRef = useRef<unknown>(undefined)

  const { mutate } = useSWRConfig()

  useEffect(() => {
    if (!swrKey) return
    return manager.acquireKey(swrKey)
  }, [manager, swrKey])

  const staleTimeMs = options.staleTimeMs ?? DEFAULT_STALE_TIME_MS
  const refreshOnFocus = Boolean(options.refreshOn?.includes('focus'))
  const refreshOnVisible = Boolean(options.refreshOn?.includes('visible'))
  const refreshOnOnline = Boolean(options.refreshOn?.includes('online'))

  const mountFreshRef = useRef<{ key: string | null; fresh: boolean }>({ key: null, fresh: false })
  if (mountFreshRef.current.key !== swrKey) {
    const updatedAt = manager.getUpdatedAt(swrKey)
    mountFreshRef.current = {
      key: swrKey,
      fresh: updatedAt !== undefined && Date.now() - updatedAt < staleTimeMs
    }
  }

  const fetcher = useCallback(
    async (key: string): Promise<T> => {
      const startBarrier = barrierRef.current
      const flightSeq = manager.beginFlight(key)
      const force = manager.consumeForce(key)
      const controller = new AbortController()
      const untrack = manager.trackController(pluginId, key, controller)
      try {
        const result = await optionsRef.current.fetcher({ signal: controller.signal, force })
        if (!registry.isBarrierCurrent(pluginId, startBarrier) || !manager.isLatestFlight(key, flightSeq)) {
          return undefined as T
        }
        return result
      } catch (error) {
        if (!registry.isBarrierCurrent(pluginId, startBarrier) || !manager.isLatestFlight(key, flightSeq)) {
          // SWR 2.3.8 omits timestamp fencing in its catch branch; resolve cleanly into its discard path.
          return undefined as T
        }
        throw error
      } finally {
        untrack()
      }
    },
    [manager, pluginId, registry]
  )

  const resolvePollDelay = useCallback((): number | null => {
    const currentOptions = optionsRef.current
    const poll = currentOptions.poll
    if (poll === undefined || !swrKey) return null
    const consecutiveFailures = manager.getFailureCount(swrKey)
    const baseInterval =
      typeof poll === 'function'
        ? poll({
            data: latestDataRef.current,
            error: latestErrorRef.current,
            consecutiveFailures
          })
        : poll
    if (baseInterval === false || baseInterval === null || baseInterval === undefined || baseInterval <= 0) {
      return null
    }
    let delay = baseInterval
    if (consecutiveFailures > 0) {
      const maxBackoff = currentOptions.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
      delay = Math.min(baseInterval * 2 ** Math.min(consecutiveFailures, 4), maxBackoff)
    }
    const jitterRatio = currentOptions.jitterRatio ?? DEFAULT_JITTER_RATIO
    if (jitterRatio > 0) {
      const jitter = delay * jitterRatio
      delay = Math.max(1, Math.round(delay - jitter + Math.random() * jitter * 2))
    }
    return Math.max(1, delay)
  }, [manager, swrKey])

  // Keep dedupingInterval at 0 so in-flight requests still coalesce via SWR's FETCH map
  // without blocking sub-staleTimeMs polling or fresh remounts (handled via revalidateOnMount).
  const swr = useSWR<T>(swrKey, fetcher, {
    dedupingInterval: 0,
    revalidateOnMount: !mountFreshRef.current.fresh,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: !mountFreshRef.current.fresh,
    shouldRetryOnError: false,
    onSuccess: (data, key) => {
      latestDataRef.current = data
      latestErrorRef.current = undefined
      manager.recordSuccess(key)
    },
    onError: (err, key) => {
      latestErrorRef.current = err
      manager.recordError(key)
    }
  })

  latestDataRef.current = swr.data
  latestErrorRef.current = swr.error

  // Polling with visibility/online gating and error backoff (SWR's refreshInterval pauses on error).
  const hasPoll = options.poll !== undefined
  useEffect(() => {
    if (!swrKey || !hasPoll) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    const canPollNow = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
      return true
    }

    const scheduleNext = () => {
      clearTimer()
      if (cancelled || !canPollNow()) return
      const delay = resolvePollDelay()
      if (delay === null) return
      timer = setTimeout(() => {
        if (cancelled) return
        if (!canPollNow()) return
        void mutate(swrKey).finally(() => {
          if (!cancelled) scheduleNext()
        })
      }, delay)
    }

    const onActivityChange = () => {
      if (canPollNow()) {
        if (timer === undefined) scheduleNext()
      } else {
        clearTimer()
      }
    }

    scheduleNext()
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onActivityChange)
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onActivityChange)
      window.addEventListener('offline', onActivityChange)
    }

    return () => {
      cancelled = true
      clearTimer()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onActivityChange)
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onActivityChange)
        window.removeEventListener('offline', onActivityChange)
      }
    }
  }, [hasPoll, mutate, resolvePollDelay, swrKey])

  // Stale-aware focus / visible / online revalidation.
  useEffect(() => {
    if (!swrKey || (!refreshOnFocus && !refreshOnVisible && !refreshOnOnline)) return
    const triggerIfStale = () => {
      const updatedAt = manager.getUpdatedAt(swrKey)
      if (
        updatedAt !== undefined &&
        Date.now() - updatedAt < (optionsRef.current.staleTimeMs ?? DEFAULT_STALE_TIME_MS)
      ) {
        return
      }
      void mutate(swrKey)
    }
    const onFocus = () => triggerIfStale()
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') triggerIfStale()
    }
    const onOnline = () => triggerIfStale()

    if (refreshOnFocus && typeof window !== 'undefined') window.addEventListener('focus', onFocus)
    if (refreshOnVisible && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    if (refreshOnOnline && typeof window !== 'undefined') window.addEventListener('online', onOnline)

    return () => {
      if (refreshOnFocus && typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
      if (refreshOnVisible && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (refreshOnOnline && typeof window !== 'undefined') window.removeEventListener('online', onOnline)
    }
  }, [manager, mutate, refreshOnFocus, refreshOnOnline, refreshOnVisible, swrKey])

  const eventsKey = (options.events ?? []).map((token) => `${token.pluginId}:${token.event}`).join('\u0001')

  useEffect(() => {
    if (!swrKey) return
    const events = optionsRef.current.events ?? []
    if (events.length === 0) return
    const unsubscribers: Array<() => void> = []
    try {
      for (const token of events) {
        const unsub = subscribeEvent(token, () => {
          manager.scheduleEventRevalidate(swrKey, () => {
            void mutate(swrKey)
          })
        })
        unsubscribers.push(unsub)
      }
    } catch (error) {
      for (const unsub of unsubscribers) unsub()
      throw error
    }
    return () => {
      for (const unsub of unsubscribers) unsub()
    }
  }, [eventsKey, manager, mutate, subscribeEvent, swrKey])

  const refresh = useCallback(
    async (refreshOptions?: { readonly force?: boolean }): Promise<T | undefined> => {
      if (!swrKey) return undefined
      const force = refreshOptions?.force !== false
      if (force) {
        manager.bumpFlight(swrKey)
        manager.abortKey(swrKey)
        manager.markForce(swrKey)
      }
      return (await mutate(swrKey)) as T | undefined
    },
    [manager, mutate, swrKey]
  )

  return {
    data: swr.data,
    error: swr.error,
    isLoading: swr.isLoading,
    isFetching: swr.isValidating,
    updatedAt: manager.getUpdatedAt(swrKey),
    refresh
  }
}
