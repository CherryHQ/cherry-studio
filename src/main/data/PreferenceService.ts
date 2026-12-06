import { and, eq } from 'drizzle-orm'
import { BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, ServicePhase } from '@main/core/lifecycle'
import { Phase } from '@main/core/lifecycle'
import { isDev } from '@main/core/platform'
import { validateSender } from '@main/core/security/validateSender'
import { bootConfigService } from '@main/data/bootConfig'
import type { BootConfigSchema } from '@shared/data/bootConfig/bootConfigSchemas'
import type { BootConfigKey } from '@shared/data/bootConfig/bootConfigTypes'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type {
  PreferenceDefaultScopeType,
  PreferenceKeyType,
  UnifiedPreferenceKeyType,
  UnifiedPreferenceMultipleResultType,
  UnifiedPreferenceType
} from '@shared/data/preference/preferenceTypes'
import {
  BOOT_CONFIG_PREFIX,
  isBootConfigKey,
  isPublicBootConfigKey,
  toBootConfigKey
} from '@shared/data/preference/preferenceUtils'
import { IpcChannel } from '@shared/IpcChannel'

import { preferenceTable } from './db/schemas/preference'
import { translateLanguageTable } from './db/schemas/translateLanguage'
import { getTranslateLanguagePreferenceRepairs } from './translateLanguagePreferences'

const logger = loggerService.withContext('PreferenceService')

/**
 * Preference statistics summary
 */
interface PreferenceStatsSummary {
  /** Timestamp when statistics were collected */
  collectedAt: number
  /** Total number of preference keys */
  totalKeys: number
  /** Number of keys with main process subscriptions */
  mainProcessSubscribedKeys: number
  /** Total main process subscription count */
  mainProcessTotalSubscriptions: number
  /** Number of keys with window subscriptions */
  windowSubscribedKeys: number
  /** Total window subscription count (one window subscribing to one key counts as one) */
  windowTotalSubscriptions: number
  /** Number of active windows with subscriptions */
  activeWindowCount: number
}

/**
 * Statistics for a single preference key
 */
interface PreferenceKeyStats {
  /** Preference key */
  key: string
  /** Main process subscription count */
  mainProcessSubscriptions: number
  /** Window subscription count */
  windowSubscriptions: number
  /** List of window IDs subscribed to this key */
  subscribedWindowIds: number[]
}

/**
 * Complete statistics result
 */
interface PreferenceStats {
  /** Summary statistics */
  summary: PreferenceStatsSummary
  /** Detailed per-key statistics (only when details=true) */
  details?: PreferenceKeyStats[]
}

/**
 * Custom observer pattern implementation for preference change notifications
 * Replaces EventEmitter to avoid listener limits and improve performance
 * Optimized for memory efficiency and this binding safety
 */
class PreferenceNotifier {
  private subscriptions = new Map<string, Set<(key: string, newValue: any, oldValue?: any) => void>>()

  /**
   * Subscribe to preference changes for a specific key
   * @param key - The preference key to watch
   * @param callback - Function to call when the preference changes
   * @returns Unsubscribe function
   */
  subscribe = (key: string, callback: (key: string, newValue: any, oldValue?: any) => void): (() => void) => {
    if (!this.subscriptions.has(key)) {
      this.subscriptions.set(key, new Set())
    }

    const keySubscriptions = this.subscriptions.get(key)!
    keySubscriptions.add(callback)

    return () => {
      const currentKeySubscriptions = this.subscriptions.get(key)
      if (currentKeySubscriptions) {
        currentKeySubscriptions.delete(callback)
        if (currentKeySubscriptions.size === 0) {
          this.subscriptions.delete(key)
        }
      }
    }
  }

  /**
   * Notify all subscribers of a preference change
   * Uses arrow function to ensure proper this binding
   * @param key - The preference key that changed
   * @param newValue - The new value
   * @param oldValue - The previous value
   */
  notify = (key: string, newValue: any, oldValue?: any): void => {
    const keySubscriptions = this.subscriptions.get(key)
    if (keySubscriptions && keySubscriptions.size > 0) {
      keySubscriptions.forEach((callback) => {
        try {
          callback(key, newValue, oldValue)
        } catch (error) {
          logger.error(`Error in preference subscription callback for ${key}:`, error as Error)
        }
      })
    }
  }

