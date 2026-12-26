import { LRUCache } from 'lru-cache'
import type { Cache, State } from 'swr'

import type { PluginBarrierSnapshot, UiPluginRegistry } from './uiPluginRegistry'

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

  constructor(
    private readonly maxInactivePerPlugin = PLUGIN_QUERY_MAX_INACTIVE_ENTRIES,
    private readonly onEvict?: (swrKey: string) => void
  ) {}

  private ensurePartition(pluginId: string): PluginCachePartition {
    let partition = this.partitions.get(pluginId)
    if (!partition) {
      partition = {
        activeCounts: new Map(),
        active: new Map(),
        inactive: new LRUCache<string, State<any, any>>({
          max: this.maxInactivePerPlugin,
          dispose: (_value, key, reason) => {
            if (reason === 'evict') {
              this.onEvict?.(key)
            }
          }
        })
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

export interface QueryEventDependency {
  readonly eventKey: string
  readonly match?: (payload: unknown) => boolean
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
  private readonly scheduledEventMutates = new Map<string, { trigger: (force: boolean) => void; force: boolean }>()
  private readonly failureCounts = new Map<string, number>()
  private readonly updatedAtMap = new Map<string, number>()
  private readonly flightSeqs = new Map<string, number>()
  private readonly staleInFlightKeys = new Set<string>()
  private readonly observerEventSets = new Map<string, Set<readonly QueryEventDependency[]>>()
  private readonly eventKeyToSwrKeys = new Map<string, Set<string>>()
  private readonly swrKeyToEventMatchers = new Map<string, Map<string, Set<((payload: unknown) => boolean) | null>>>()
  private readonly barrierUnsubs = new Map<string, () => void>()
  private readonly lastBarriers = new Map<string, PluginBarrierSnapshot>()

  constructor(
    private readonly registry: UiPluginRegistry,
    maxInactivePerPlugin = PLUGIN_QUERY_MAX_INACTIVE_ENTRIES
  ) {
    this.cache = new PartitionedPluginSwrCache(maxInactivePerPlugin, (evictedKey) => {
      this.evictInactiveKey(evictedKey)
    })
  }

  private setIndexedEventsForKey(
    swrKey: string,
    nextMatchers: Map<string, Set<((payload: unknown) => boolean) | null>>
  ): void {
    const prevMatchers = this.swrKeyToEventMatchers.get(swrKey)
    if (prevMatchers) {
      for (const eventKey of prevMatchers.keys()) {
        if (nextMatchers.has(eventKey)) continue
        const keys = this.eventKeyToSwrKeys.get(eventKey)
        if (!keys) continue
        keys.delete(swrKey)
        if (keys.size === 0) this.eventKeyToSwrKeys.delete(eventKey)
      }
    }
    if (nextMatchers.size === 0) {
      this.swrKeyToEventMatchers.delete(swrKey)
      return
    }
    this.swrKeyToEventMatchers.set(swrKey, nextMatchers)
    for (const eventKey of nextMatchers.keys()) {
      let keys = this.eventKeyToSwrKeys.get(eventKey)
      if (!keys) {
        keys = new Set()
        this.eventKeyToSwrKeys.set(eventKey, keys)
      }
      keys.add(swrKey)
    }
  }

  private evictInactiveKey(swrKey: string): void {
    this.updatedAtMap.delete(swrKey)
    this.failureCounts.delete(swrKey)
    if (this.hasInFlight(swrKey)) {
      this.abortKey(swrKey)
      this.bumpFlight(swrKey)
      this.staleInFlightKeys.add(swrKey)
    } else {
      this.flightSeqs.delete(swrKey)
    }
    this.observerEventSets.delete(swrKey)
    this.setIndexedEventsForKey(swrKey, new Map())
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
    for (const key of [...this.scheduledEventMutates.keys()]) {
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
    for (const key of [...this.staleInFlightKeys]) {
      if (key.startsWith(prefix)) this.staleInFlightKeys.delete(key)
    }
    for (const key of [...this.observerEventSets.keys()]) {
      if (key.startsWith(prefix)) this.observerEventSets.delete(key)
    }
    for (const key of [...this.swrKeyToEventMatchers.keys()]) {
      if (key.startsWith(prefix)) this.setIndexedEventsForKey(key, new Map())
    }
    this.cache.clearPlugin(pluginId)
  }

  private reconcileActiveEventDeps(swrKey: string): void {
    const sets = this.observerEventSets.get(swrKey)
    if (!sets || sets.size === 0) return
    const nextMatchers = new Map<string, Set<((payload: unknown) => boolean) | null>>()
    for (const deps of sets) {
      for (const dep of deps) {
        let matchers = nextMatchers.get(dep.eventKey)
        if (!matchers) {
          matchers = new Set()
          nextMatchers.set(dep.eventKey, matchers)
        }
        matchers.add(dep.match ?? null)
      }
    }
    this.setIndexedEventsForKey(swrKey, nextMatchers)
  }

  /** Tracks active observer event dependencies and preserves the final dependency set while cached inactive. */
  registerQueryEvents(swrKey: string, deps: readonly QueryEventDependency[]): () => void {
    const snapshot = [...deps]
    let sets = this.observerEventSets.get(swrKey)
    if (!sets) {
      sets = new Set()
      this.observerEventSets.set(swrKey, sets)
    }
    sets.add(snapshot)
    this.reconcileActiveEventDeps(swrKey)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.observerEventSets.get(swrKey)
      if (!current) return
      current.delete(snapshot)
      if (current.size > 0) {
        this.reconcileActiveEventDeps(swrKey)
        return
      }
      this.observerEventSets.delete(swrKey)
      // Preserve only this last active dependency set while the key stays retained inactive or in-flight.
      if (!this.hasCachedData(swrKey) && !this.hasInFlight(swrKey)) {
        this.setIndexedEventsForKey(swrKey, new Map())
      }
    }
  }

  private matchesInactiveEvent(swrKey: string, eventKey: string, payload: unknown): boolean {
    const matchers = this.swrKeyToEventMatchers.get(swrKey)?.get(eventKey)
    if (!matchers || matchers.size === 0) return true
    for (const match of matchers) {
      if (match === null) return true
      try {
        if (match(payload)) return true
      } catch {
        return true
      }
    }
    return false
  }

  /** Evicts inactive cached queries and fences lingering in-flight requests so remounts always fetch fresh data. */
  handleEvent(pluginId: string, event: string, visibility?: 'private' | 'public', payload?: unknown): void {
    const eventKey = `${pluginId}:${event}`
    const swrKeys = this.eventKeyToSwrKeys.get(eventKey)
    if (!swrKeys) return
    for (const swrKey of [...swrKeys]) {
      const ownerPluginId = extractPluginId(swrKey)
      if (ownerPluginId !== pluginId && visibility !== 'public') continue
      if (this.cache.isKeyActive(swrKey)) continue
      if (!this.matchesInactiveEvent(swrKey, eventKey, payload)) continue
      this.cache.delete(swrKey)
      this.evictInactiveKey(swrKey)
    }
  }

  hasInFlight(swrKey: string): boolean {
    return (this.keyControllers.get(swrKey)?.size ?? 0) > 0
  }

  consumeStaleInFlight(swrKey: string): boolean {
    return this.staleInFlightKeys.delete(swrKey)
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
      if (keySet && keySet.size === 0 && this.keyControllers.get(swrKey) === keySet) {
        this.keyControllers.delete(swrKey)
      }
      pluginSet?.delete(controller)
      if (pluginSet && pluginSet.size === 0 && this.pluginControllers.get(pluginId) === pluginSet) {
        this.pluginControllers.delete(pluginId)
      }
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
    // Clearing staleInFlight on the next flight start ensures SWR's macrotask FETCH[key] cleanup
    // can never outlive the recovery marker while avoiding duplicate fetches on normal remounts.
    this.staleInFlightKeys.delete(swrKey)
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

  /** Coalesces synchronous multi-observer event triggers for the same key into one revalidation (upgrading force). */
  scheduleEventRevalidate(
    swrKey: string,
    trigger: (force: boolean) => void,
    options?: { readonly force?: boolean }
  ): void {
    const force = Boolean(options?.force)
    const existing = this.scheduledEventMutates.get(swrKey)
    if (existing) {
      existing.force = existing.force || force
      existing.trigger = trigger
      return
    }
    this.scheduledEventMutates.set(swrKey, { trigger, force })
    queueMicrotask(() => {
      const pending = this.scheduledEventMutates.get(swrKey)
      if (!pending) return
      this.scheduledEventMutates.delete(swrKey)
      if (!this.cache.isKeyActive(swrKey)) return
      pending.trigger(pending.force)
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

  hasCachedData(swrKey: string | null): boolean {
    if (!swrKey) return false
    const entry = this.cache.get(swrKey)
    return entry !== undefined && Object.prototype.hasOwnProperty.call(entry, 'data') && entry.data !== undefined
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
    this.staleInFlightKeys.clear()
    this.observerEventSets.clear()
    this.eventKeyToSwrKeys.clear()
    this.swrKeyToEventMatchers.clear()
    this.cache.clearAll()
  }
}
