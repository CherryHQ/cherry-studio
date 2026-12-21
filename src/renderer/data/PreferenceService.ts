import { isEqual } from 'es-toolkit/compat'

import { loggerService } from '@logger'
import type {
  PreferenceUpdateOptions,
  UnifiedPreferenceKeyType,
  UnifiedPreferenceMultipleResultType,
  UnifiedPreferenceType
} from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

const logger = loggerService.withContext('PreferenceService')

type ReadonlyPreferenceValue<T> = T extends object ? Readonly<T> : T
export type PreferenceSetStateAction<T> = T | ((prev: ReadonlyPreferenceValue<T>) => T)

type OptimisticUpdate = {
  value: any
  originalValue: any
  timestamp: number
  requestId: string
  isFirst: boolean
}

type WriteSnapshot = { value: any; completion: PromiseWithResolvers<void> }

type OptimisticWrite = OptimisticUpdate & {
  pending?: WriteSnapshot
}

/**
 * Renderer-side PreferenceService providing cached access to preferences with real-time synchronization
 *
 * Features:
 * - Caching system for fast access to frequently used preferences
 * - Optimistic and pessimistic update strategies
 * - Real-time synchronization across windows via IPC
 * - Race condition handling for concurrent updates
 * - Batch operations for multiple preferences
 * - Integration with React's useSyncExternalStore
 */
export class PreferenceService {
  private cache: Record<string, any> = {}

  private allChangesListeners = new Set<() => void>()
  private keyChangeListeners = new Map<string, Set<() => void>>()
  private changeListenerCleanup: (() => void) | null = null

  private subscribedKeys = new Set<string>()
  private pendingSubscriptions = new Map<string, Promise<boolean>>()
  private alignedKeys = new Set<string>()
  private pendingAlignments = new Map<string, Promise<{ ok: true; value: any } | { ok: false }>>()
  private pushVersions = new Map<string, number>()

  private fullCacheLoaded = false

  private writes = new Map<UnifiedPreferenceKeyType, OptimisticWrite>()
  private batchOptimisticValues = new Map<UnifiedPreferenceKeyType, OptimisticUpdate>()

  constructor() {
    this.setupChangeListeners()
  }

  /**
   * Setup IPC change listener for preference updates from main process
   * Establishes communication channel for real-time preference synchronization
   */
  private setupChangeListeners() {
    if (!window.api?.preference?.onChanged) {
      logger.error('Preference API not available in preload context')
      return
    }

    this.changeListenerCleanup = window.api.preference.onChanged((key, value) => {
      this.pushVersions.set(key, (this.pushVersions.get(key) ?? 0) + 1)
      const batch = this.batchOptimisticValues.get(key)
      if (batch) batch.originalValue = value
      const write = this.writes.get(key)
      if (write) {
        // Both sender echoes and external pushes confirm the rollback value.
        // Keep the latest local snapshot visible until all writes for this key settle.
        write.originalValue = value
        return
      }
      this.publish(key, value)
    })
  }

  private publish(key: UnifiedPreferenceKeyType, value: any) {
    if (isEqual(this.cache[key], value)) return
    if (value === undefined) delete this.cache[key]
    else this.cache[key] = value
    this.notifyChangeListeners(key)
  }

  /**
   * Notify all relevant listeners about preference changes
   * @param key The preference key that changed
   */
  private notifyChangeListeners(key: string) {
    // Notify global listeners
    this.allChangesListeners.forEach((listener) => listener())

    // Notify specific key listeners
    const keyListeners = this.keyChangeListeners.get(key)
    if (keyListeners) {
      keyListeners.forEach((listener) => listener())
    }
  }

  /**
   * Get a single preference value with caching and auto-subscription
   * @param key The preference key to retrieve
   * @returns Promise resolving to the preference value with defaults applied
   */
  public async get<K extends UnifiedPreferenceKeyType>(key: K): Promise<UnifiedPreferenceType[K]> {
    // Check cache first
    if (key in this.cache && this.cache[key] !== undefined) {
      if (!this.subscribedKeys.has(key)) {
        // Heal cached-but-unsubscribed keys (failed subscription, set()-seeded
        // cache) — fire-and-forget like subscribeChange.
        void this.subscribeToKeyInternal([key])
      }
      return this.cache[key] as UnifiedPreferenceType[K]
    }

    logger.verbose(`get: ${key} not found in cache`)

    try {
      // Fetch from main process if not cached
      const value = await window.api.preference.get(key)
      if (this.isCached(key)) {
        if (!this.subscribedKeys.has(key)) await this.subscribeToKeyInternal([key])
        return this.cache[key]
      }
      this.cache[key] = value

      // since not cached, notify change listeners to receive the value
      this.notifyChangeListeners(key)

      // Auto-subscribe to this key for future updates
      await this.subscribeToKeyInternal([key])

      return value
    } catch (error) {
      logger.error(`Failed to get preference ${key}:`, error as Error)
      return getDefaultValue(key)
    }
  }