  /**
   * Get the total number of subscriptions across all keys
   */
  getTotalSubscriptionCount = (): number => {
    let total = 0
    for (const keySubscriptions of this.subscriptions.values()) {
      total += keySubscriptions.size
    }
    return total
  }

  /**
   * Get the number of subscriptions for a specific key
   */
  getKeySubscriptionCount = (key: string): number => {
    return this.subscriptions.get(key)?.size || 0
  }

  /**
   * Get all subscribed keys
   */
  getSubscribedKeys = (): string[] => {
    return Array.from(this.subscriptions.keys())
  }

  /**
   * Remove all subscriptions for cleanup
   */
  removeAllSubscriptions = (): void => {
    const totalCount = this.getTotalSubscriptionCount()
    this.subscriptions.clear()
    logger.debug(`Removed all ${totalCount} preference subscriptions`)
  }

  /**
   * Get subscription statistics for debugging
   */
  getSubscriptionStats = (): Record<string, number> => {
    const stats: Record<string, number> = {}
    for (const [key, keySubscriptions] of this.subscriptions.entries()) {
      stats[key] = keySubscriptions.size
    }
    return stats
  }
}

const DefaultScope = 'default'

/**
 * A unified preference key classified to its backing store, with the
 * 'BootConfig.' prefix already stripped for boot config keys. Produced by
 * {@link PreferenceService.resolveKey}, which also rejects inaccessible keys.
 */
type ResolvedPreferenceKey =
  | { readonly store: 'preference'; readonly key: PreferenceKeyType }
  | { readonly store: 'bootConfig'; readonly key: BootConfigKey }
/**
 * PreferenceService manages preference data storage and synchronization across multiple windows
 *
 * Features:
 * - Memory-cached preferences for high performance
 * - SQLite database persistence using Drizzle ORM
 * - Multi-window subscription and synchronization
 * - Main process change notification support
 * - Type-safe preference operations
 * - Batch operations support
 * - Unified change notification broadcasting
 */
export type PreferenceReadProvenance = 'bootConfig' | 'cache' | 'default' | 'not-ready'

@Injectable('PreferenceService')
@ServicePhase(Phase.BeforeReady)
@DependsOn(['DbService'])
export class PreferenceService extends BaseService {
  private windowSubscriptions = new Map<number, Set<string>>() // windowId -> Set<keys>
  private cache: PreferenceDefaultScopeType = { ...DefaultPreferences.default }

  // Custom notifier for main process change notifications
  private notifier = new PreferenceNotifier()

  constructor() {
    super()
  }

  /**
   * Lifecycle: Load preferences from database into memory cache
   */
  protected async onInit(): Promise<void> {
    try {
      const db = application.get('DbService').getDb()
      const results = await db.select().from(preferenceTable).where(eq(preferenceTable.scope, DefaultScope))

      // Update cache with database values, keeping defaults for missing keys
      for (const result of results) {
        const key = result.key
        if (key in this.cache) {
          this.cache[key] = result.value
        }
      }

      await this.repairTranslateLanguagePreferences()
      this.setupWindowCleanup()
      logger.info(`Preference cache initialized with ${results.length} values`)
    } catch (error) {
      logger.error('Failed to initialize preference cache:', error as Error)
      throw error
    }
  }

  /**
   * Lifecycle: Register IPC handlers after initialization is complete
   */
  protected onReady(): void {
    this.registerIpcHandlers()
  }

  /** Repair saved selections at startup and before removing a custom language. */
  public async repairTranslateLanguagePreferences(removing?: string): Promise<void> {
    const rows = application
      .get('DbService')
      .getDb()
      .select({ code: translateLanguageTable.langCode })
      .from(translateLanguageTable)
      .all()
    const available = new Set(rows.map((row) => row.code))
    if (removing !== undefined && !available.delete(removing)) return
    const updates = getTranslateLanguagePreferenceRepairs(this.cache, available)
    if (Object.keys(updates).length) await this.setMultiple(updates)
  }

