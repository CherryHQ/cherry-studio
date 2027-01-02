import { and, eq, inArray, isNull } from 'drizzle-orm'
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
  PreferenceDefaultScopeType,
  PreferenceKeyType,
  SidebarShortcutItem,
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
import { providerOrderSyncKey } from '@shared/data/preference/providerOrderSync'
import {
  applySidebarSyncOrder,
  readSidebarSyncOrder,
  sidebarSyncKey
} from '@shared/data/preference/sidebarShortcutSync'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID } from '@shared/data/presets/cherryai'
import { WebSearchProviderOverridesSchema } from '@shared/data/presets/webSearchProviders'
import { parseUniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import type { RedactionPreferences } from '@shared/data/types/redaction'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { preferenceSyncErrorCodes } from '@shared/ipc/errors/preferenceSync'
import type { ResolvePreferenceSyncConflict } from '@shared/ipc/schemas/preferenceSync'
import { IpcChannel } from '@shared/IpcChannel'
import { preferenceSecret } from '@shared/utils/vault'
import { isWebSearchProviderReady, resolveWebSearchProvider } from '@shared/utils/webSearch'

import { notifyDataApiDataChange } from './dataApiDataChange'
import { appStateTable } from './db/schemas/appState'
import { assistantTable } from './db/schemas/assistant'
import { preferenceTable } from './db/schemas/preference'
import { translateLanguageTable } from './db/schemas/translateLanguage'
import { readSeededCherryAiDefaultModelKeys } from './db/seeding/seeders/cherryaiDefaultModelSeeder'
import type { DbType } from './db/types'
import {
  composerPreferenceDefaults,
  composerPreferenceKeys,
  composerSyncKey,
  isComposerPreferenceKey,
  syncComposerShortcuts
} from './preferenceSyncPresentation'
import {
  isSearchProviderReference,
  isTranslateLanguageSyncRecord,
  isVoiceLanguageReference,
  matchSearchProviderReference,
  referencedCustomLanguageCodes,
  storedTranslateSelectionKeys,
  type SyncPreferenceReference,
  syncTranslateActionPair,
  translateActionPairKey,
  translateActionPreferenceKeys,
  translateLanguageEntityKey,
  translateSelectionKey,
  voiceLanguageKeys,
  voiceLanguagePreferenceKey,
  type VoiceSyncAvailability,
  type VoiceSyncSettings,
  voiceSyncSettingKeys
} from './preferenceSyncReferences'
import {
  applySyncErasureTransition,
  applyPreferenceSyncChanges,
  enqueueDefaultModelSync,
  enqueuePreferenceSync,
  enqueueSyncRecord,
  findFrozenSyncEdit,
  getPreferenceSchemaVersion,
  type HeldPreferenceSyncBatchRef,
  isAgentSyncRecord,
  getSyncDefinitionLocalId,
  getSyncDefinitionWireId,
  getSyncModelLocalId,
  getSyncModelWireId,
  getSyncProviderLocalId,
  getSyncProviderWireId,
  assistantGenerationId,
  isAssistantGenerationSyncRecord,
  isAssistantSyncRecord,
  isSyncComposerShortcuts,
  isDefaultModelKey,
  isDeferredModelReady,
  isDeferredModelRestoreReady,
  isGroupOrderSyncRecord,
  isPromptOrderSyncRecord,
  isGroupSyncRecord,
  isModelLifecycleSyncRecord,
  isModelSettingSyncRecord,
  isModelSyncRecord,
  isPresetModelSyncRecord,
  isPromptBindingSyncRecord,
  isPromptLifecycleSyncRecord,
  isPromptSyncRecord,
  isProviderEndpointSyncRecord,
  isProviderLifecycleSyncRecord,
  isProviderSettingSyncRecord,
  isProviderSyncOrderRecord,
  isProviderSyncRecord,
  isSyncDefaultModel,
  isSyncEntityTracked,
  isSyncPreferenceReference,
  type PreferenceSyncChange,
  type PreferenceSyncState,
  type SyncErasureTransition,
  providerEndpointIdentity,
  providerSettingId,
  modelSettingId,
  type SyncModelSetting,
  presetModelSyncId,
  readPreferenceSyncState,
  readPreferenceSyncCaptureBinding,
  refreshProviderOrderConflict,
  removeHeldPreferenceSyncBatch,
  retainLocalPreferenceChoice,
  reviewPreferenceSyncConflict,
  syncPreference,
  syncProviderOrder,
  syncPreferenceRecord,
  type SyncModel,
  type SyncPreferenceRecord,
  type SyncPresetModel,
  writePreferenceSyncState
} from './preferenceSyncState'
import type { AgentService } from './services/AgentService'
import type { AssistantDataService } from './services/AssistantService'
import { getDataService } from './services/dataServiceRegistry'
import type { GroupService } from './services/GroupService'
import { createLifecycleDeletionEffects, notifyLifecycleDeletionEffects } from './services/modelDeletionEffects'
import { promptService, type PromptService } from './services/PromptService'
import { translateLanguageService } from './services/TranslateLanguageService'
import { getTranslateLanguagePreferenceRepairs } from './translateLanguagePreferences'

const logger = loggerService.withContext('PreferenceService')

type SyncDefinitionServices = {
  agents: Pick<
    AgentService,
    'applyAgentSyncTx' | 'notifyReadModelChange' | 'listAgentImportCandidatesTx' | 'keepBothAgentDefinitionsTx'
  >
  assistants: Pick<
    AssistantDataService,
    | 'applyAssistantSyncTx'
    | 'applyAssistantGenerationSyncTx'
    | 'enqueueAssistantGenerationImportTx'
    | 'applyDeferredAssistantGroupsTx'
    | 'notifyReadModelChange'
    | 'listAssistantImportCandidatesTx'
    | 'keepBothAssistantDefinitionsTx'
  >
  groups: Pick<
    GroupService,
    'applyGroupSyncTx' | 'applySyncedGroupOrderTx' | 'notifySyncedGroupsChanged' | 'listGroupImportCandidatesTx'
  >
  prompts: Pick<
    PromptService,
    | 'applyPromptSyncTx'
    | 'applyPromptLifecycleSyncTx'
    | 'applyPromptBindingSyncTx'
    | 'projectAliasedDefinitionBindingsTx'
    | 'applySyncedPromptOrdersTx'
    | 'notifySyncedPromptsChanged'
    | 'notifySyncedPromptBindingsChanged'
    | 'listPromptImportCandidatesTx'
    | 'enqueuePromptImport'
  >
}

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

  private sync?: SyncDefinitionServices & { binding: string }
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
      const dbService = application.get('DbService')
      const db = dbService.getDb()
      const capture = readPreferenceSyncCaptureBinding(db)
      if (
        capture?.backupRestore?.pendingPromptArchives?.length ||
        capture?.backupRestore?.pendingPromptPurges?.length
      ) {
        dbService.withWriteTx((tx) => {
          const state = readPreferenceSyncState(tx, capture.binding)
          const restore = state.backupRestore
          if (!restore) return
          for (const id of restore.pendingPromptPurges ?? []) promptService.purgePromptRowsTx(tx, id)
          promptService.archiveRestoredPromptsTx(tx, restore.pendingPromptArchives ?? [])
          delete restore.pendingPromptPurges
          delete restore.pendingPromptArchives
          writePreferenceSyncState(tx, state)
        })
      }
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
    if (Object.keys(updates).length) await this.setMultiple(updates, false)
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

  private readComposerShortcuts(db: DbOrTx) {
    const rows = db
      .select()
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, DefaultScope), inArray(preferenceTable.key, composerPreferenceKeys)))
      .all()
    return { ...composerPreferenceDefaults, ...Object.fromEntries(rows.map(({ key, value }) => [key, value])) }
  }

  private captureComposerShortcuts(tx: DbOrTx): void {
    if (!this.sync) return
    const { binding } = this.sync
    const parsed = syncComposerShortcuts.safeParse({
      key: composerSyncKey.value,
      value: this.readComposerShortcuts(tx)
    })
    if (parsed.success) {
      enqueuePreferenceSync(tx, binding, parsed.data)
    } else {
      const state = readPreferenceSyncState(tx, binding)
      retainLocalPreferenceChoice(state, composerSyncKey.value)
      writePreferenceSyncState(tx, state)
    }
  }

  private readTranslateActionPair(db: DbOrTx) {
    const rows = db
      .select({ key: preferenceTable.key, value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, DefaultScope), inArray(preferenceTable.key, translateActionPreferenceKeys)))
      .all()
    const values = new Map(rows.map(({ key, value }) => [key, value]))
    return translateActionPreferenceKeys.map((key) =>
      values.has(key) ? values.get(key) : DefaultPreferences.default[key]
    )
  }

  private captureTranslateActionPair(tx: DbOrTx): void {
    if (!this.sync) return
    const { binding } = this.sync
    const state = readPreferenceSyncState(tx, binding)
    const key = translateActionPairKey.value
    const parsed = syncTranslateActionPair.safeParse({ key, value: this.readTranslateActionPair(tx) })
    if (parsed.success && this.canResolveSyncReference(tx, state, parsed.data, undefined, true)) {
      enqueuePreferenceSync(tx, binding, parsed.data)
    } else {
      retainLocalPreferenceChoice(state, key)
      writePreferenceSyncState(tx, state)
    }
  }

  private capturePreferenceWrite(db: DbOrTx, key: string, value: unknown, captureSync: boolean): void {
    if (isSensitivePreference(key)) return
    if (this.sync) {
      const { binding } = this.sync
      if (key === sidebarSyncKey.value) {
        const order = readSidebarSyncOrder(value)
        if (captureSync && order && !isEqual(order, readSidebarSyncOrder(this.cache[key]))) {
          enqueuePreferenceSync(db, binding, { key, value: order })
        }
        return
      }
      if (isDefaultModelKey(key)) {
        const modelService = getDataService('ModelService')
        const reference = modelService.getPresetDefaultModelReferenceTx(db, value)
        const previous = this.cache[key]
        const previousWasPreset =
          value === null && modelService.getPresetDefaultModelReferenceTx(db, previous) !== undefined
        const legacyValue = typeof value === 'string' || value === null ? value : undefined
        enqueueDefaultModelSync(db, binding, key, reference ?? legacyValue, previous, previousWasPreset)
        return
      }
      if (!captureSync && voiceLanguagePreferenceKey.safeParse(key).success) return
      if (!captureSync) {
        const selection = translateActionPreferenceKeys.some((part) => part === key)
          ? translateActionPairKey.value
          : translateSelectionKey.safeParse(key).data
        if (selection) {
          // A local fallback cancels a stale send without hiding future remote choices.
          const state = readPreferenceSyncState(db, binding)
          delete state.pending[selection]
          writePreferenceSyncState(db, state)
          return
        }
      }
      let wireValue = value
      if (typeof value === 'string' && value) {
        if (key === 'feature.quick_assistant.assistant_id') {
          wireValue = getSyncDefinitionWireId(readPreferenceSyncState(db, binding), 'assistant', value)
        } else if (key === 'feature.paintings.default_provider') {
          wireValue = getSyncProviderWireId(readPreferenceSyncState(db, binding), value)
        } else if (key === 'chat.context_settings.compress.model_id') {
          wireValue = getSyncModelWireId(readPreferenceSyncState(db, binding), value)
        }
      }
      const parsed = syncPreference.safeParse({ key, value: wireValue })
      if (
        captureSync &&
        parsed.success &&
        (!isSyncPreferenceReference(parsed.data) ||
          isVoiceLanguageReference(parsed.data) ||
          parsed.data.key === 'feature.paintings.default_provider' ||
          (isSearchProviderReference(parsed.data)
            ? matchSearchProviderReference(parsed.data) !== undefined
            : this.canResolveSyncReference(db, readPreferenceSyncState(db, binding), parsed.data, undefined, true)))
      ) {
        enqueuePreferenceSync(db, binding, parsed.data)
      } else if (getPreferenceSchemaVersion(key) >= 3) {
        const state = readPreferenceSyncState(db, binding)
        retainLocalPreferenceChoice(state, key)
        writePreferenceSyncState(db, state)
      }
    }
  }

  public readVoiceSyncSettings(db: DbOrTx): VoiceSyncSettings {
    const rows = db
      .select({ key: preferenceTable.key, value: preferenceTable.value })
      .from(preferenceTable)
      .where(
        and(eq(preferenceTable.scope, DefaultScope), inArray(preferenceTable.key, Object.values(voiceSyncSettingKeys)))
      )
      .all()
    const values = new Map(rows.map(({ key, value }) => [key, value]))
    return {
      recognitionModel: values.get(voiceSyncSettingKeys.recognitionModel) ?? '',
      speechModel: values.get(voiceSyncSettingKeys.speechModel) ?? '',
      speechVoice: values.get(voiceSyncSettingKeys.speechVoice) ?? ''
    }
  }

  public canResolveSyncReference(
    db: DbOrTx,
    state: PreferenceSyncState,
    record: SyncPreferenceReference,
    voiceAvailability?: VoiceSyncAvailability,
    allowImporting = false
  ): boolean {
    if (isVoiceLanguageReference(record)) {
      return (
        record.value === '' ||
        (voiceAvailability?.languages[record.key] === record.value &&
          isEqual(this.readVoiceSyncSettings(db), voiceAvailability.settings))
      )
    }
    if (isSearchProviderReference(record)) {
      const selection = matchSearchProviderReference(record)
      if (!selection) return false
      const row = db
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(
          and(eq(preferenceTable.scope, DefaultScope), eq(preferenceTable.key, 'chat.web_search.provider_overrides'))
        )
        .get()
      const overrides = WebSearchProviderOverridesSchema.safeParse(
        projectPreferenceForRenderer('chat.web_search.provider_overrides', row?.value ?? {})
      )
      if (!overrides.success) return false
      const { providerId, capability } = selection
      // The built-in SearXNG address is loopback and needs explicit local configuration.
      if (providerId === 'searxng' && !overrides.data.searxng?.capabilities?.searchKeywords?.apiHost?.trim())
        return false
      const provider = resolveWebSearchProvider(providerId, overrides.data, () =>
        getDataService('ProviderService')
          .listApiKeyMetadata('zhipu', { enabled: true })
          .map(() => 'configured')
      )
      return isWebSearchProviderReady(provider, capability)
    }
    if (record.key === 'feature.paintings.default_provider') {
      return getDataService('ModelService').canApplyPaintingProviderSyncTx(db, state, record.value, allowImporting)
    }
    if (record.key === 'chat.context_settings.compress.model_id') {
      return (
        record.value === null ||
        getDataService('ModelService').canApplyDefaultModelSyncTx(db, state, record.value, false)
      )
    }
    if (record.key === 'feature.quick_assistant.assistant_id') {
      if (record.value === '') return true
      const membership = state.assistantDefinitions[`assistant/${record.value}`]?.status
      if (allowImporting ? !isSyncEntityTracked(membership) : membership !== 'linked') return false
      return Boolean(
        db
          .select({ id: assistantTable.id })
          .from(assistantTable)
          .where(
            and(
              eq(assistantTable.id, getSyncDefinitionLocalId(state, 'assistant', record.value)),
              isNull(assistantTable.deletedAt)
            )
          )
          .get()
      )
    }
    if (record.value === 'auto') return true
    if (
      referencedCustomLanguageCodes(record.key, record.value).some((code) => {
        const key = translateLanguageEntityKey(code)
        const membership = state.translateLanguages[key]
        const ready = allowImporting ? isSyncEntityTracked(membership) : membership === 'linked'
        return !ready || state.heldTranslateLanguages[key] || state.conflicts[key]
      })
    )
      return false
    const codes = Array.isArray(record.value) ? record.value : [record.value]
    const available = db
      .select({ code: translateLanguageTable.langCode })
      .from(translateLanguageTable)
      .where(inArray(translateLanguageTable.langCode, codes))
      .all()
    return available.length === codes.length
  }

  public bindPreferenceSync(
    binding: string,
    definitions: SyncDefinitionServices,
    enrollment?: 'self-hosted' | { accountId: string }
  ): () => void {
    if (this.sync && this.sync.binding !== binding) throw new Error('Preference sync is already bound')
    application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      if (enrollment === 'self-hosted') state.selfHostedCapture = true
      if (typeof enrollment === 'object') state.officialCaptureAccountId = enrollment.accountId
      const seededModels = enrollment ? readSeededCherryAiDefaultModelKeys(tx) : new Set<string>()
      for (const key of seededModels) {
        if (!isDefaultModelKey(key) || state.pending[key] || findFrozenSyncEdit(state, key)) continue
        if (state.unassociatedPreferences[key]?.value === CHERRYAI_DEFAULT_UNIQUE_MODEL_ID)
          delete state.unassociatedPreferences[key]
        const conflict = state.conflicts[key]
        if (
          conflict?.local.value === CHERRYAI_DEFAULT_UNIQUE_MODEL_ID &&
          isSyncDefaultModel(conflict.remote) &&
          conflict.remote.key === key &&
          state.revisions[key]
        ) {
          state.deferredDefaults[key] = conflict.remote
          delete state.conflicts[key]
        }
      }
      if (enrollment && state.cursor === 0) {
        const rows = tx.select().from(preferenceTable).where(eq(preferenceTable.scope, DefaultScope)).all()
        for (const row of rows) {
          if (seededModels.has(row.key)) continue
          const value = row.key === sidebarSyncKey.value ? readSidebarSyncOrder(row.value) : row.value
          const parsed = syncPreference.safeParse({ key: row.key, value })
          if (!parsed.success) {
            retainLocalPreferenceChoice(state, row.key)
            continue
          }
          if (state.pending[parsed.data.key] || findFrozenSyncEdit(state, parsed.data.key)) continue
          const defaultValue = DefaultPreferences.default[parsed.data.key]
          if (
            isEqual(
              parsed.data.value,
              row.key === sidebarSyncKey.value ? readSidebarSyncOrder(defaultValue) : defaultValue
            )
          )
            continue
          if (isSyncDefaultModel(parsed.data)) {
            const reference = getDataService('ModelService').getPresetDefaultModelReferenceTx(tx, parsed.data.value)
            state.unassociatedPreferences[parsed.data.key] = reference
              ? { key: parsed.data.key, value: reference }
              : parsed.data
          } else if (
            isSyncPreferenceReference(parsed.data) &&
            parsed.data.key !== 'feature.quick_assistant.assistant_id' &&
            parsed.data.key !== 'feature.paintings.default_provider' &&
            !isVoiceLanguageReference(parsed.data) &&
            !this.canResolveSyncReference(tx, state, parsed.data)
          ) {
            retainLocalPreferenceChoice(state, row.key)
          } else {
            state.unassociatedPreferences[parsed.data.key] = parsed.data
          }
        }
        const shortcuts = this.readComposerShortcuts(tx)
        if (!isEqual(shortcuts, composerPreferenceDefaults)) {
          const parsed = syncComposerShortcuts.safeParse({ key: composerSyncKey.value, value: shortcuts })
          if (parsed.success) state.unassociatedPreferences[composerSyncKey.value] = parsed.data
          else retainLocalPreferenceChoice(state, composerSyncKey.value)
        }
        const actionPair = this.readTranslateActionPair(tx)
        if (
          !state.pending[translateActionPairKey.value] &&
          !findFrozenSyncEdit(state, translateActionPairKey.value) &&
          !isEqual(
            actionPair,
            translateActionPreferenceKeys.map((key) => DefaultPreferences.default[key])
          )
        ) {
          const key = translateActionPairKey.value
          const parsed = syncTranslateActionPair.safeParse({ key, value: actionPair })
          if (parsed.success && this.canResolveSyncReference(tx, state, parsed.data)) {
            state.unassociatedPreferences[key] = parsed.data
          } else retainLocalPreferenceChoice(state, key)
        }
      }
      writePreferenceSyncState(tx, state)
    })
    const scope = { binding, ...definitions }
    this.sync = scope
    return () => {
      if (this.sync === scope) this.sync = undefined
    }
  }

  private readCustomTranslationImportChoices(tx: DbOrTx): SyncPreferenceRecord[] {
    const stored = tx
      .select()
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, DefaultScope), inArray(preferenceTable.key, storedTranslateSelectionKeys)))
      .all()
    const choices = [...stored, { key: translateActionPairKey.value, value: this.readTranslateActionPair(tx) }]
    return choices.flatMap((choice) => {
      if (!referencedCustomLanguageCodes(choice.key, choice.value).length) return []
      const parsed = syncPreferenceRecord.safeParse({ key: choice.key, value: choice.value })
      return parsed.success ? [parsed.data] : []
    })
  }

  private importablePreferences(tx: DbOrTx, state: PreferenceSyncState, allowImporting = false) {
    const choices = { ...state.unassociatedPreferences }
    if (allowImporting) {
      for (const record of this.readCustomTranslationImportChoices(tx)) choices[record.key] = record
    }
    return Object.values(choices).filter((record): record is SyncPreferenceRecord => {
      if (
        !record ||
        state.revisions[record.key] ||
        state.pending[record.key] ||
        state.conflicts[record.key] ||
        findFrozenSyncEdit(state, record.key)
      )
        return false

      if (isSyncComposerShortcuts(record)) return isEqual(this.readComposerShortcuts(tx), record.value)
      if (record.key === translateActionPairKey.value) {
        return (
          isEqual(this.readTranslateActionPair(tx), record.value) &&
          this.canResolveSyncReference(tx, state, record, undefined, allowImporting)
        )
      }

      const current = tx
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(and(eq(preferenceTable.scope, DefaultScope), eq(preferenceTable.key, record.key)))
        .get()
      if (!current) return false

      if (isSyncDefaultModel(record)) {
        const models = getDataService('ModelService')
        const painting = record.key === 'feature.paintings.default_model_id'
        if (typeof record.value === 'string') {
          return (
            current.value === getSyncModelLocalId(state, record.value) &&
            models.canApplyDefaultModelSyncTx(tx, state, record.value, painting, allowImporting)
          )
        }
        return (
          record.value !== null &&
          current.value === record.value.id &&
          models.canApplyPresetDefaultModelSyncTx(tx, record.value, painting)
        )
      }

      if (record.key === sidebarSyncKey.value) return isEqual(readSidebarSyncOrder(current.value), record.value)

      return (
        isEqual(current.value, record.value) &&
        (!isSyncPreferenceReference(record) ||
          isVoiceLanguageReference(record) ||
          this.canResolveSyncReference(tx, state, record, undefined, allowImporting))
      )
    })
  }

  private providerModelImportCandidates(tx: DbOrTx, state: PreferenceSyncState) {
    const providers = getDataService('ProviderService').listProviderImportCandidatesTx(tx, state)
    const models = getDataService('ModelService').listModelImportCandidatesTx(
      tx,
      state,
      new Set(providers.map(({ row }) => row.providerId))
    )
    return { providers, models }
  }

  private definitionImportCandidates(tx: DbOrTx, state: PreferenceSyncState) {
    if (!this.sync) throw new Error('Preference sync is not bound')
    const groups = this.sync.groups.listGroupImportCandidatesTx(tx, state)
    const assistants = this.sync.assistants.listAssistantImportCandidatesTx(
      tx,
      state,
      new Set(groups.map(({ key }) => key.slice('group/'.length)))
    )
    const agents = this.sync.agents.listAgentImportCandidatesTx(tx, state)
    const promptImport = this.sync.prompts.listPromptImportCandidatesTx(
      tx,
      state,
      new Set([...assistants, ...agents].map(({ key }) => key))
    )
    return { groups, assistants, agents, promptImport }
  }

  public getLocalConfigurationImportCounts(db: DbOrTx, state: PreferenceSyncState) {
    const { providers, models } = this.providerModelImportCandidates(db, state)
    const { groups, assistants, agents, promptImport } = this.definitionImportCandidates(db, state)
    return {
      preferenceCount: this.importablePreferences(db, state, true).length,
      providerModelCount: providers.length + models.length,
      definitionCount: groups.length + assistants.length + agents.length,
      promptCount: promptImport.prompts.length + promptImport.bindings.length,
      translationLanguageCount: translateLanguageService.listLanguageImportCandidatesTx(db, state).length
    }
  }

  public async resolvePreferenceSyncConflict(input: ResolvePreferenceSyncConflict): Promise<void> {
    const binding = this.sync?.binding
    if (!binding) throw new Error('Preference sync is not bound')
    const { key, version, choice } = input
    if (key === providerOrderSyncKey.value) {
      this.resolveProviderOrderConflict(binding, version, choice)
      return
    }
    const applied = application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const review = reviewPreferenceSyncConflict(state, key)
      const row = tx
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(and(eq(preferenceTable.scope, DefaultScope), eq(preferenceTable.key, key)))
        .get()
      const current = row ? row.value : DefaultPreferences.default[key]
      const currentValue = key === sidebarSyncKey.value ? readSidebarSyncOrder(current) : current
      if (review?.version !== version || !isEqual(review.local, currentValue)) {
        throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed preference has changed')
      }

      tx.insert(appStateTable)
        .values({
          key: `sync.preference-conflict-recovery.v1.${version}`,
          value: { binding, key, revision: state.revisions[key], local: review.local, remote: review.remote }
        })
        .onConflictDoNothing()
        .run()
      delete state.conflicts[key]
      if (choice === 'local') {
        enqueueSyncRecord(state, syncPreference.parse({ key, value: review.local }))
        writePreferenceSyncState(tx, state)
        return undefined
      }
      const value = review.key === sidebarSyncKey.value ? applySidebarSyncOrder(current, review.remote) : review.remote
      tx.insert(preferenceTable)
        .values({ scope: DefaultScope, key, value })
        .onConflictDoUpdate({ target: [preferenceTable.scope, preferenceTable.key], set: { value } })
        .run()
      writePreferenceSyncState(tx, state)
      return value
    })
    if (applied !== undefined) {
      const old = this.cache[key]
      Object.assign(this.cache, { [key]: applied })
      await this.notifyChange(key, applied, old)
    }
  }

  private resolveProviderOrderConflict(
    binding: string,
    version: string,
    choice: ResolvePreferenceSyncConflict['choice']
  ) {
    const key = providerOrderSyncKey.value
    const providers = getDataService('ProviderService')
    const result = application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const review = reviewPreferenceSyncConflict(state, key)
      if (review?.key !== key || review.version !== version) return { stale: true, changed: [] as string[] }

      const current = providers.listProviderSyncOrderTx(tx, state)
      const local = review.local.filter((id) => current.includes(id))
      const currentProjection = current.filter((id) => review.local.includes(id))
      const orderMatches = isEqual(local, currentProjection)
      const members = state.conflicts[key]?.providerMembers
      const currentIds = new Set(current)
      const membershipMatches = members
        ? members.length === current.length && members.every((id) => currentIds.has(id))
        : !current.some((id) => !review.local.includes(id)) &&
          !review.local.some((id) => !currentIds.has(id) && state.providers[`provider/${id}` as const] === 'removed')
      if (!orderMatches || !membershipMatches) {
        // Keep the refreshed review recoverable, but never apply the stale choice.
        refreshProviderOrderConflict(state, current)
        writePreferenceSyncState(tx, state)
        return { stale: true, changed: [] as string[] }
      }

      tx.insert(appStateTable)
        .values({
          key: `sync.preference-conflict-recovery.v1.${version}`,
          value: { binding, key, revision: state.revisions[key], local: review.local, remote: review.remote }
        })
        .onConflictDoNothing()
        .run()
      delete state.conflicts[key]
      state.providerOrder = choice === 'local' ? review.local : review.remote
      if (choice === 'local') enqueueSyncRecord(state, syncProviderOrder.parse({ key, value: state.providerOrder }))
      const changed = choice === 'remote' ? providers.applyProviderSyncOrderTx(tx, state) : []
      writePreferenceSyncState(tx, state)
      return { stale: false, changed }
    })
    if (result.stale)
      throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed Provider order has changed')
    providers.notifyProviderSyncOrder(result.changed)
  }

  public async compareAndSetSidebarShortcuts(expected: unknown, next: SidebarShortcutItem[], captureSync = true) {
    const current = this.get(sidebarSyncKey.value)
    if (!isEqual(current, expected)) return { applied: false as const, current }
    await this.setMultiple({ [sidebarSyncKey.value]: next }, captureSync)
    return { applied: true as const }
  }

  public enqueueLocalConfigurationImport(binding: string): void {
    const sync = this.sync
    if (sync?.binding !== binding) throw new Error('Preference sync binding changed')
    application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const { providers, models } = this.providerModelImportCandidates(tx, state)
      const providerService = getDataService('ProviderService')
      for (const candidate of providers) providerService.enqueueProviderImport(state, candidate)
      if (providers.length) providerService.enqueueInitialProviderOrderTx(tx, state)
      for (const model of models) {
        state.models[model.key] = 'importing'
        enqueueSyncRecord(state, model)
        getDataService('ModelService').enqueueModelImportSettingsTx(tx, state, model)
      }
      const { groups, assistants, agents, promptImport } = this.definitionImportCandidates(tx, state)
      for (const record of groups) {
        state.assistantGroups[record.key] = { status: 'importing', value: record.value }
        enqueueSyncRecord(state, record)
      }
      for (const record of assistants) {
        state.assistantDefinitions[record.key] = { status: 'importing', value: record.value }
        enqueueSyncRecord(state, record)
        sync.assistants.enqueueAssistantGenerationImportTx(tx, state, record)
      }
      for (const record of agents) {
        state.agentDefinitions[record.key] = { status: 'importing', value: record.value }
        enqueueSyncRecord(state, record)
      }
      sync.prompts.enqueuePromptImport(state, promptImport)
      const languages = translateLanguageService.listLanguageImportCandidatesTx(tx, state)
      for (const language of languages) {
        state.translateLanguages[language.key] = 'importing'
        enqueueSyncRecord(state, language)
      }
      const records = this.importablePreferences(tx, state, true)
      if (
        !records.length &&
        !providers.length &&
        !models.length &&
        !groups.length &&
        !assistants.length &&
        !agents.length &&
        !promptImport.prompts.length &&
        !promptImport.bindings.length &&
        !languages.length
      )
        return

      for (const record of records) {
        enqueueSyncRecord(state, record)
        delete state.unassociatedPreferences[record.key]
        const translation = translateSelectionKey.safeParse(record.key).data
        if (translation) delete state.localOnlyChoices[translation]
      }
      writePreferenceSyncState(tx, state)
    })
  }

  public keepBothSyncDefinitions(binding: string, kind: 'agent' | 'assistant', id: string, token: string): string {
    const services = this.sync
    if (services?.binding !== binding) throw new Error('Preference sync binding changed')
    const { agents, assistants, prompts } = services
    const result = application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const localId =
        kind === 'agent'
          ? agents.keepBothAgentDefinitionsTx(tx, state, id, token)
          : assistants.keepBothAssistantDefinitionsTx(tx, state, id, token)
      if (kind === 'assistant' && this.get('feature.quick_assistant.assistant_id') === id)
        retainLocalPreferenceChoice(state, 'feature.quick_assistant.assistant_id')
      const bindings = prompts.projectAliasedDefinitionBindingsTx(tx, state, kind, id)
      const reordered = prompts.applySyncedPromptOrdersTx(tx, state)
      writePreferenceSyncState(tx, state)
      return { localId, bindings: [...bindings, ...reordered.bindings], prompts: reordered.prompts }
    })
    const service = kind === 'agent' ? agents : assistants
    service.notifyReadModelChange([id, result.localId], 'membership')
    prompts.notifySyncedPromptsChanged(result.prompts)
    prompts.notifySyncedPromptBindingsChanged(result.bindings)
    return result.localId
  }

  public async applyPreferenceSyncPage(
    binding: string,
    after: number,
    checkpoint: string,
    changes: readonly PreferenceSyncChange[],
    voiceAvailability?: VoiceSyncAvailability,
    replayedBatch?: HeldPreferenceSyncBatchRef,
    recovery?: SyncErasureTransition
  ): Promise<void> {
    if (!this.sync || this.sync.binding !== binding) throw new Error('Preference sync binding changed')
    const { agents, assistants, groups, prompts } = this.sync
    const applied = application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      if (state.cursor !== after) throw new Error('Preference sync cursor changed')
      const erasureRoots = recovery ? applySyncErasureTransition(tx, state, recovery) : []
      const visible = [...erasureRoots, ...applyPreferenceSyncChanges(state, changes)]
      const preferences: Array<{ key: keyof PreferenceDefaultScopeType; value: unknown }> = []
      const providerIds: string[] = []
      const modelIds: string[] = []
      const agentIds: string[] = []
      const assistantIds: string[] = []
      const groupIds: string[] = []
      let removedGroup = false
      let receivedGroupOrder = false
      let receivedProviderOrder = false
      const promptIds: string[] = []
      const promptBindingIds: string[] = []
      const translateLanguageCodes: string[] = []
      const lifecycleEffects = createLifecycleDeletionEffects()
      const deferredBindingCount = Object.keys(state.deferredPromptBindings).length
      const deferredGroupCount = Object.keys(state.deferredAssistantGroups).length
      const deferredModelCount = Object.keys(state.deferredModels).length
      const deferredModelRestoreCount = Object.keys(state.deferredModelRestores).length
      const deferredPresetCount = Object.keys(state.deferredPresetModels).length
      // Detach before reading a same-page visibility change. Attach only after both definitions exist.
      for (const record of visible) {
        if (isPromptBindingSyncRecord(record) && record.value === null) {
          const id = prompts.applyPromptBindingSyncTx(tx, state, record)
          if (id) promptBindingIds.push(id)
        }
      }
      const modelSettings: SyncModelSetting[] = []
      const models = new Map<SyncModel['key'], SyncModel>()
      const presetModels = new Map<SyncPresetModel['key'], SyncPresetModel>()
      for (const record of visible) {
        if (isTranslateLanguageSyncRecord(record)) {
          const code = translateLanguageService.applyTranslateLanguageSyncTx(tx, state, record)
          if (code) translateLanguageCodes.push(code)
          continue
        }
        if (isGroupOrderSyncRecord(record)) {
          state.assistantGroupOrder = record.value
          receivedGroupOrder = true
          continue
        }
        if (isPromptOrderSyncRecord(record)) continue
        if (isGroupSyncRecord(record)) {
          const id = groups.applyGroupSyncTx(tx, state, record)
          if (id) {
            groupIds.push(id)
            removedGroup ||= record.value.deleted === true
          }
          continue
        }
        if (isPromptBindingSyncRecord(record)) {
          if (record.value !== null) state.deferredPromptBindings[record.key] = record
          continue
        }
        if (isPromptSyncRecord(record)) {
          const id = prompts.applyPromptSyncTx(tx, state, record)
          if (id) promptIds.push(id)
          continue
        }
        if (isPromptLifecycleSyncRecord(record)) {
          const id = prompts.applyPromptLifecycleSyncTx(tx, state, record)
          if (id) promptIds.push(id)
          continue
        }
        if (isAssistantSyncRecord(record)) {
          const id = assistants.applyAssistantSyncTx(tx, state, record)
          if (id) assistantIds.push(id)
          continue
        }
        if (isAssistantGenerationSyncRecord(record)) {
          assistants.applyAssistantGenerationSyncTx(tx, state, record)
          continue
        }
        if (isAgentSyncRecord(record)) {
          const agentId = agents.applyAgentSyncTx(tx, state, record)
          if (agentId) agentIds.push(agentId)
          continue
        }
        if (isProviderLifecycleSyncRecord(record)) {
          const providerId = getDataService('ProviderService').applyProviderLifecycleSyncTx(
            tx,
            state,
            record,
            lifecycleEffects
          )
          if (providerId) providerIds.push(providerId)
          continue
        }
        if (isProviderSyncRecord(record)) {
          const providerId = getDataService('ProviderService').applyProviderSyncTx(tx, state, record)
          if (providerId) providerIds.push(providerId)
          continue
        }
        if (isProviderSyncOrderRecord(record)) {
          state.providerOrder = record.value
          receivedProviderOrder = true
          continue
        }
        if (isProviderEndpointSyncRecord(record)) {
          const { providerId } = providerEndpointIdentity(record.key)
          if (
            state.providers[`provider/${providerId}`] !== 'removed' &&
            !state.deletedProviders[`provider/${providerId}`] &&
            !state.purgedProviders[`provider/${providerId}`] &&
            !state.purgeFollowUps[`provider/${providerId}`]
          ) {
            state.providerEndpointReviews[record.key] = { value: record.value, revision: state.revisions[record.key]! }
          }
          continue
        }
        if (isProviderSettingSyncRecord(record)) {
          const providerId = providerSettingId(record.key)
          if (
            state.providers[`provider/${providerId}`] !== 'removed' &&
            !state.deletedProviders[`provider/${providerId}`] &&
            !state.purgedProviders[`provider/${providerId}`] &&
            !state.purgeFollowUps[`provider/${providerId}`]
          ) {
            state.providerSettingReviews[record.key] = { record, revision: state.revisions[record.key]! }
          }
          continue
        }
        if (isModelLifecycleSyncRecord(record)) {
          if (record.action === 'restore') continue
          const modelId = getDataService('ModelService').applyModelLifecycleSyncTx(tx, state, record, lifecycleEffects)
          if (modelId) modelIds.push(modelId)
          continue
        }
        if (isModelSyncRecord(record)) {
          models.set(record.key, record)
          continue
        }
        if (isModelSettingSyncRecord(record)) {
          modelSettings.push(record)
          continue
        }
        if (isPresetModelSyncRecord(record)) {
          presetModels.set(record.key, record)
          continue
        }
        if (isSyncDefaultModel(record)) {
          state.deferredDefaults[record.key] = record
        } else if (isSyncPreferenceReference(record)) {
          state.deferredReferences[record.key] = record
        } else if (record.key === sidebarSyncKey.value) {
          const row = tx
            .select({ value: preferenceTable.value })
            .from(preferenceTable)
            .where(and(eq(preferenceTable.scope, DefaultScope), eq(preferenceTable.key, record.key)))
            .get()
          const current = row ? row.value : DefaultPreferences.default[record.key]
          preferences.push({ key: record.key, value: applySidebarSyncOrder(current, record.value) })
        } else if (isSyncComposerShortcuts(record)) {
          for (const key of composerPreferenceKeys) preferences.push({ key, value: record.value[key] })
        } else {
          preferences.push(record)
        }
      }
      const movedProviders =
        receivedProviderOrder ||
        changes.some(({ preference }) => isProviderSyncRecord(preference) || isProviderLifecycleSyncRecord(preference))
          ? getDataService('ProviderService').applyProviderSyncOrderTx(tx, state)
          : []
      for (const [key, restoreRevision] of Object.entries(state.deferredModelRestores) as [
        SyncModel['key'],
        number
      ][]) {
        if (!isDeferredModelRestoreReady(state, key)) continue
        const id = getDataService('ModelService').applyModelLifecycleSyncTx(
          tx,
          state,
          { key, action: 'restore', value: null, restoreRevision },
          lifecycleEffects
        )
        if (id) modelIds.push(id)
      }
      for (const model of Object.values(state.deferredModels)) {
        if (model && !models.has(model.key) && isDeferredModelReady(state, model)) {
          models.set(model.key, model)
        }
      }
      for (const model of models.values()) {
        const modelId = getDataService('ModelService').applyModelSyncTx(tx, state, model)
        if (modelId) modelIds.push(modelId)
      }
      for (const record of Object.values(state.deferredPresetModels)) {
        if (record && !state.conflicts[record.key] && !presetModels.has(record.key))
          presetModels.set(record.key, record)
      }
      const presetReviewIds: string[] = []
      for (const model of presetModels.values()) {
        const modelId = getDataService('ModelService').applyPresetModelSyncTx(tx, state, model)
        if (modelId) modelIds.push(modelId)
        if (!state.deferredPresetModels[model.key]) presetReviewIds.push(presetModelSyncId(model))
      }
      if (receivedGroupOrder || groupIds.length) groupIds.push(...groups.applySyncedGroupOrderTx(tx, state))
      assistantIds.push(...assistants.applyDeferredAssistantGroupsTx(tx, state))
      for (const record of Object.values(state.deferredPromptBindings)) {
        if (!record) continue
        const id = prompts.applyPromptBindingSyncTx(tx, state, record)
        if (id) promptBindingIds.push(id)
      }
      if (
        promptIds.length ||
        promptBindingIds.length ||
        changes.some(({ preference }) => isPromptOrderSyncRecord(preference))
      ) {
        const reordered = prompts.applySyncedPromptOrdersTx(tx, state)
        promptIds.push(...reordered.prompts)
        promptBindingIds.push(...reordered.bindings)
      }
      for (const record of Object.values(state.deferredDefaults)) {
        if (!record || state.conflicts[record.key]) continue
        const { key, value } = record
        const painting = key === 'feature.paintings.default_model_id'
        const modelService = getDataService('ModelService')
        if (typeof value === 'string' && !modelService.canApplyDefaultModelSyncTx(tx, state, value, painting)) continue
        if (value && typeof value === 'object' && !modelService.canApplyPresetDefaultModelSyncTx(tx, value, painting))
          continue
        const localValue = typeof value === 'string' ? getSyncModelLocalId(state, value) : (value?.id ?? null)
        preferences.push({ key, value: localValue })
        delete state.deferredDefaults[record.key]
      }
      for (const record of Object.values(state.deferredReferences)) {
        if (
          !record ||
          state.conflicts[record.key] ||
          !this.canResolveSyncReference(tx, state, record, voiceAvailability)
        )
          continue
        if (record.key === translateActionPairKey.value) {
          translateActionPreferenceKeys.forEach((key, index) => preferences.push({ key, value: record.value[index] }))
        } else if (record.key === 'feature.quick_assistant.assistant_id' && record.value) {
          preferences.push({ key: record.key, value: getSyncDefinitionLocalId(state, 'assistant', record.value) })
        } else if (record.key === 'feature.paintings.default_provider') {
          preferences.push({ key: record.key, value: getSyncProviderLocalId(state, record.value) })
        } else if (record.key === 'chat.context_settings.compress.model_id' && record.value) {
          preferences.push({ key: record.key, value: getSyncModelLocalId(state, record.value) })
        } else {
          preferences.push(record)
        }
        delete state.deferredReferences[record.key]
      }
      for (const { key, value } of preferences) {
        tx.insert(preferenceTable)
          .values({ scope: DefaultScope, key, value })
          .onConflictDoUpdate({ target: [preferenceTable.scope, preferenceTable.key], set: { value } })
          .run()
      }
      if (
        recovery ||
        changes.length > 0 ||
        preferences.length > 0 ||
        deferredBindingCount !== Object.keys(state.deferredPromptBindings).length ||
        deferredGroupCount !== Object.keys(state.deferredAssistantGroups).length ||
        deferredModelCount !== Object.keys(state.deferredModels).length ||
        deferredModelRestoreCount !== Object.keys(state.deferredModelRestores).length ||
        deferredPresetCount !== Object.keys(state.deferredPresetModels).length
      ) {
        if (!recovery) {
          if (!replayedBatch) {
            state.cursor += changes.length
            state.checkpoint = checkpoint
          } else {
            removeHeldPreferenceSyncBatch(tx, state, replayedBatch)
          }
        }
        for (const record of modelSettings) getDataService('ModelService').stageModelSettingReviewTx(tx, state, record)
        writePreferenceSyncState(tx, state)
      }
      const assistantReviewIds: string[] = []
      const agentReviewIds: string[] = []
      for (const { preference } of changes) {
        if (isAssistantSyncRecord(preference) && state.assistantDefinitions[preference.key]?.status === 'blocked')
          assistantReviewIds.push(
            getSyncDefinitionLocalId(state, 'assistant', preference.key.slice('assistant/'.length))
          )
        if (isAgentSyncRecord(preference) && state.agentDefinitions[preference.key]?.status === 'blocked')
          agentReviewIds.push(getSyncDefinitionLocalId(state, 'agent', preference.key.slice('agent/'.length)))
      }
      return {
        preferences,
        providerIds,
        movedProviders,
        modelIds,
        agentIds,
        assistantIds,
        assistantReviewIds,
        agentReviewIds,
        groupIds,
        removedGroup,
        promptIds,
        promptBindingIds,
        translateLanguageCodes,
        presetReviewIds,
        erasureRoots,
        providerAliases: state.providerAliases,
        lifecycleEffects
      }
    })
    notifyLifecycleDeletionEffects(applied.lifecycleEffects)
    const notifications = applied.preferences.map(({ key, value }) => {
      const old = this.cache[key]
      Object.assign(this.cache, { [key]: value })
      return { key, value, old }
    })
    if (applied.translateLanguageCodes.length) {
      notifyDataApiDataChange([
        { endpoint: '/translate/languages', kind: 'membership', entityIds: applied.translateLanguageCodes },
        { endpoint: '/translate/languages/:langCode', entityIds: applied.translateLanguageCodes }
      ])
    }
    if (applied.providerIds.length) {
      notifyDataApiDataChange([
        { endpoint: '/providers', kind: 'membership', entityIds: applied.providerIds },
        { endpoint: '/providers/:providerId', entityIds: applied.providerIds }
      ])
    }
    getDataService('ProviderService').notifyProviderSyncOrder(applied.movedProviders)
    const providerEndpointIds = new Set(applied.providerIds)
    const providerSettingIds = new Set(applied.providerIds)
    const providerConflictIds = new Set(applied.providerIds)
    const reviewedModelIds = new Set(applied.presetReviewIds)
    const identities = { providerAliases: applied.providerAliases }
    for (const preference of [...applied.erasureRoots, ...changes.map(({ preference }) => preference)]) {
      if (isProviderEndpointSyncRecord(preference)) {
        providerEndpointIds.add(getSyncProviderLocalId(identities, providerEndpointIdentity(preference.key).providerId))
      }
      if (isProviderSettingSyncRecord(preference))
        providerSettingIds.add(getSyncProviderLocalId(identities, providerSettingId(preference.key)))
      if (isProviderSyncRecord(preference) || isProviderLifecycleSyncRecord(preference))
        providerConflictIds.add(getSyncProviderLocalId(identities, preference.key.slice('provider/'.length)))
      if (isModelLifecycleSyncRecord(preference) || isModelSyncRecord(preference))
        reviewedModelIds.add(getSyncModelLocalId(identities, preference.key.slice('model/'.length)))
      if (isModelSettingSyncRecord(preference))
        reviewedModelIds.add(getSyncModelLocalId(identities, modelSettingId(preference.key)))
      if (isPresetModelSyncRecord(preference)) reviewedModelIds.add(presetModelSyncId(preference))
    }
    if (providerConflictIds.size) {
      notifyDataApiDataChange([
        { endpoint: '/providers/:providerId/sync-conflict', entityIds: [...providerConflictIds] }
      ])
    }
    if (providerEndpointIds.size) {
      notifyDataApiDataChange([
        { endpoint: '/providers/:providerId/endpoint-review', kind: 'projection', entityIds: [...providerEndpointIds] }
      ])
    }
    if (providerSettingIds.size) {
      notifyDataApiDataChange([
        { endpoint: '/providers/:providerId/settings-review', kind: 'projection', entityIds: [...providerSettingIds] }
      ])
    }
    if (applied.modelIds.length) {
      notifyDataApiDataChange([
        { endpoint: '/models', kind: 'membership', entityIds: applied.modelIds },
        { endpoint: '/models/:uniqueModelId*', entityIds: applied.modelIds }
      ])
    }
    if (reviewedModelIds.size) {
      notifyDataApiDataChange([{ endpoint: '/model-sync-conflicts/:uniqueModelId*', entityIds: [...reviewedModelIds] }])
    }
    agents.notifyReadModelChange(applied.agentIds, 'membership')
    agents.notifyReadModelChange(applied.agentReviewIds, 'projection')
    groups.notifySyncedGroupsChanged(applied.groupIds, applied.removedGroup)
    assistants.notifyReadModelChange(applied.assistantIds, 'membership')
    assistants.notifyReadModelChange(
      [
        ...applied.assistantReviewIds,
        ...changes.flatMap(({ preference }) =>
          isAssistantGenerationSyncRecord(preference) ? [assistantGenerationId(preference.key)] : []
        )
      ],
      'projection'
    )
    prompts.notifySyncedPromptsChanged(applied.promptIds)
    prompts.notifySyncedPromptBindingsChanged(applied.promptBindingIds)
    await Promise.all(notifications.map(({ key, value, old }) => this.notifyChange(key, value, old)))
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
   * Set multiple preferences at once
   * Updates both database and memory cache in a transaction, then broadcasts changes
   * Optimized to skip unchanged values and reduce database operations
   * @param updates Object containing preference key-value pairs to update
   * @returns Promise that resolves when all updates complete
   */
  public async setMultiple(updates: Partial<UnifiedPreferenceType>, captureSync = true): Promise<void> {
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
            const localModelReset =
              key === voiceLanguageKeys.recognition &&
              value === '' &&
              Object.hasOwn(updates, voiceSyncSettingKeys.recognitionModel)
            this.capturePreferenceWrite(tx, key, stored, captureSync && !localModelReset)
            changes.push([key, stored, oldRuntime])
          }
          if (captureSync && changes.some(([key]) => isComposerPreferenceKey(key))) {
            this.captureComposerShortcuts(tx)
          }
          if (captureSync && changes.some(([key]) => translateActionPreferenceKeys.some((part) => part === key))) {
            this.captureTranslateActionPair(tx)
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