  /**
   * Set a single preference value with configurable update strategy
   * @param key The preference key to update
   * @param value The new value to set
   * @param options Update strategy options (optimistic by default)
   * @returns Promise that resolves when update completes
   */
  public async set<K extends UnifiedPreferenceKeyType>(
    key: K,
    value: PreferenceSetStateAction<UnifiedPreferenceType[K]>,
    options: PreferenceUpdateOptions = { optimistic: true }
  ): Promise<void> {
    const next =
      typeof value === 'function' ? value(this.isCached(key) ? this.cache[key] : getDefaultValue(key)) : value
    return options.optimistic ? this.setOptimistic(key, next) : this.setPessimistic(key, next)
  }

  private setOptimistic(key: UnifiedPreferenceKeyType, value: any): Promise<void> {
    const active = this.writes.get(key)
    if (active) {
      // Superseded callers settle together when the latest snapshot is persisted.
      const completion = active.pending?.completion ?? Promise.withResolvers<void>()
      active.pending = { value, completion }
      this.publish(key, value)
      return completion.promise
    }

    const batch = this.batchOptimisticValues.get(key)
    const write: OptimisticWrite = {
      value,
      originalValue: batch ? batch.originalValue : this.cache[key],
      timestamp: Date.now(),
      requestId: this.generateRequestId(),
      isFirst: true
    }
    this.writes.set(key, write)
    this.publish(key, value)
    const completion = Promise.withResolvers<void>()
    void this.persistOptimistic(key, write, completion)
    return completion.promise
  }

  private async persistOptimistic(
    key: UnifiedPreferenceKeyType,
    write: OptimisticWrite,
    completion: PromiseWithResolvers<void>
  ): Promise<void> {
    while (true) {
      const version = this.pushVersions.get(key)
      let failed = false
      try {
        await window.api.preference.set(key, write.value)
        // A broadcast during the IPC already supplied the latest confirmed value.
        if (this.pushVersions.get(key) === version) write.originalValue = write.value
        completion.resolve()
      } catch (error) {
        failed = true
        completion.reject(error)
        logger.error(`Optimistic update failed for ${key}:`, error as Error)
      }

      if (this.writes.get(key) !== write) return
      if (!write.pending) {
        this.writes.delete(key)
        if (failed || this.pushVersions.get(key) !== version) {
          this.publish(key, write.originalValue)
        }
        return
      }
      completion = write.pending.completion
      write.value = write.pending.value
      write.pending = undefined
      write.isFirst = false
      write.requestId = this.generateRequestId()
      write.timestamp = Date.now()
    }
  }

  /**
   * Pessimistic update: Wait for database confirmation before updating UI
   * Updates database first, then UI on success
   * @param key The preference key to update
   * @param value The new value to set
   * @returns Promise that resolves when update completes
   */
  private async setPessimistic<K extends UnifiedPreferenceKeyType>(
    key: K,
    value: UnifiedPreferenceType[K]
  ): Promise<void> {
    try {
      await window.api.preference.set(key, value)

      // Update local cache after successful database update
      this.cache[key] = value
      this.notifyChangeListeners(key)

      logger.debug(`Pessimistic update for ${key} completed`)
    } catch (error) {
      logger.error(`Pessimistic update failed for ${key}:`, error as Error)
      throw error
    }
  }

  // Read the source of truth without changing the cache or subscriptions.
  public async getAuthoritative<K extends UnifiedPreferenceKeyType>(
    key: K
  ): Promise<UnifiedPreferenceType[K] | undefined> {
    try {
      const value = await window.api.preference.get(key)
      if (value === undefined || value === null) return undefined
      return value
    } catch {
      return undefined
    }
  }