  /**
   * Lifecycle: Cleanup resources and remove IPC handlers
   */
  protected async onStop(): Promise<void> {
    this.notifier.removeAllSubscriptions()
    this.windowSubscriptions.clear()

    logger.debug('PreferenceService cleanup completed')
  }

  /**
   * Register IPC handlers for preference operations
   * Provides communication interface between main and renderer processes
   */
  private registerIpcHandlers(): void {
    this.ipcHandle(IpcChannel.Preference_Get, (event, key: UnifiedPreferenceKeyType) => {
      this.assertTrustedSender(event, IpcChannel.Preference_Get)
      return this.get(key)
    })

    this.ipcHandle(
      IpcChannel.Preference_Set,
      async (event, key: UnifiedPreferenceKeyType, value: UnifiedPreferenceType[UnifiedPreferenceKeyType]) => {
        this.assertTrustedSender(event, IpcChannel.Preference_Set)
        await this.set(key, value)
      }
    )

    this.ipcHandle(IpcChannel.Preference_GetMultipleRaw, (event, keys: UnifiedPreferenceKeyType[]) => {
      this.assertTrustedSender(event, IpcChannel.Preference_GetMultipleRaw)
      return this.getMultipleRaw(keys)
    })

    this.ipcHandle(IpcChannel.Preference_SetMultiple, async (event, updates: Partial<UnifiedPreferenceType>) => {
      this.assertTrustedSender(event, IpcChannel.Preference_SetMultiple)
      await this.setMultiple(updates)
    })

    this.ipcHandle(IpcChannel.Preference_GetAll, (event) => {
      this.assertTrustedSender(event, IpcChannel.Preference_GetAll)
      return this.getAll()
    })

    this.ipcHandle(IpcChannel.Preference_Subscribe, async (event, keys: string[]) => {
      this.assertTrustedSender(event, IpcChannel.Preference_Subscribe)
      const windowId = BrowserWindow.fromWebContents(event.sender)?.id
      if (windowId === undefined) {
        // Push delivery requires a resolvable BrowserWindow — resolving here
        // would leave the renderer marked subscribed but never receiving
        // pushes. Load-bearing assumption: every preference reader is a
        // BrowserWindow; a view-hosted renderer would reject on every read.
        logger.warn('Preference subscribe rejected: sender is not attached to a BrowserWindow')
        throw new Error('Preference subscribe requires a BrowserWindow sender')
      }
      this.subscribeForWindow(windowId, keys)
    })
  }

  /**
   * Source-trust gate for the Preference IPC channels: only the app's own
   * top-level renderer frames pass (see `core/security/validateSender`; the ipcHandle
   * sugar itself does not validate senders). Rejections are logged, not
   * throttled — same stance as `IpcApiService.handleRequest`.
   */
  private assertTrustedSender(event: IpcMainInvokeEvent, channel: string): void {
    if (validateSender(event)) return
    logger.warn(`Rejected preference request from untrusted sender: ${channel}`, {
      senderType: event.sender?.getType(),
      senderUrl: event.senderFrame?.url
    })
    throw new Error(`Rejected preference request from untrusted sender: ${channel}`)
  }

  /**
   * Classify a unified preference key to its backing store, stripping the
   * 'BootConfig.' prefix and rejecting boot config keys that are not public —
   * internal `temp.*` transient state or unknown junk keys.
   *
   * This is the single gate for the unified API: get/set/setMultiple/subscribe
   * all route through it, so untrusted renderer input (a raw runtime string
   * arriving via the IPC handlers) is validated and dispatched in one step,
   * before any read or write, instead of an assert-then-branch per method.
   */
  private resolveKey(key: string): ResolvedPreferenceKey {
    if (!isBootConfigKey(key)) {
      return { store: 'preference', key: key as PreferenceKeyType }
    }
    if (!isPublicBootConfigKey(key)) {
      throw new Error(`Preference key "${key}" is not accessible via the unified preference API`)
    }
    return { store: 'bootConfig', key: toBootConfigKey(key) }
  }

