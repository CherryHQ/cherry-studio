import { and, eq } from 'drizzle-orm'
import { BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import {
  clearPairedCredentials,
  isSensitivePreference,
  mapPreferenceSecrets,
  projectPreferenceForRenderer,
  transformPreferenceForStorage
} from '@data/vault/sensitivePreferences'
import { type TransformVaultCredentials } from '@data/vault/vaultMigration'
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
  FileProcessorCapabilityOverride,
  FileProcessorCapabilityOverrides,
  FileProcessorFeature,
  FileProcessorId,
  FileProcessorOptionEdit,
  FileProcessorOverride,
  FileProcessorOverrides,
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
import { FileProcessorIdSchema, PRESETS_FILE_PROCESSORS } from '@shared/data/presets/fileProcessing'
import { parseUniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import type { RedactionPreferences } from '@shared/data/types/redaction'
import { IpcChannel } from '@shared/IpcChannel'
import { preferenceSecret } from '@shared/utils/vault'

import { preferenceTable } from './db/schemas/preference'
import { translateLanguageTable } from './db/schemas/translateLanguage'
import type { DbType } from './db/types'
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
/** The preset's own value for a capability field, so an edit equal to it is not stored as an override. */
function presetCapabilityValue(
  processorId: FileProcessorId,
  feature: FileProcessorFeature,
  field: keyof FileProcessorCapabilityOverride
): unknown {
  const preset = PRESETS_FILE_PROCESSORS.find((processor) => processor.id === processorId)
  return preset?.capabilities.find((capability) => capability.feature === feature)?.[field]
}

/** An empty capability map is not an override either: drop the key so the preset keeps showing through. */
function withCapabilities(
  override: FileProcessorOverride,
  capabilities: FileProcessorCapabilityOverrides
): FileProcessorOverride {
  const next = { ...override }
  if (Object.keys(capabilities).length) next.capabilities = capabilities
  else delete next.capabilities
  return next
}

/** An empty capability entry is not an override: drop it so the preset keeps showing through. */
function withCapability(
  capabilities: FileProcessorCapabilityOverrides | undefined,
  feature: FileProcessorFeature,
  capability: FileProcessorCapabilityOverride
): FileProcessorCapabilityOverrides {
  const next = { ...capabilities }
  if (Object.keys(capability).length === 0) delete next[feature]
  else next[feature] = capability
  return next
}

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
@Injectable('PreferenceService')
@ServicePhase(Phase.BeforeReady)
@DependsOn(['DbService'])
export class PreferenceService extends BaseService {
  static transformVaultCredentialsTx(tx: DbOrTx, transform: TransformVaultCredentials) {
    for (const row of tx.select().from(preferenceTable).all()) {
      const field = transform('preferences', [])
      const value = mapPreferenceSecrets(row.key, row.value, (secret, path) => {
        if (typeof secret !== 'string') return secret
        return field([row.scope, row.key, ...path], 'preference.secret', secret)
      })
      if (JSON.stringify(value) !== JSON.stringify(row.value)) {
        const match = and(eq(preferenceTable.scope, row.scope), eq(preferenceTable.key, row.key))
        tx.update(preferenceTable).set({ value }).where(match).run()
      }
    }
  }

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
      this.loadStorageCache()
      await this.repairTranslateLanguagePreferences()
      this.setupWindowCleanup()
    } catch (error) {
      logger.error('Failed to initialize preference cache:', error as Error)
      throw error
    }
  }

  public loadStorageCache(): void {
    const db = application.get('DbService').getDb()
    const rows = db.select().from(preferenceTable).where(eq(preferenceTable.scope, DefaultScope)).all()
    this.cache = { ...DefaultPreferences.default }
    for (const { key, value } of rows) {
      if (Object.hasOwn(this.cache, key)) this.cache[key] = value
    }
  }

  public async refreshVaultPreferences(): Promise<void> {
    const keys = Object.keys(this.cache).filter(
      (key) => isSensitivePreference(key) && !isEqual(DefaultPreferences.default[key], this.cache[key])
    )
    for (const key of keys) await this.notifyChange(key, this.cache[key])
  }

  private readStored(key: string, value: unknown, tx?: DbOrTx): unknown {
    if (!isSensitivePreference(key)) return value
    const vault = application.getExisting('VaultService')
    if (vault && !vault.canAccessSecrets) vault.assertWritable()
    return mapPreferenceSecrets(key, value, (leaf, path) => {
      if (typeof leaf !== 'string' || !leaf) return leaf
      return application
        .get('VaultService')
        .getSecretTx(tx ?? application.get('DbService').getDb(), preferenceSecret(DefaultScope, key, ...path), leaf)
    })
  }

  private project<K extends UnifiedPreferenceKeyType>(key: K): UnifiedPreferenceType[K] {
    const route = this.resolveKey(key)
    if (route.store === 'bootConfig') return this.get(key)
    const value = this.isReady ? this.cache[route.key] : DefaultPreferences.default[route.key]
    return this.projectStored(key, value) as UnifiedPreferenceType[K]
  }

  private projectStored(key: string, value: unknown): unknown {
    if (!isSensitivePreference(key)) return value
    return projectPreferenceForRenderer(key, value)
  }

  private projectMultiple<K extends UnifiedPreferenceKeyType>(
    keys: readonly K[]
  ): UnifiedPreferenceMultipleResultType<K> {
    const output = {} as UnifiedPreferenceMultipleResultType<K>
    for (const key of keys) output[key] = this.project(key)
    return output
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
      return this.project(key)
    })

    this.ipcHandle(
      IpcChannel.Preference_Set,
      async (event, key: UnifiedPreferenceKeyType, value: UnifiedPreferenceType[UnifiedPreferenceKeyType]) => {
        this.assertTrustedSender(event, IpcChannel.Preference_Set)
        await this.set(key, value)
        return this.project(key)
      }
    )

    this.ipcHandle(IpcChannel.Preference_GetMultipleRaw, (event, keys: UnifiedPreferenceKeyType[]) => {
      this.assertTrustedSender(event, IpcChannel.Preference_GetMultipleRaw)
      return this.projectMultiple(keys)
    })

    this.ipcHandle(IpcChannel.Preference_SetMultiple, async (event, updates: Partial<UnifiedPreferenceType>) => {
      this.assertTrustedSender(event, IpcChannel.Preference_SetMultiple)
      await this.setMultiple(updates)
      return this.projectMultiple(Object.keys(updates) as UnifiedPreferenceKeyType[])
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
   * Protected values resolve their vault references on each read.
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

    return this.readStored(
      route.key,
      this.cache[route.key] ?? DefaultPreferences.default[route.key]
    ) as UnifiedPreferenceType[K]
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
    await this.setMultiple({ [key]: value })
  }

  /**
   * A replacement provider can reuse the ID, even for models removed before this deletion.
   * Revoke its exemptions within the deletion transaction. Sync the returned settings only after commit.
   */
  public clearDeletedProviderExemptionsTx(
    tx: Pick<DbType, 'select' | 'update'>,
    providerId: string
  ): RedactionPreferences | undefined {
    const where = and(eq(preferenceTable.scope, DefaultScope), eq(preferenceTable.key, 'feature.redaction.settings'))
    const row = tx.select({ value: preferenceTable.value }).from(preferenceTable).where(where).get()
    const settings = row?.value as RedactionPreferences | undefined
    if (!settings || !Array.isArray(settings.exemptProviderIds) || !Array.isArray(settings.exemptModelIds)) return

    const exemptProviderIds = settings.exemptProviderIds.filter((id) => id !== providerId)
    const exemptModelIds = settings.exemptModelIds.filter((id) => {
      const parsed = UniqueModelIdSchema.safeParse(id)
      return !parsed.success || parseUniqueModelId(parsed.data).providerId !== providerId
    })
    if (
      exemptProviderIds.length === settings.exemptProviderIds.length &&
      exemptModelIds.length === settings.exemptModelIds.length
    ) {
      return
    }

    const updated = { ...settings, exemptProviderIds, exemptModelIds }
    tx.update(preferenceTable).set({ value: updated }).where(where).run()
    return updated
  }

  /**
   * Clear default-scope string preferences whose current value matches one of
   * `values` inside an existing SQLite write transaction.
   *
   * Returns the keys updated to `null` so callers can sync the in-memory cache
   * and notify listeners only after the transaction commits.
   */
  public clearMatchingDefaultValuesTx<K extends PreferenceKeyType>(
    tx: Pick<DbType, 'select' | 'update'>,
    keys: readonly K[],
    values: readonly string[]
  ): K[] {
    if (keys.length === 0 || values.length === 0) return []

    const valueSet = new Set(values)
    const clearedKeys: K[] = []

    for (const key of keys) {
      const where = and(eq(preferenceTable.scope, DefaultScope), eq(preferenceTable.key, key))
      const row = tx.select({ value: preferenceTable.value }).from(preferenceTable).where(where).get()
      if (typeof row?.value !== 'string' || !valueSet.has(row.value)) continue

      tx.update(preferenceTable).set({ value: null }).where(where).run()
      clearedKeys.push(key)
    }

    return clearedKeys
  }

  /**
   * Sync the in-memory cache and notify listeners after a preference row was updated
   * directly inside an external SQLite write transaction.
   */
  public async syncCommittedValue<K extends UnifiedPreferenceKeyType>(
    key: K,
    value: UnifiedPreferenceType[K]
  ): Promise<void> {
    const route = this.resolveKey(key)
    if (route.store !== 'preference') return

    const cacheKey = route.key
    if (!(cacheKey in this.cache)) return

    const oldValue = this.cache[cacheKey]
    if (isEqual(oldValue, value)) return

    ;(this.cache as Record<string, unknown>)[cacheKey] = value
    await this.notifyChange(key, value, oldValue)
  }

  /**
   * Get multiple preferences at once from memory cache
   * Protected values resolve their vault references on each read.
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
   * Apply one field edit to a processor override against the current main-process value, so a
   * save never writes back a stale whole-map snapshot captured by a renderer.
   */
  /**
   * Apply one field edit to a processor override.
   *
   * Returns the masked override map as committed, so a caller that made the edit through its own
   * route can synchronize its cache from the reply rather than waiting for the preference
   * broadcast: the two travel on different channels, and a second edit built from a stale cache
   * would drop the first one.
   */
  public async applyFileProcessorOptionEdit(
    processorId: FileProcessorId,
    edit: FileProcessorOptionEdit
  ): Promise<FileProcessorOverrides> {
    const key = 'feature.file_processing.overrides' as const
    FileProcessorIdSchema.parse(processorId)
    // The base value is read in its renderer projection: credentials stay masked, so untouched
    // secrets are preserved by reference instead of being decrypted and re-encrypted, and an edit
    // still applies while the vault is locked.
    const current = this.project(key)
    const override = current[processorId] ?? {}
    let next: FileProcessorOverride
    if (edit.type === 'apiKeys') {
      next = { ...override, apiKeys: edit.apiKeys }
    } else if (edit.type === 'langs') {
      next = { ...override, options: { ...override.options, langs: edit.langs } }
    } else if (edit.type === 'clearCapabilityField') {
      const capability = { ...override.capabilities?.[edit.feature] }
      delete capability[edit.field]
      next = withCapabilities(override, withCapability(override.capabilities, edit.feature, capability))
    } else {
      const capability: Record<string, unknown> = { ...override.capabilities?.[edit.feature] }
      // A value the preset already provides is not an override: storing it would pin the user to
      // today's preset and hide later preset changes from them.
      if (isEqual(edit.value, presetCapabilityValue(processorId, edit.feature, edit.field))) {
        delete capability[edit.field]
      } else {
        capability[edit.field] = edit.value
      }
      next = withCapabilities(override, withCapability(override.capabilities, edit.feature, capability))
    }
    const merged = { ...current }
    // An override that carries nothing is not an override either.
    if (Object.keys(next).length === 0) delete merged[processorId]
    else merged[processorId] = next
    // An edit that changes nothing must not reach the store: a sensitive preference would be
    // re-written (and its credentials re-encrypted) for a value the user never touched.
    if (isEqual(current, merged)) return current
    await this.set(key, merged)
    return this.project(key)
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
      const writes: Record<string, unknown> = { ...updates }
      const items = Object.entries(writes).map(([key, value]) => ({ key, value, route: this.resolveKey(key) }))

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

      const pending = items.filter(
        ({ value, route }) =>
          route.store === 'preference' && (!isEqual(this.cache[route.key], value) || isSensitivePreference(route.key))
      )
      if (pending.length) {
        const storedChanges = application.get('DbService').withWriteTx((tx) => {
          const changes: Array<[string, unknown, unknown]> = []
          clearPairedCredentials(
            writes,
            this.cache,
            (key) => this.readStored(key, this.cache[key], tx),
            (key) => {
              const item = pending.find((item) => item.key === key)
              if (item) item.value = null
              else pending.push({ key, route: this.resolveKey(key), value: null })
            }
          )
          for (const { value, route } of pending) {
            if (route.store !== 'preference') continue
            const key = route.key
            if (!Object.hasOwn(this.cache, key) || value === undefined) {
              throw new Error(`Preference ${key} not found in cache or value is undefined`)
            }
            const previous = this.cache[key]
            let stored: unknown = value
            let oldRuntime: unknown = previous
            if (isSensitivePreference(key)) {
              if (isEqual(previous, value)) continue
              const vault = application.get('VaultService')
              oldRuntime = vault.canAccessSecrets ? this.readStored(key, previous, tx) : undefined
              stored = transformPreferenceForStorage(DefaultScope, key, value, previous, (secretKey, next, prior) =>
                vault.setSecretTx(
                  tx,
                  { partition: 'preferences', secretKey, schemaType: 'preference.secret' },
                  next,
                  prior
                )
              )
            }
            tx.insert(preferenceTable)
              .values({ scope: DefaultScope, key, value: stored })
              .onConflictDoUpdate({ target: [preferenceTable.scope, preferenceTable.key], set: { value: stored } })
              .run()
            changes.push([key, stored, oldRuntime])
          }
          return changes
        })
        for (const [key, value, oldValue] of storedChanges) {
          this.cache[key] = value
          allChanges.push([key, value, oldValue])
        }
      }

      // Unified notification for all changes (BootConfig + Preference)
      if (allChanges.length > 0) {
        await Promise.all(allChanges.map(([key, value, oldValue]) => this.notifyChange(key, value, oldValue)))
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
    const vault = application.getExisting('VaultService')
    if (!isSensitivePreference(key) || vault?.canAccessSecrets !== false) {
      this.notifier.notify(key, this.readStored(key, value), oldValue)
    }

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
          window.webContents.send(IpcChannel.Preference_Changed, key, this.projectStored(key, value), DefaultScope)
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

    const projected = Object.fromEntries(
      Object.entries(cachedValues).map(([key, value]) => [key, this.projectStored(key, value)])
    )
    return { ...projected, ...Object.fromEntries(bootConfigEntries) } as UnifiedPreferenceType
  }

  /**
   * Get all current window subscriptions (for debugging)
   * @returns Map of window IDs to their subscribed preference keys
   */
  public getSubscriptions(): Map<number, Set<string>> {
    return new Map(this.windowSubscriptions)
  }
}