  /**
   * Get multiple preferences at once with caching and auto-subscription
   * @param keys Array of preference keys to retrieve
   * @returns Promise resolving to object with preference values for requested keys
   */
  public async getMultipleRaw<K extends UnifiedPreferenceKeyType>(
    keys: K[]
  ): Promise<UnifiedPreferenceMultipleResultType<K>> {
    // Check which keys are already cached
    const cachedResults: Partial<UnifiedPreferenceType> = {}
    const uncachedKeys: UnifiedPreferenceKeyType[] = []

    for (const key of keys) {
      if (key in this.cache && this.cache[key] !== undefined) {
        cachedResults[key] = this.cache[key]
      } else {
        logger.verbose(`getMultiple: ${key} not found in cache`)
        uncachedKeys.push(key)
      }
    }

    // Fetch uncached keys from main process
    let uncachedResults: Partial<UnifiedPreferenceType> = {}
    if (uncachedKeys.length > 0) {
      try {
        uncachedResults = await window.api.preference.getMultipleRaw(uncachedKeys)

        // Update cache with new results
        for (const [key, value] of Object.entries(uncachedResults)) {
          this.cache[key as UnifiedPreferenceKeyType] = value

          this.notifyChangeListeners(key)
        }
      } catch (error) {
        logger.error('Failed to get multiple preferences:', error as Error)

        // Fill in default values for failed keys (not cached, not subscribed —
        // the next read retries both)
        const defaultResults = Object.fromEntries(
          uncachedKeys.map((key) => [key, getDefaultValue(key)])
        ) as Partial<UnifiedPreferenceType>

        return { ...cachedResults, ...defaultResults } as UnifiedPreferenceMultipleResultType<K>
      }
    }

    // Subscribe to every requested key in one batched IPC (deduped internally).
    // Unconditional on purpose: cached-but-unsubscribed keys are healed too.
    await this.subscribeToKeyInternal(keys)

    return { ...cachedResults, ...uncachedResults } as UnifiedPreferenceMultipleResultType<K>
  }

  /**
   * Get multiple preferences at once and return them as a record of key-value pairs
   * @param keys Object mapping local names to preference keys
   * @returns Promise resolving to object with mapped preference values
   */
  public async getMultiple<T extends Record<string, UnifiedPreferenceKeyType>>(
    keys: T
  ): Promise<{ [P in keyof T]: UnifiedPreferenceType[T[P]] }> {
    const values = await this.getMultipleRaw(Object.values(keys))
    const result = {} as { [P in keyof T]: UnifiedPreferenceType[T[P]] }

    for (const key in keys) {
      result[key] = values[keys[key]]
    }

    return result
  }

  /**
   * Set multiple preferences at once with configurable update strategy
   * @param updates Object containing preference key-value pairs to update
   * @param options Update strategy options (optimistic by default)
   * @returns Promise that resolves when all updates complete
   */
  public async setMultiple(
    updates: Partial<UnifiedPreferenceType>,
    options: PreferenceUpdateOptions = { optimistic: true }
  ): Promise<void> {
    if (options.optimistic) {
      return this.setMultipleOptimistic(updates)
    } else {
      return this.setMultiplePessimistic(updates)
    }
  }

  /**
   * Optimistic batch update: Update UI immediately, then sync to database
   * @param updates Object containing preference key-value pairs to update
   * @returns Promise that resolves when batch update completes
   */
  private async setMultipleOptimistic(updates: Partial<UnifiedPreferenceType>): Promise<void> {
    const batchRequestId = this.generateRequestId()
    const keysToUpdate = Object.keys(updates) as UnifiedPreferenceKeyType[]
    const timestamp = Date.now()
    for (const key of keysToUpdate) {
      const existing = this.batchOptimisticValues.get(key) ?? this.writes.get(key)
      this.batchOptimisticValues.set(key, {
        value: updates[key],
        originalValue: existing ? existing.originalValue : this.cache[key],
        timestamp,
        requestId: `${batchRequestId}_${key}`,
        isFirst: !existing
      })
      this.publish(key, updates[key])
    }

    logger.debug(`Optimistic batch update for ${keysToUpdate.length} preferences (${batchRequestId})`)

    // Attempt to persist to main process
    try {
      await window.api.preference.setMultiple(updates)
      // Success: confirm all optimistic updates
      keysToUpdate.forEach((key) => this.finishBatch(key, `${batchRequestId}_${key}`, true))
      logger.debug(`Optimistic batch update confirmed for ${keysToUpdate.length} preferences (${batchRequestId})`)
    } catch (error) {
      // Failure: rollback all optimistic updates
      keysToUpdate.forEach((key) => this.finishBatch(key, `${batchRequestId}_${key}`, false))
      logger.error(
        `Optimistic batch update failed, rolling back ${keysToUpdate.length} preferences (${batchRequestId}):`,
        error as Error
      )
      throw error
    }
  }