  /**
   * Get a single preference value from memory cache
   * Fast synchronous access - no database queries after initialization
   * @param key The preference key to retrieve
   * @returns The preference value with defaults applied
   */
  public get<K extends UnifiedPreferenceKeyType>(key: K): UnifiedPreferenceType[K] {
    const route = this.resolveKey(key)
    if (route.store === 'bootConfig') {
      return bootConfigService.get(route.key) as UnifiedPreferenceType[K]
    }

    if (!this.isReady) {
      logger.warn(`Preference cache not initialized, returning default for ${key}`)
      return DefaultPreferences.default[route.key] as UnifiedPreferenceType[K]
    }

    return (this.cache[route.key] ?? DefaultPreferences.default[route.key]) as UnifiedPreferenceType[K]
  }

  /**
   * Get a preference value with the provenance of the result.
   *
   * Callers whose correctness depends on WHY a value came back (for example a
   * migration classifier deciding which notes root is configured) use this
   * instead of {@link get}: a ready read of an unset key is an affirmative
   * default, while a fallback produced because the cache is not initialized
   * must not be mistaken for the configured value.
   */
  public getWithProvenance<K extends UnifiedPreferenceKeyType>(
    key: K
  ): { value: UnifiedPreferenceType[K]; provenance: PreferenceReadProvenance } {
    const route = this.resolveKey(key)
    if (route.store === 'bootConfig') {
      return { value: bootConfigService.get(route.key) as UnifiedPreferenceType[K], provenance: 'bootConfig' }
    }

    if (!this.isReady) {
      return {
        value: DefaultPreferences.default[route.key] as UnifiedPreferenceType[K],
        provenance: 'not-ready'
      }
    }

    if (route.key in this.cache) {
      return { value: this.cache[route.key] as UnifiedPreferenceType[K], provenance: 'cache' }
    }

    return {
      value: DefaultPreferences.default[route.key] as UnifiedPreferenceType[K],
      provenance: 'default'
    }
  }

  /**
   * Set a single preference value
   * Updates both database and memory cache, then broadcasts changes to all listeners
   * Optimized to skip database writes and notifications when value hasn't changed
   * @param key The preference key to update
   * @param value The new value to set
   * @returns Promise that resolves when update completes
   */
  public async set<K extends UnifiedPreferenceKeyType>(key: K, value: UnifiedPreferenceType[K]): Promise<void> {
    const route = this.resolveKey(key)

    if (route.store === 'bootConfig') {
      const oldValue = bootConfigService.get(route.key)
      if (isEqual(oldValue, value)) {
        bootConfigService.persist()
        return
      }
      // TS cannot correlate UnifiedPreferenceType[K] with BootConfigSchema via prefix stripping
      bootConfigService.set(route.key, value as any)
      try {
        bootConfigService.persist()
      } catch (error) {
        // Restore rejected changes so a later background save cannot commit them.
        bootConfigService.set(route.key, oldValue)
        throw error
      }
      await this.notifyChange(key, value, oldValue)
      return
    }

    try {
      const cacheKey = route.key
      if (!(cacheKey in this.cache)) {
        throw new Error(`Preference ${cacheKey} not found in cache`)
      }

      const oldValue = this.cache[cacheKey]

      // Performance optimization: skip update if value hasn't changed
      if (isEqual(oldValue, value)) {
        return
      }

      const applyCommit = (): void => {
        application
          .get('DbService')
          .getDb()
          .update(preferenceTable)
          .set({
            value: value
          })
          .where(and(eq(preferenceTable.scope, DefaultScope), eq(preferenceTable.key, cacheKey)))
          .run()

        // Update memory cache immediately — safe after resolveKey + cache key check
        ;(this.cache as Record<string, unknown>)[cacheKey] = value
      }

      if (key === 'feature.notes.path') {
        // A plain notes-root flip commits through the flip barrier: admission
        // of new note edits closes before the drain and stays closed through
        // this synchronous commit (DbService writes are sync), so no write
        // can linearize between the drain and the flip; the drain is bounded
        // and fails closed without committing on timeout. Lazy import: the
        // data layer must not statically depend on the notes-relocation
        // service module.
        const { withNotesRootFlipBarrier } = await import('@main/services/notesRelocation')
        await withNotesRootFlipBarrier(applyCommit)
      } else {
        applyCommit()
      }

      // Unified notification to both main and renderer processes
      await this.notifyChange(key, value, oldValue)
    } catch (error) {
      logger.error(`Failed to set preference ${key}:`, error as Error)
      throw error
    }
  }

