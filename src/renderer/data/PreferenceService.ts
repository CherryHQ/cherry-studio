import { isEqual } from 'es-toolkit/compat'

import { loggerService } from '@logger'
import type {
  PreferenceUpdateOptions,
  UnifiedPreferenceKeyType,
  UnifiedPreferenceMultipleResultType,
  UnifiedPreferenceType
} from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import { isSensitivePreference } from '@shared/data/preference/vaultPreferences'

const logger = loggerService.withContext('PreferenceService')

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

  // Optimistic update tracking
  private optimisticValues = new Map<
    UnifiedPreferenceKeyType,
    {
      value: any
      originalValue: any
      timestamp: number
      requestId: string
      isFirst: boolean
    }
  >()

  // Request queues for managing concurrent updates to the same key
  private requestQueues = new Map<
    UnifiedPreferenceKeyType,
    Array<{
      requestId: string
      value: any
      resolve: (value: void | PromiseLike<void>) => void
      reject: (reason?: any) => void
    }>
  >()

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
      const oldValue = this.cache[key]

      // Deep equality filters self-induced IPC echoes: the main-process broadcast
      // intentionally does NOT exclude the sender (it relies on this gate to drop
      // own-echoes), so for object/array preferences the payload is a fresh JS
      // reference even when the value is unchanged.
      if (!isEqual(oldValue, value)) {
        this.cache[key] = value
        this.notifyChangeListeners(key)
        logger.debug(`Preference ${key} updated`)
      }
    })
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
    value: UnifiedPreferenceType[K],
    options: PreferenceUpdateOptions = { optimistic: true }
  ): Promise<void> {
    if (options.optimistic) {
      return this.setOptimistic(key, value)
    } else {
      return this.setPessimistic(key, value)
    }
  }

  /**
   * Optimistic update: Queue request to prevent race conditions
   * Updates UI immediately, then syncs to database with rollback on failure
   * @param key The preference key to update
   * @param value The new value to set
   * @returns Promise that resolves when update completes
   */
  private async setOptimistic<K extends UnifiedPreferenceKeyType>(
    key: K,
    value: UnifiedPreferenceType[K]
  ): Promise<void> {
    const requestId = this.generateRequestId()
    return this.enqueueRequest(key, requestId, value)
  }

  /**
   * Execute optimistic update with proper race condition handling
   * @param key The preference key to update
   * @param value The new value to set
   * @param requestId Unique identifier for this update request
   * @returns Promise that resolves when update completes
   */
  private async executeOptimisticUpdate(key: UnifiedPreferenceKeyType, value: any, requestId: string): Promise<void> {
    const existingState = this.optimisticValues.get(key)
    const isFirst = !existingState
    const originalValue = isFirst ? this.cache[key] : existingState.originalValue

    // Update cache immediately for responsive UI
    if (!isSensitivePreference(key)) this.applyStoredValue(key, value)
    const version = this.pushVersions.get(key)

    // Track optimistic state with proper original value protection
    this.optimisticValues.set(key, {
      value: isSensitivePreference(key) ? undefined : value,
      originalValue, // Use real original value (from first request) or current if first
      timestamp: Date.now(),
      requestId,
      isFirst
    })

    logger.debug(`Optimistic update for ${key} (${requestId})${isFirst ? ' [FIRST]' : ''}`)

    // Attempt to persist to main process
    try {
      const stored = await window.api.preference.set(key, value)
      if (this.optimisticValues.get(key)?.requestId === requestId && this.pushVersions.get(key) === version) {
        this.applyStoredValue(key, stored)
      }
      // Success: confirm optimistic update
      this.confirmOptimistic(key, requestId)
      logger.debug(`Optimistic update for ${key} (${requestId}) confirmed`)
    } catch (error) {
      // Failure: rollback optimistic update
      this.rollbackOptimistic(key, requestId)
      logger.error(`Optimistic update failed for ${key} (${requestId}), rolling back`)
      throw error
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
      const version = this.pushVersions.get(key)
      const stored = await window.api.preference.set(key, value)
      if (this.pushVersions.get(key) === version)
        this.applyStoredValue(key, stored === undefined && !isSensitivePreference(key) ? value : stored)

      logger.debug(`Pessimistic update for ${key} completed`)
    } catch (error) {
      logger.error(`Pessimistic update failed for ${key}`)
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

  private applyStoredValue(key: string, value: unknown): void {
    if (value !== undefined && !isEqual(this.cache[key], value)) {
      this.cache[key] = value
      this.notifyChangeListeners(key)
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
    const originalValues: Record<string, any> = {}
    const keysToUpdate = Object.keys(updates) as UnifiedPreferenceKeyType[]

    // For batch updates, we need to check for existing optimistic states
    // and preserve the original values from first requests
    for (const key of keysToUpdate) {
      const existingState = this.optimisticValues.get(key)
      originalValues[key] = existingState ? existingState.originalValue : this.cache[key]
    }

    // Update cache immediately and track original values
    for (const [key, value] of Object.entries(updates)) {
      if (!isSensitivePreference(key)) this.applyStoredValue(key, value)
    }
    const versions = new Map(keysToUpdate.map((key) => [key, this.pushVersions.get(key)]))

    // Track optimistic states for all keys with proper original value protection
    const timestamp = Date.now()
    keysToUpdate.forEach((key) => {
      const existingState = this.optimisticValues.get(key)
      const isFirst = !existingState

      this.optimisticValues.set(key, {
        value: isSensitivePreference(key) ? undefined : updates[key],
        originalValue: originalValues[key], // Use protected original value
        timestamp,
        requestId: `${batchRequestId}_${key}`, // Unique ID per key in batch
        isFirst
      })
    })

    logger.debug(`Optimistic batch update for ${keysToUpdate.length} preferences (${batchRequestId})`)

    // Attempt to persist to main process
    try {
      const stored = await window.api.preference.setMultiple(updates)
      for (const key of keysToUpdate) {
        const requestId = `${batchRequestId}_${key}`
        if (
          this.optimisticValues.get(key)?.requestId === requestId &&
          this.pushVersions.get(key) === versions.get(key)
        ) {
          this.applyStoredValue(key, stored?.[key])
        }
        this.confirmOptimistic(key, requestId)
      }
      logger.debug(`Optimistic batch update confirmed for ${keysToUpdate.length} preferences (${batchRequestId})`)
    } catch (error) {
      // Failure: rollback all optimistic updates
      keysToUpdate.forEach((key) => this.rollbackOptimistic(key, `${batchRequestId}_${key}`))
      logger.error(
        `Optimistic batch update failed, rolling back ${keysToUpdate.length} preferences (${batchRequestId})`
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
      const keys = Object.keys(updates) as UnifiedPreferenceKeyType[]
      const versions = new Map(keys.map((key) => [key, this.pushVersions.get(key)]))
      const stored = await window.api.preference.setMultiple(updates)
      for (const key of keys) {
        if (this.pushVersions.get(key) !== versions.get(key)) continue
        this.applyStoredValue(
          key,
          stored?.[key] === undefined && !isSensitivePreference(key) ? updates[key] : stored?.[key]
        )
      }

      logger.debug(`Pessimistic batch update completed for ${Object.keys(updates).length} preferences`)
    } catch (error) {
      logger.error(`Pessimistic batch update failed`)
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
   * Version of pushed change events seen for a key. Bumps on every main-process
   * broadcast, so a caller can detect a cross-window update landing mid-command.
   */
  public getPushVersion(key: UnifiedPreferenceKeyType): number {
    return this.pushVersions.get(key) ?? 0
  }

  /**
   * Reconcile the local cache with a value returned by a main-process command.
   * Commands like `assistant.toggle_default_mcp` return the saved value; when the
   * change subscription is unavailable no push arrives, so adopt the returned value
   * here. Skipped when a pushed update landed since `knownPushVersion`, because that
   * push is newer than the command result.
   */
  public reconcileFromMain<K extends UnifiedPreferenceKeyType>(
    key: K,
    value: UnifiedPreferenceType[K],
    knownPushVersion?: number
  ): void {
    if (knownPushVersion !== undefined && (this.pushVersions.get(key) ?? 0) !== knownPushVersion) {
      return
    }
    if (!isEqual(this.cache[key], value)) {
      this.cache[key] = value
      this.notifyChangeListeners(key)
    }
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

  /**
   * Confirm an optimistic update when main process confirms the update
   * @param key The preference key that was updated
   * @param requestId The unique identifier for the update request
   */
  private confirmOptimistic(key: UnifiedPreferenceKeyType, requestId: string): void {
    const optimisticState = this.optimisticValues.get(key)
    if (optimisticState && optimisticState.requestId === requestId) {
      this.optimisticValues.delete(key)
      logger.debug(`Optimistic update confirmed for ${key} (${requestId})`)

      // Process next queued request
      this.completeQueuedRequest(key)
    } else {
      logger.warn(
        `Attempted to confirm mismatched request for ${key}: expected ${optimisticState?.requestId}, got ${requestId}`
      )
    }
  }

  /**
   * Rollback an optimistic update when main process update fails
   * @param key The preference key to rollback
   * @param requestId The unique identifier for the failed update request
   */
  private rollbackOptimistic(key: UnifiedPreferenceKeyType, requestId: string): void {
    const optimisticState = this.optimisticValues.get(key)
    if (optimisticState && optimisticState.requestId === requestId) {
      if (!isSensitivePreference(key)) {
        this.cache[key] = optimisticState.originalValue
        this.notifyChangeListeners(key)
      }

      // Clear optimistic state
      this.optimisticValues.delete(key)

      const duration = Date.now() - optimisticState.timestamp
      logger.warn(`Optimistic update rolled back for ${key} (${requestId}) after ${duration}ms to original value`)

      // Process next queued request
      this.completeQueuedRequest(key)
    } else {
      logger.warn(
        `Attempted to rollback mismatched request for ${key}: expected ${optimisticState?.requestId}, got ${requestId}`
      )
    }
  }

  /**
   * Get all pending optimistic updates for debugging purposes
   * @returns Array of pending optimistic update information
   */
  public getPendingOptimisticUpdates(): Array<{
    key: string
    value: any
    originalValue: any
    timestamp: number
    requestId: string
    isFirst: boolean
  }> {
    return Array.from(this.optimisticValues.entries()).map(([key, state]) => ({
      key,
      value: state.value,
      originalValue: state.originalValue,
      timestamp: state.timestamp,
      requestId: state.requestId,
      isFirst: state.isFirst
    }))
  }

  /**
   * Generate unique request ID for tracking concurrent requests
   * @returns Unique request identifier string
   */
  private generateRequestId(): string {
    return `req_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`
  }

  /**
   * Add request to queue for a specific key to prevent race conditions
   * @param key The preference key to update
   * @param requestId Unique identifier for this request
   * @param value The value to set
   * @returns Promise that resolves when the request is processed
   */
  private enqueueRequest(key: UnifiedPreferenceKeyType, requestId: string, value: any): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this.requestQueues.has(key)) {
        this.requestQueues.set(key, [])
      }

      const queue = this.requestQueues.get(key)!
      queue.push({ requestId, value, resolve, reject })

      // If this is the first request in queue, process it immediately
      if (queue.length === 1) {
        void this.processNextQueuedRequest(key)
      }
    })
  }

  /**
   * Process the next queued request for a key
   * @param key The preference key to process requests for
   * @returns Promise that resolves when processing completes
   */
  private async processNextQueuedRequest(key: UnifiedPreferenceKeyType): Promise<void> {
    const queue = this.requestQueues.get(key)
    if (!queue || queue.length === 0) {
      return
    }

    const currentRequest = queue[0]
    try {
      await this.executeOptimisticUpdate(key, currentRequest.value, currentRequest.requestId)
      currentRequest.resolve()
    } catch (error) {
      currentRequest.reject(error)
    }
  }

  /**
   * Complete current request and process next in queue
   * @param key The preference key to complete processing for
   */
  private completeQueuedRequest(key: UnifiedPreferenceKeyType): void {
    const queue = this.requestQueues.get(key)
    if (queue && queue.length > 0) {
      queue.shift() // Remove completed request

      // Process next request if any
      if (queue.length > 0) {
        void this.processNextQueuedRequest(key)
      } else {
        // Clean up empty queue
        this.requestQueues.delete(key)
      }
    }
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
    this.optimisticValues.clear()
    this.requestQueues.clear()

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