  /**
   * Pessimistic batch update: Wait for database confirmation before updating UI
   * @param updates Object containing preference key-value pairs to update
   * @returns Promise that resolves when batch update completes
   */
  private async setMultiplePessimistic(updates: Partial<UnifiedPreferenceType>): Promise<void> {
    try {
      await window.api.preference.setMultiple(updates)

      // Update local cache for all updated values after successful database update
      for (const [key, value] of Object.entries(updates)) {
        this.cache[key as UnifiedPreferenceKeyType] = value
        this.notifyChangeListeners(key)
      }

      logger.debug(`Pessimistic batch update completed for ${Object.keys(updates).length} preferences`)
    } catch (error) {
      logger.error(`Pessimistic batch update failed:`, error as Error)
      throw error
    }
  }

  /**
   * Subscribe to specific keys for change notifications from main process
   * @param keys Array of preference keys to subscribe to
   * @returns Promise that resolves when subscription is established
   */
  private async subscribeToKeyInternal(keys: UnifiedPreferenceKeyType[], align = true): Promise<boolean> {
    if (!this.changeListenerCleanup) return false
    const keysToSubscribe = [...new Set(keys)].filter(
      (key) => !this.subscribedKeys.has(key) && !this.pendingSubscriptions.has(key)
    )
    if (keysToSubscribe.length > 0) {
      const task = (async () => {
        try {
          await window.api.preference.subscribe(keysToSubscribe)
          keysToSubscribe.forEach((key) => this.subscribedKeys.add(key))
          logger.verbose(`Subscribed to preference keys: ${keysToSubscribe.join(', ')}`)
          return true
        } catch (error) {
          logger.error(`Failed to subscribe to preference keys ${keysToSubscribe.join(', ')}:`, error as Error)
          return false
        }
      })().finally(() => {
        keysToSubscribe.forEach((key) => this.pendingSubscriptions.delete(key))
      })
      keysToSubscribe.forEach((key) => this.pendingSubscriptions.set(key, task))
    }
    const results = await Promise.all(
      keys.map(async (key) => this.pendingSubscriptions.get(key) ?? this.subscribedKeys.has(key))
    )
    if (!results.every(Boolean)) return false
    if (align) {
      await Promise.all(keys.filter((key) => !this.alignedKeys.has(key)).map((key) => this.alignSubscription(key)))
    }
    return true
  }