  /**
   * Get multiple preferences at once from memory cache
   * Fast synchronous access - no database queries
   * @param keys Array of preference keys to retrieve
   * @returns Object with preference values for requested keys
   */
  public getMultipleRaw<K extends UnifiedPreferenceKeyType>(keys: K[]): UnifiedPreferenceMultipleResultType<K> {
    if (!this.isReady) {
      logger.warn('Preference cache not initialized, returning defaults for multiple keys')
    }

    const output = {} as UnifiedPreferenceMultipleResultType<K>
    for (const key of keys) {
      output[key] = this.get(key)
    }

    return output
  }

  /**
   * Get multiple preferences with custom key mapping
   * @param keys Object mapping local names to preference keys
   * @returns Object with mapped preference values
   * @example
   * ```typescript
   * const preferenceService = application.get('PreferenceService')
   * const { host, port } = preferenceService.getMultiple({
   *   host: 'feature.api_gateway.host',
   *   port: 'feature.api_gateway.port'
   * })
   * ```
   */
  public getMultiple<T extends Record<string, UnifiedPreferenceKeyType>>(
    keys: T
  ): { [P in keyof T]: UnifiedPreferenceType[T[P]] } {
    const preferenceKeys = Object.values(keys)
    const values = this.getMultipleRaw(preferenceKeys)
    const result = {} as { [P in keyof T]: UnifiedPreferenceType[T[P]] }

    for (const key in keys) {
      result[key] = values[keys[key]]
    }

    return result
  }

  /**
   * Set multiple preferences at once
   * Updates both database and memory cache in a transaction, then broadcasts changes
   * Optimized to skip unchanged values and reduce database operations
   * @param updates Object containing preference key-value pairs to update
   * @returns Promise that resolves when all updates complete
   */
  public async setMultiple(updates: Partial<UnifiedPreferenceType>): Promise<void> {
    try {
      // Reject inaccessible keys before any write. BootConfig and SQLite
      // commits are separate, not a single atomic transaction.
      const items = Object.entries(updates).map(([key, value]) => ({ key, value, route: this.resolveKey(key) }))

      // Collect all changes for unified notification at the end
      const allChanges: Array<[string, unknown, unknown]> = []

      // Handle BootConfig updates
      let bootConfigKeyCount = 0
      const previousBootConfigValues = new Map<BootConfigKey, BootConfigSchema[BootConfigKey]>()
      try {
        for (const { key, value, route } of items) {
          if (route.store !== 'bootConfig') continue
          bootConfigKeyCount++
          const oldValue = bootConfigService.get(route.key)
          if (!isEqual(oldValue, value)) {
            // TS cannot correlate UnifiedPreferenceType with BootConfigSchema via prefix stripping
            bootConfigService.set(route.key, value as any)
            previousBootConfigValues.set(route.key, oldValue)
            allChanges.push([key, value, oldValue])
          }
        }
        if (bootConfigKeyCount > 0) bootConfigService.persist()
      } catch (error) {
        for (const [key, oldValue] of previousBootConfigValues) {
          bootConfigService.set(key, oldValue)
        }
        throw error
      }

      // Performance optimization: filter out unchanged preference values
      const actualUpdates: Record<string, any> = {}
      const oldValues: Record<string, any> = {}
      let skippedCount = 0

      for (const { value, route } of items) {
        if (route.store !== 'preference') continue
        const cacheKey = route.key
        if (!(cacheKey in this.cache) || value === undefined) {
          throw new Error(`Preference ${cacheKey} not found in cache or value is undefined`)
        }

        const oldValue = this.cache[cacheKey]

        // Only include keys that actually changed
        if (!isEqual(oldValue, value)) {
          actualUpdates[cacheKey] = value
          oldValues[cacheKey] = oldValue
        } else {
          skippedCount++
        }
      }

      // Write changed preference values to DB
      if (Object.keys(actualUpdates).length > 0) {
        const applyBatchCommit = (): void => {
          application.get('DbService').withWriteTx((tx) => {
            for (const [key, value] of Object.entries(actualUpdates)) {
              tx.update(preferenceTable)
                .set({
                  value
                })
                .where(and(eq(preferenceTable.scope, DefaultScope), eq(preferenceTable.key, key)))
                .run()
            }
          })

          // Update memory cache for changed keys only
          for (const [key, value] of Object.entries(actualUpdates)) {
            if (key in this.cache) {
              ;(this.cache as Record<string, unknown>)[key] = value
            }
          }
        }

        if ('feature.notes.path' in actualUpdates) {
          // Same plain-flip barrier as `set` (which see).
          const { withNotesRootFlipBarrier } = await import('@main/services/notesRelocation')
          await withNotesRootFlipBarrier(applyBatchCommit)
        } else {
          applyBatchCommit()
        }

        // Collect preference changes for notification
        for (const [key, value] of Object.entries(actualUpdates)) {
          allChanges.push([key, value, oldValues[key]])
        }
      }

      // Unified notification for all changes (BootConfig + Preference)
      if (allChanges.length > 0) {
        await Promise.all(allChanges.map(([key, value, oldValue]) => this.notifyChange(key, value, oldValue)))
      }

      if (Object.keys(actualUpdates).length === 0 && bootConfigKeyCount === 0) {
        logger.debug(`All ${Object.keys(updates).length} preference values unchanged, skipping batch update`)
      } else {
        logger.debug(
          `Updated ${allChanges.length}/${Object.keys(updates).length} preferences successfully (${skippedCount} unchanged)`
        )
      }
    } catch (error) {
      logger.error('Failed to set multiple preferences:', error as Error)
      throw error
    }
  }

  /**
   * Subscribe a window to preference changes
   * @param windowId The ID of the BrowserWindow to subscribe
   * @param keys Array of preference keys to subscribe to
   */
  public subscribeForWindow(windowId: number, keys: string[]): void {
    // Reject the whole subscription if any key is inaccessible: resolveKey throws
    // for internal/unknown BootConfig keys, so a renderer cannot register interest
    // in (or probe the existence of) them. The resolved value is unused here —
    // only its validation side effect matters.
    for (const key of keys) {
      this.resolveKey(key)
    }

    if (!this.windowSubscriptions.has(windowId)) {
      this.windowSubscriptions.set(windowId, new Set())
    }

    const windowKeys = this.windowSubscriptions.get(windowId)!
    keys.forEach((key) => windowKeys.add(key))
  }

  /**
   * Unsubscribe a window from preference changes
   * @param windowId The ID of the BrowserWindow to unsubscribe
   */
  public unsubscribeForWindow(windowId: number): void {
    this.windowSubscriptions.delete(windowId)
  }

  /**
   * Subscribe to preference changes in main process
   * @param key The preference key to watch for changes
   * @param callback Function to call when the preference changes
   * @returns Unsubscribe function for cleanup
   */
  public subscribeChange<K extends UnifiedPreferenceKeyType>(
    key: K,
    callback: (newValue: UnifiedPreferenceType[K], oldValue?: UnifiedPreferenceType[K]) => void
  ): () => void {
    const listener = (changedKey: string, newValue: any, oldValue: any) => {
      if (changedKey === key) {
        callback(newValue as UnifiedPreferenceType[K], oldValue as UnifiedPreferenceType[K])
      }
    }

    return this.notifier.subscribe(key, listener)
  }