  private alignSubscription<K extends UnifiedPreferenceKeyType>(
    key: K
  ): Promise<{ ok: true; value: UnifiedPreferenceType[K] } | { ok: false }> {
    const pending = this.pendingAlignments.get(key)
    if (pending) return pending
    const task = (async () => {
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const version = this.pushVersions.get(key)
          const value = await window.api.preference.get(key)
          if (value === undefined || value === null) {
            this.alignedKeys.delete(key)
            logger.verbose(`Failed to align subscribed preference: ${key}`)
            return { ok: false } as const
          }
          // Reread on races; never return cache values that may have been rolled back.
          if (this.pushVersions.get(key) !== version) continue
          if (this.writes.has(key)) return { ok: false } as const
          this.alignedKeys.add(key)
          const changed = !isEqual(this.cache[key], value)
          this.cache[key] = value
          if (changed) this.notifyChangeListeners(key)
          return { ok: true, value } as const
        }
        this.alignedKeys.delete(key)
        return { ok: false } as const
      } catch {
        this.alignedKeys.delete(key)
        logger.verbose(`Failed to align subscribed preference: ${key}`)
        return { ok: false } as const
      }
    })().finally(() => this.pendingAlignments.delete(key))
    this.pendingAlignments.set(key, task)
    return task
  }

  public async ensureFreshSubscription<K extends UnifiedPreferenceKeyType>(
    key: K
  ): Promise<{ ok: true; value: UnifiedPreferenceType[K] } | { ok: false }> {
    // Subscribe before reading so every change after the snapshot will arrive through pushes.
    try {
      if (!(await this.subscribeToKeyInternal([key], false))) return { ok: false }
      return await this.alignSubscription(key)
    } catch {
      return { ok: false }
    }
  }

  public ensureSubscription(key: UnifiedPreferenceKeyType): Promise<boolean> {
    return this.subscribeToKeyInternal([key])
  }

  /**
   * Subscribe to global preference changes (for useSyncExternalStore)
   * @param callback Function to call when any preference changes
   * @returns Unsubscribe function
   */
  public subscribeAllChanges = (callback: () => void): (() => void) => {
    this.allChangesListeners.add(callback)
    return () => {
      this.allChangesListeners.delete(callback)
    }
  }

  /**
   * Subscribe to specific key changes (for useSyncExternalStore)
   * @param key The preference key to watch for changes
   * @returns Function that takes a callback and returns an unsubscribe function
   */
  public subscribeChange =
    (key: UnifiedPreferenceKeyType) =>
    (callback: () => void): (() => void) => {
      if (!this.keyChangeListeners.has(key)) {
        this.keyChangeListeners.set(key, new Set())
      }

      const keyListeners = this.keyChangeListeners.get(key)!
      keyListeners.add(callback)

      // Auto-subscribe to this key for updates
      void this.subscribeToKeyInternal([key])

      return () => {
        keyListeners.delete(callback)
        if (keyListeners.size === 0) {
          this.keyChangeListeners.delete(key)
        }
      }
    }

  /**
   * Get cached value without async fetch
   * @param key The preference key to retrieve from cache
   * @returns The cached value or undefined if not cached
   */
  public getCachedValue<K extends UnifiedPreferenceKeyType>(key: K): UnifiedPreferenceType[K] | undefined {
    return this.cache[key]
  }

  /**
   * Check if a preference is cached
   * @param key The preference key to check
   * @returns True if the key is cached, false otherwise
   */
  public isCached(key: UnifiedPreferenceKeyType): boolean {
    return key in this.cache && this.cache[key] !== undefined
  }

  /**
   * Load all preferences from main process at once for optimal performance
   *
   * Fire-and-forget warm-up: failures are swallowed after logging — the cache
   * degrades to defaults plus lazy per-key self-heal in get().
   * @returns Promise that resolves when preloading completes
   */
  public async preloadAll(): Promise<void> {
    try {
      const allPreferences = await window.api.preference.getAll()

      // Update local cache with all preferences
      for (const [key, value] of Object.entries(allPreferences)) {
        this.cache[key as UnifiedPreferenceKeyType] = value

        // Notify change listeners for the loaded value
        this.notifyChangeListeners(key)
      }

      await this.subscribeToKeyInternal(Object.keys(allPreferences) as UnifiedPreferenceKeyType[])

      this.fullCacheLoaded = true
      logger.info(`Loaded all ${Object.keys(allPreferences).length} preferences into cache`)
    } catch (error) {
      logger.error('Failed to load all preferences:', error as Error)
    }
  }

  /**
   * Check if all preferences are loaded in cache
   * @returns True if full cache has been loaded, false otherwise
   */
  public isFullyCached(): boolean {
    return this.fullCacheLoaded
  }

  /**
   * Preload specific preferences into cache
   * @param keys Array of preference keys to preload
   * @returns Promise that resolves when preloading completes
   */
  public async preload(keys: UnifiedPreferenceKeyType[]): Promise<void> {
    if (keys.length === 0) return

    // No cached-key pre-filter: getMultipleRaw only fetches uncached keys and
    // its batched subscription must still run for cached-but-unsubscribed ones.
    try {
      const values = await this.getMultipleRaw(keys)
      logger.debug(`Preloaded ${Object.keys(values).length} preferences`)
    } catch (error) {
      logger.error('Failed to preload preferences:', error as Error)
    }
  }

  private finishBatch(key: UnifiedPreferenceKeyType, requestId: string, success: boolean) {
    const batch = this.batchOptimisticValues.get(key)
    if (batch?.requestId !== requestId) return
    this.batchOptimisticValues.delete(key)
    if (!success && !this.writes.has(key)) this.publish(key, batch.originalValue)
  }

  public getPendingOptimisticUpdates(): Array<OptimisticUpdate & { key: string }> {
    return [
      ...Array.from(this.batchOptimisticValues, ([key, update]) => ({ key, ...update })),
      ...Array.from(this.writes, ([key, { value, originalValue, timestamp, requestId, isFirst }]) => ({
        key,
        value,
        originalValue,
        timestamp,
        requestId,
        isFirst
      }))
    ]
  }

  private generateRequestId(): string {
    return `req_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`
  }

  /**
   * Clear all cached preferences for testing/debugging
   */
  public clearCache(): void {
    this.cache = {}
    this.fullCacheLoaded = false
    this.alignedKeys.clear()
    logger.debug('Preference cache cleared')
  }

  /**
   * Cleanup service resources - call when shutting down
   */
  public cleanup(): void {
    if (this.changeListenerCleanup) {
      this.changeListenerCleanup()
      this.changeListenerCleanup = null
    }

    // Clear all optimistic states and request queues
    for (const write of this.writes.values()) {
      write.pending?.completion.reject(new Error('Preference service shut down'))
    }
    this.writes.clear()
    this.batchOptimisticValues.clear()

    this.clearCache()
    this.allChangesListeners.clear()
    this.keyChangeListeners.clear()
    this.subscribedKeys.clear()
    this.pendingAlignments.clear()
  }
}

// Export singleton instance
export const preferenceService = new PreferenceService()
export default preferenceService