  /**
   * Subscribe to multiple preference changes in main process
   * @param keys Array of preference keys to watch for changes
   * @param callback Function to call when any of the preferences change
   * @returns Unsubscribe function for cleanup
   */
  public subscribeMultipleChanges(
    keys: UnifiedPreferenceKeyType[],
    callback: (key: UnifiedPreferenceKeyType, newValue: any, oldValue: any) => void
  ): () => void {
    const listener = (changedKey: string, newValue: any, oldValue: any) => {
      if (keys.includes(changedKey as UnifiedPreferenceKeyType)) {
        callback(changedKey as UnifiedPreferenceKeyType, newValue, oldValue)
      }
    }

    const unsubscribeFunctions = keys.map((key) => this.notifier.subscribe(key, listener))

    return () => {
      unsubscribeFunctions.forEach((unsubscribe) => unsubscribe())
    }
  }

  /**
   * Remove all main process listeners for cleanup
   */
  public removeAllChangeListeners(): void {
    this.notifier.removeAllSubscriptions()
    logger.debug('Removed all main process preference listeners')
  }

  /**
   * Get main process listener count for debugging
   */
  public getChangeListenerCount(): number {
    return this.notifier.getTotalSubscriptionCount()
  }

  /**
   * Get subscription count for a specific preference key
   */
  public getKeyListenerCount(key: UnifiedPreferenceKeyType): number {
    return this.notifier.getKeySubscriptionCount(key)
  }

  /**
   * Get all subscribed preference keys
   */
  public getSubscribedKeys(): string[] {
    return this.notifier.getSubscribedKeys()
  }

  /**
   * Get detailed subscription statistics for debugging
   */
  public getSubscriptionStats(): Record<string, number> {
    return this.notifier.getSubscriptionStats()
  }

  /**
   * Get preference statistics
   * @param details Whether to include per-key detailed statistics
   */
  public getStats(details: boolean = false): PreferenceStats {
    if (!isDev) {
      logger.warn('getStats() is resource-intensive and should be used in development environment only')
    }

    const summary = this.collectStatsSummary()

    if (!details) {
      return { summary }
    }

    return {
      summary,
      details: this.collectStatsDetails()
    }
  }

  private collectStatsSummary(): PreferenceStatsSummary {
    const mainProcessStats = this.notifier.getSubscriptionStats()
    const mainProcessSubscribedKeys = Object.keys(mainProcessStats).length
    const mainProcessTotalSubscriptions = this.notifier.getTotalSubscriptionCount()

    const { windowSubscribedKeys, windowTotalSubscriptions, activeWindowCount } = this.collectWindowSubscriptionStats()

    return {
      collectedAt: Date.now(),
      totalKeys: Object.keys(this.cache).length,
      mainProcessSubscribedKeys,
      mainProcessTotalSubscriptions,
      windowSubscribedKeys,
      windowTotalSubscriptions,
      activeWindowCount
    }
  }

  private collectWindowSubscriptionStats(): {
    windowSubscribedKeys: number
    windowTotalSubscriptions: number
    activeWindowCount: number
  } {
    const keyToWindows = new Map<string, Set<number>>()
    let totalSubscriptions = 0

    for (const [windowId, keys] of this.windowSubscriptions.entries()) {
      for (const key of keys) {
        if (!keyToWindows.has(key)) {
          keyToWindows.set(key, new Set())
        }
        keyToWindows.get(key)!.add(windowId)
        totalSubscriptions++
      }
    }

    return {
      windowSubscribedKeys: keyToWindows.size,
      windowTotalSubscriptions: totalSubscriptions,
      activeWindowCount: this.windowSubscriptions.size
    }
  }

  /**
   * Collect per-key detailed statistics
   */
  private collectStatsDetails(): PreferenceKeyStats[] {
    const mainProcessStats = this.notifier.getSubscriptionStats()

    const keyToWindowIds = new Map<string, number[]>()
    for (const [windowId, keys] of this.windowSubscriptions.entries()) {
      for (const key of keys) {
        if (!keyToWindowIds.has(key)) {
          keyToWindowIds.set(key, [])
        }
        keyToWindowIds.get(key)!.push(windowId)
      }
    }

    const allSubscribedKeys = new Set<string>([...Object.keys(mainProcessStats), ...keyToWindowIds.keys()])

    const details: PreferenceKeyStats[] = []
    for (const key of allSubscribedKeys) {
      details.push({
        key,
        mainProcessSubscriptions: mainProcessStats[key] || 0,
        windowSubscriptions: keyToWindowIds.get(key)?.length || 0,
        subscribedWindowIds: keyToWindowIds.get(key) || []
      })
    }

    details.sort(
      (a, b) =>
        b.mainProcessSubscriptions + b.windowSubscriptions - (a.mainProcessSubscriptions + a.windowSubscriptions)
    )

    return details
  }

  /**
   * Unified notification method for both main and renderer processes
   * Broadcasts preference changes to main process listeners and subscribed renderer windows
   * @param key The preference key that changed
   * @param value The new value
   * @param oldValue The previous value
   */
  private async notifyChange(key: string, value: any, oldValue?: any): Promise<void> {
    // 1. Notify main process listeners
    this.notifier.notify(key, value, oldValue)

    // 2. Notify renderer process windows
    const affectedWindows: number[] = []

    for (const [windowId, subscribedKeys] of this.windowSubscriptions.entries()) {
      if (subscribedKeys.has(key)) {
        affectedWindows.push(windowId)
      }
    }

    if (affectedWindows.length === 0) {
      return
    }

    // Sender is intentionally NOT excluded from this broadcast. The sender's own
    // echo acts as a final-state assertion that keeps its cache consistent under
    // multi-window write races (without it, an interleaved write from another
    // window can leave the sender's cache permanently out of sync with the DB).
    // The receiver filters the no-op via deep equality in its onChanged listener.
    for (const windowId of affectedWindows) {
      try {
        const window = BrowserWindow.fromId(windowId)
        if (window && !window.isDestroyed()) {
          window.webContents.send(IpcChannel.Preference_Changed, key, value, DefaultScope)
        } else {
          this.windowSubscriptions.delete(windowId)
        }
      } catch (error) {
        logger.error(`Failed to notify window ${windowId}:`, error as Error)
        this.windowSubscriptions.delete(windowId)
      }
    }

    logger.debug(`Preference ${key} changed, notified ${affectedWindows.length} renderer windows`)
  }

  /**
   * Setup automatic cleanup of closed window subscriptions
   */
  private setupWindowCleanup(): void {
    const cleanup = () => {
      const validWindowIds = BrowserWindow.getAllWindows()
        .filter((w) => !w.isDestroyed())
        .map((w) => w.id)

      const subscribedWindowIds = Array.from(this.windowSubscriptions.keys())
      const invalidWindowIds = subscribedWindowIds.filter((id) => !validWindowIds.includes(id))

      invalidWindowIds.forEach((id) => this.windowSubscriptions.delete(id))

      if (invalidWindowIds.length > 0) {
        logger.debug(`Cleaned up ${invalidWindowIds.length} invalid window subscriptions`)
      }
    }

    // Run cleanup periodically (every 5 minutes)
    this.registerInterval(cleanup, 300 * 1000)
  }

  /**
   * Get all preferences from memory cache
   * Returns complete preference object for bulk operations
   * @returns Complete preference object with all values
   */
  public getAll(): UnifiedPreferenceType {
    const cachedValues = this.isReady ? this.cache : DefaultPreferences.default
    if (!this.isReady) {
      logger.warn('Preference cache not initialized, returning defaults')
    }

    // Merge preferences with BootConfig values, excluding internal (temp.*)
    // keys — they must never leak to the renderer or cross-window sync.
    const bootConfigAll = bootConfigService.getAll()
    const bootConfigEntries = Object.entries(bootConfigAll)
      .map(([k, v]) => [`${BOOT_CONFIG_PREFIX}${k}`, v] as const)
      .filter(([prefixedKey]) => isPublicBootConfigKey(prefixedKey))

    return { ...cachedValues, ...Object.fromEntries(bootConfigEntries) } as UnifiedPreferenceType
  }

  /**
   * Get all current window subscriptions (for debugging)
   * @returns Map of window IDs to their subscribed preference keys
   */
  public getSubscriptions(): Map<number, Set<string>> {
    return new Map(this.windowSubscriptions)
  }
}
