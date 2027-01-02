/**
 * Provider Service - handles provider CRUD operations
 *
 * Provides business logic for:
 * - Provider CRUD operations
 * - Row to Provider conversion
 */

import { createHash } from 'node:crypto'

import { and, asc, eq, inArray, isNotNull, isNull, type SQLWrapper } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { providerLogoFileRefTable } from '@data/db/schemas/fileRelations'
import { userModelTable } from '@data/db/schemas/userModel'
import type { InsertUserProviderRow, UserProviderRow } from '@data/db/schemas/userProvider'
import { type StoredEndpointConfigOverride, userProviderTable } from '@data/db/schemas/userProvider'
import { type SqliteErrorHandlers, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx, DbType } from '@data/db/types'
import {
  discardPendingModelReferences,
  discardProviderSettingsForPurge,
  enqueueSyncRecord,
  findFrozenSyncEdit,
  getSyncModelWireId,
  getSyncProviderLocalId,
  getSyncProviderWireId,
  isDeferredModelReady,
  isDeferredModelRestoreReady,
  isProviderEndpointSyncRecord,
  isModelLifecycleSyncRecord,
  isProviderLifecycleSyncRecord,
  isProviderSettingSyncRecord,
  isProviderSyncRecord,
  isSyncEntityTracked,
  portableProviderUrl,
  type PreferenceSyncState,
  readPreferenceSyncState,
  removeProviderFromPendingOrder,
  type SyncProvider,
  type SyncModel,
  type SyncProviderLifecycle,
  syncProviderEndpoint,
  syncProviderLifecycle,
  syncProviderOrder,
  syncProviderSetting,
  syncProvider,
  writePreferenceSyncState
} from '@data/preferenceSyncState'
import { getDataService, registerDataService } from '@data/services/dataServiceRegistry'
import {
  clearDeletedLocalAgentModelsTx,
  clearDeletedModelReferencesTx,
  createModelDeletionReferenceChanges,
  getUserDefaultModelIds,
  assertModelsNotUsedByKnowledgeBasesTx,
  createLifecycleDeletionEffects,
  type LifecycleDeletionEffects,
  notifyLifecycleDeletionEffects,
  notifyModelsDeleted,
  selectSessionsUsingModelsTx
} from '@data/services/modelDeletionEffects'
import { pinService } from '@data/services/PinService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import type { ProviderDisplayMetadata, ReasoningProviderContext } from '@data/services/ProviderRegistryService'
import { applyMoves, insertManyWithOrderKey, insertWithOrderKey } from '@data/services/utils/orderKey'
import {
  clearSingleFileRefTx,
  getSingleFileRefId,
  type LogoBindInput,
  reconcileLogoSlotTx
} from '@data/services/utils/singleFileRef'
import { maskSecret } from '@data/vault/vaultMask'
import {
  type TransformVaultCredentials,
  mapRecord,
  authReference,
  authSchema,
  makeStoredAuthConfig,
  projectAuthConfig
} from '@data/vault/vaultMigration'
import { loggerService } from '@logger'
import { DataApiError, DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import type { OrderBatchRequest, OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type {
  ApplyProviderEndpointReviewDto,
  ApplyProviderSettingReviewDto,
  CreateProviderDto,
  DeleteProviderQuery,
  ListProvidersQuery,
  ProviderEndpointReview,
  ProviderSettingReview,
  ProviderSyncConflict,
  ProviderSyncConflictField,
  ProviderSyncSetting,
  ResolveProviderSyncConflictDto,
  RestoreProviderDto,
  UpdateProviderDto
} from '@shared/data/api/schemas/providers'
import { mergeProviderOrder, providerOrderSyncKey } from '@shared/data/preference/providerOrderSync'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import type { FileEntryId } from '@shared/data/types/file'
import { ENDPOINT_TYPE, type EndpointType, objectValues } from '@shared/data/types/model'
import type {
  ApiKeyEntry,
  AuthConfig,
  AuthType,
  EndpointConfigOverride,
  Provider,
  ProviderSettings
} from '@shared/data/types/provider'
import { DEFAULT_PROVIDER_SETTINGS } from '@shared/data/types/provider'
import { ProviderBillingSchema } from '@shared/data/types/providerBilling'
import { maskApiKey } from '@shared/utils/api'
import { resolveEndpointDialect } from '@shared/utils/provider'
import { getProviderHostTopology } from '@shared/utils/providerTopology'
import { isSensitiveKey } from '@shared/utils/redaction'
import { isHttpUrl } from '@shared/utils/url'
import { providerApiKey, providerAuthConfig, providerHeader } from '@shared/utils/vault'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'
import { isVaultRef } from '@shared/utils/vault'

import { isRetiredProvider } from '../retiredProviders'
import { timestampToISOOrUndefined } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:ProviderService')
const endpointTypes = objectValues(ENDPOINT_TYPE)
const syncSettings = ['default-endpoint', 'enabled'] as const

function hasLocalConnectionCredentials(row: UserProviderRow): boolean {
  return Boolean(
    row.apiKeys?.length ||
    (row.authConfig && row.authConfig.type !== 'api-key') ||
    row.providerSettings?.isAuthed ||
    Object.keys(row.providerSettings?.extraHeaders ?? {}).length
  )
}

function applyJsonMergePatch(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch

  const result: Record<string, unknown> =
    target !== null && typeof target === 'object' && !Array.isArray(target)
      ? { ...(target as Record<string, unknown>) }
      : {}

  for (const [key, value] of Object.entries(patch)) {
    if (value == null) {
      delete result[key]
    } else {
      result[key] = applyJsonMergePatch(result[key], value)
    }
  }
  return result
}

type NewUserProviderInput = Omit<InsertUserProviderRow, 'orderKey'>
export const providerAvailabilityColumns = {
  providerId: userProviderTable.providerId,
  presetProviderId: userProviderTable.presetProviderId,
  deletedAt: userProviderTable.deletedAt,
  deletedRevision: userProviderTable.deletedRevision,
  needsRebind: userProviderTable.needsRebind
}

type ProviderIdentity = Pick<UserProviderRow, keyof typeof providerAvailabilityColumns>

export function isProviderIdentityAvailable(row: ProviderIdentity): boolean {
  return row.deletedAt == null && !isRetiredProvider(row.providerId, row.presetProviderId)
}

export function isProviderCallable(row: ProviderIdentity): boolean {
  return isProviderIdentityAvailable(row) && !row.needsRebind
}

function getAvailableProviderMetadata(row: ProviderIdentity): ProviderDisplayMetadata | null {
  if (!isProviderIdentityAvailable(row)) return null
  return getDataService('ProviderRegistryService').getProviderDisplayMetadata(row.providerId, row.presetProviderId)
}

function rowToReasoningProviderContext(
  row: Pick<UserProviderRow, 'providerId' | 'presetProviderId' | 'endpointConfigs' | 'defaultChatEndpoint'>,
  metadata: ProviderDisplayMetadata
): ReasoningProviderContext {
  const providerRegistryService = getDataService('ProviderRegistryService')

  return {
    id: row.providerId,
    presetProviderId: row.presetProviderId,
    endpointConfigs:
      providerRegistryService.mergeEndpointConfigs(row.endpointConfigs, row.providerId, row.presetProviderId) ??
      undefined,
    defaultChatEndpoint: row.defaultChatEndpoint ?? metadata.defaultChatEndpoint
  }
}

/**
 * Internal update input. `logo` is NOT part of the PATCH DTO (logo edits go
 * through the `provider.set_logo` IpcApi command); the command orchestrator
 * passes a `LogoBindInput` here after creating the `file_entry`.
 */
export type UpdateProviderInput = UpdateProviderDto & { logo?: LogoBindInput }

/** Safe identity snapshot for the API key selected for one provider request. */
export interface ProviderApiKeySnapshot {
  id: string
  label?: string
  masked: string
}

/**
 * Non-secret result of ProviderService's API-key selection.
 *
 * ProviderService owns stored-key selection only. Provider SDK configuration
 * owns the final serving-credential receipt because a builder may replace this
 * selection with OAuth, IAM, or another provider-level credential.
 */
export type ProviderApiKeySelection =
  | ({ attribution: 'explicit' | 'matched' } & ProviderApiKeySnapshot)
  | { attribution: 'unknown' }

/** The selected API-key value and its safe identity, resolved atomically. */
export interface ResolvedProviderApiKey {
  value: string
  apiKeySelection: ProviderApiKeySelection
}

/**
 * Persisted credential receipts must never retain a raw short key, even
 * though the transient display helper intentionally leaves it recognizable.
 */
function maskApiKeyForSnapshot(key: string): string {
  const masked = maskApiKey(key)
  return masked === key ? '****' : masked
}

function assertManagedCherryProviderPatchAllowed(providerId: string, dto: UpdateProviderDto): void {
  if (!isManagedCherryProviderId(providerId) || Object.keys(dto).length === 0) {
    return
  }

  assertManagedCherryProviderMutationAllowed(providerId, `update provider ${providerId}`)
}

function assertManagedCherryProviderMutationAllowed(providerId: string, operation: string): void {
  if (!isManagedCherryProviderId(providerId)) {
    return
  }

  throw DataApiErrorFactory.invalidOperation(operation, 'managed Cherry provider cannot be modified')
}

function assertProviderAvailable<T extends ProviderIdentity>(
  row: T | null | undefined,
  providerId: string
): asserts row is T {
  if (!row || !isProviderIdentityAvailable(row)) {
    throw DataApiErrorFactory.notFound('Provider', providerId)
  }
}

function assertProviderCallable<T extends ProviderIdentity>(
  row: T | null | undefined,
  providerId: string
): asserts row is T {
  if (!row || !isProviderCallable(row)) {
    throw DataApiErrorFactory.notFound('Provider', providerId)
  }
}

function normalizeApiKeyEntry(entry: ApiKeyEntry): ApiKeyEntry {
  const key = entry.key.trim()
  if (!key) {
    throw DataApiErrorFactory.validation({ key: ['API key cannot be empty'] })
  }

  return {
    id: entry.id,
    key,
    ...(entry.label ? { label: entry.label } : {}),
    isEnabled: entry.isEnabled
  }
}

/**
 * Read a row's stored API keys as an array.
 *
 * The column is a JSON text column typed as `ApiKeyEntry[]`, but nothing validates the parsed
 * value at runtime. A row written by external tooling can hold an object or a scalar, which
 * `?? []` lets through. Treat any non-array as "no keys" and log the provider id so one bad
 * row cannot take down the whole provider list.
 */
function readStoredApiKeys(row: Pick<UserProviderRow, 'providerId' | 'apiKeys'>): ApiKeyEntry[] {
  if (Array.isArray(row.apiKeys)) return row.apiKeys
  if (row.apiKeys != null) {
    logger.warn('Ignoring malformed stored apiKeys (expected an array)', {
      providerId: row.providerId,
      type: typeof row.apiKeys
    })
  }
  return []
}

function normalizeApiKeyEntries(apiKeys: ApiKeyEntry[]): ApiKeyEntry[] {
  const seenKeys = new Set<string>()
  const seenIds = new Set<string>()
  return apiKeys.map((entry) => {
    const normalized = normalizeApiKeyEntry(entry)
    if (seenKeys.has(normalized.key)) {
      throw DataApiErrorFactory.conflict('API key already exists', 'API key')
    }
    if (seenIds.has(normalized.id)) {
      throw DataApiErrorFactory.conflict('API key id already exists', 'API key')
    }
    seenKeys.add(normalized.key)
    seenIds.add(normalized.id)
    return normalized
  })
}

function runtimeApiKeys(tx: DbOrTx, row: UserProviderRow): ApiKeyEntry[] {
  const vault = application.getExisting('VaultService')
  if (vault && !vault.canAccessSecrets) vault.assertWritable()
  return readStoredApiKeys(row).map((entry) => ({
    ...entry,
    key: application.get('VaultService').getSecretTx(tx, providerApiKey(row.providerId, entry.id), entry.key)
  }))
}

function storeProviderKeys(tx: DbOrTx, providerId: string, entries: ApiKeyEntry[], previous: ApiKeyEntry[] = []) {
  const prior = new Map(previous.map((entry) => [entry.id, entry.key]))
  const previousById = new Map(previous.map((entry) => [entry.id, entry]))
  // Resolve each retained stored credential once, before any vault write: setSecretTx overwrites the
  // same vault path, so reading it afterwards would return the replacement, and resolving it in each
  // phase would decrypt the same secret several times per save. Entries this write removes are never
  // resolved at all.
  const keptIds = new Set(entries.map((entry) => entry.id))
  // The raw stored value as well as its plaintext: a caller echoing a row hands back the vault
  // reference, and comparing that against the decrypted value would read as a replacement.
  const rawById = new Map(previous.map((entry) => [entry.id, entry.key]))
  const previousPlaintext = new Map<string, string>()
  for (const entry of previous) {
    if (!keptIds.has(entry.id)) continue
    previousPlaintext.set(
      entry.id,
      application.get('VaultService').getSecretTx(tx, providerApiKey(providerId, entry.id), entry.key)
    )
  }
  const normalized = normalizeApiKeyEntries(
    entries.map((entry) => {
      return {
        ...entry,
        key: (() => {
          const current = previousPlaintext.get(entry.id)
          const input = entry.key.trim()
          if (
            current &&
            (!input ||
              input === current ||
              input === rawById.get(entry.id) ||
              input ===
                maskSecret(
                  current,
                  application.get('VaultService').getMaskedHintTx(tx, providerApiKey(providerId, entry.id))
                ))
          ) {
            return current
          }
          return input
        })()
      }
    })
  )
  const result = normalized.map((entry) => {
    const path = providerApiKey(providerId, entry.id)
    const old = prior.get(entry.id)
    prior.delete(entry.id)
    const key =
      old && isVaultRef(old) && entry.key === previousPlaintext.get(entry.id)
        ? old
        : application.get('VaultService').setSecretTx(tx, path, entry.key, old)
    // The revision names the credential, so only the stored row decides it: a caller echoes the
    // entry it read (revision included), and trusting that echo would keep a replaced key's
    // identity, letting evidence for the old credential read as current. Compare the resolved
    // values, which is what "same credential" means once vault references are in play.
    const stored = previousById.get(entry.id)
    const keepsCredential = Boolean(stored) && previousPlaintext.get(entry.id) === entry.key
    const revision = keepsCredential ? stored?.revision : uuidv4()
    return { ...entry, key: key!, ...(revision ? { revision } : {}) }
  })
  for (const [id, value] of prior) {
    if (isVaultRef(value)) application.get('VaultService').deleteSecretTx(tx, providerApiKey(providerId, id))
  }
  return result
}

function readProviderAuth(tx: DbOrTx, providerId: string, auth: AuthConfig | null): AuthConfig | null {
  const ref = authReference(auth)
  if (auth && authSchema(auth) && !ref) application.getExisting('VaultService')?.assertWritable()
  return ref
    ? (JSON.parse(application.get('VaultService').getSecretTx(tx, providerAuthConfig(providerId), ref)) as AuthConfig)
    : auth
}

function containsVaultPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return isVaultRef(value) || value.startsWith(MASKED_VAULT_SECRET)
  if (typeof value === 'object' && value !== null) return Object.values(value).some(containsVaultPlaceholder)
  return false
}

function storeProviderAuth(
  tx: DbOrTx,
  providerId: string,
  auth: AuthConfig | null,
  previous: AuthConfig | null = null,
  clearAuthCredentials = false
) {
  const priorRef = authReference(previous)
  if (authReference(auth)) throw DataApiErrorFactory.validation({ authConfig: ['Stored references are not accepted'] })
  if (
    !clearAuthCredentials &&
    auth?.type === 'iam-aws' &&
    previous?.type === 'iam-aws' &&
    (priorRef || authSchema(previous))
  ) {
    const current = readProviderAuth(tx, providerId, previous)
    if (current?.type === 'iam-aws')
      auth = {
        ...auth,
        accessKeyId:
          auth.accessKeyId === undefined || auth.accessKeyId === '' || auth.accessKeyId === MASKED_VAULT_SECRET
            ? current.accessKeyId
            : auth.accessKeyId,
        secretAccessKey:
          auth.secretAccessKey === undefined ||
          auth.secretAccessKey === '' ||
          auth.secretAccessKey === MASKED_VAULT_SECRET
            ? current.secretAccessKey
            : auth.secretAccessKey
      }
  }
  if (
    !clearAuthCredentials &&
    auth?.type === 'iam-gcp' &&
    previous?.type === 'iam-gcp' &&
    (priorRef || authSchema(previous))
  ) {
    const current = readProviderAuth(tx, providerId, previous)
    if (current?.type === 'iam-gcp') auth = { ...auth, credentials: { ...current.credentials, ...auth.credentials } }
  }
  const schema = auth && authSchema(auth)
  if (auth && schema) {
    if (containsVaultPlaceholder(auth))
      throw DataApiErrorFactory.validation({
        authConfig: ['A stored credential cannot be copied from a reference or mask']
      })
    const ref = application
      .get('VaultService')
      .setSecretTx(tx, providerAuthConfig(providerId, schema), JSON.stringify(auth), priorRef)
    return isVaultRef(ref) ? makeStoredAuthConfig(auth, ref) : auth
  }
  if (priorRef) application.get('VaultService').deleteSecretTx(tx, providerAuthConfig(providerId))
  return auth
}

function mapProviderHeaders(
  providerId: string,
  settings: ProviderSettings | null,
  visit: (path: string[], value: string) => string
): ProviderSettings | null {
  if (!settings?.extraHeaders) return settings
  return {
    ...settings,
    extraHeaders: Object.fromEntries(
      Object.entries(settings.extraHeaders).map(([name, value]) => [
        name,
        isSensitiveKey(name) && typeof value === 'string' ? visit([providerId, 'headers', name], value) : value
      ])
    )
  }
}

function storeProviderSettings(
  tx: DbOrTx,
  id: string,
  settings: ProviderSettings | null,
  previous: ProviderSettings | null = null
) {
  const old = previous?.extraHeaders ?? {}
  const stored = mapProviderHeaders(
    id,
    settings,
    (path, value) =>
      application.get('VaultService').setSecretTx(tx, providerHeader(id, path[2]), value, old[path[2]]) ?? ''
  )
  for (const [key, value] of Object.entries(old)) {
    if (isVaultRef(value) && !Object.hasOwn(stored?.extraHeaders ?? {}, key)) {
      application.get('VaultService').deleteSecretTx(tx, providerHeader(id, key))
    }
  }
  return stored
}

function toResolvedProviderApiKey(
  value: string,
  attribution: 'explicit' | 'matched',
  entry: ApiKeyEntry
): ResolvedProviderApiKey {
  return {
    value,
    apiKeySelection: {
      attribution,
      id: entry.id,
      ...(entry.label ? { label: entry.label } : {}),
      masked: maskApiKeyForSnapshot(entry.key)
    }
  }
}

function unknownCredential(value: string): ResolvedProviderApiKey {
  return {
    value,
    apiKeySelection: { attribution: 'unknown' }
  }
}

/**
 * Project write-DTO endpoint configs down to the persisted override shape.
 * Registry-owned fields never reach the row: `adapterFamily` survives only for
 * custom (preset-less) providers, where it is a legacy relay routing hint
 * (new-api/gateway) that endpoint-type inference cannot reproduce. Everything
 * else resolves from the registry at read time (#17096).
 */
function projectEndpointConfigOverrides(
  configs: Partial<Record<EndpointType, EndpointConfigOverride>> | null | undefined,
  providerId: string,
  presetProviderId: string | null,
  storedConfigs?: Partial<Record<EndpointType, StoredEndpointConfigOverride>> | null
): Partial<Record<EndpointType, StoredEndpointConfigOverride>> | null {
  if (!configs || Object.keys(configs).length === 0) return null

  // Registry baseline for delta reduction. Renderer PATCHes echo the merged
  // runtime snapshot, so without this every settings edit would re-freeze
  // registry baseUrls into the row and defeat the delta.
  const presetConfigs = getDataService('ProviderRegistryService').getProviderPreset(
    providerId,
    ['endpointConfigs'],
    presetProviderId
  ).endpointConfigs

  const result: Partial<Record<EndpointType, StoredEndpointConfigOverride>> = {}
  for (const [key, config] of Object.entries(configs)) {
    if (!config) continue
    const ep = key as EndpointType
    const presetConfig = presetConfigs?.[ep]
    const override: StoredEndpointConfigOverride = {}
    if (config.baseUrl !== undefined && config.baseUrl !== presetConfig?.baseUrl) override.baseUrl = config.baseUrl
    // Same delta rule per dialect key: a value equal to the registry's is not an override.
    const baselineDialect = resolveEndpointDialect({ endpointConfigs: presetConfigs ?? undefined }, ep)
    const dialect = Object.fromEntries(
      Object.entries(config.dialect ?? {}).filter(
        ([flag, value]) => value !== undefined && value !== baselineDialect[flag as keyof typeof baselineDialect]
      )
    )
    if (Object.keys(dialect).length > 0) override.dialect = dialect
    if (presetProviderId === null && storedConfigs?.[ep]?.adapterFamily !== undefined) {
      override.adapterFamily = storedConfigs[ep].adapterFamily
    }
    // Drop entries fully covered by the registry; keep empty entries for
    // endpoints the registry doesn't declare — key presence marks a
    // user-configured endpoint and feeds the read-time key union.
    if (Object.keys(override).length === 0 && presetConfig) continue
    result[ep] = override
  }
  return Object.keys(result).length > 0 ? result : null
}

/**
 * Convert database row to Provider entity
 */
function rowToRuntimeProvider(
  row: UserProviderRow,
  metadata?: ProviderDisplayMetadata,
  preloadedLogoFileId?: FileEntryId | null,
  db: DbOrTx = application.get('DbService').getDb(),
  runtime = false
): Provider {
  const providerRegistryService = getDataService('ProviderRegistryService')
  const presetMetadata =
    metadata ?? providerRegistryService.getProviderDisplayMetadata(row.providerId, row.presetProviderId)

  // Process API keys (strip actual key values for security)
  // oxlint-disable-next-line no-unused-vars
  const apiKeys = readStoredApiKeys(row).map(({ key: _key, ...rest }) => rest)

  // Determine auth type
  let authType: AuthType = 'api-key'
  if (row.authConfig?.type) {
    authType = row.authConfig.type
  }

  // Merge settings
  const settings: ProviderSettings = {
    ...DEFAULT_PROVIDER_SETTINGS,
    ...mapProviderHeaders(row.providerId, row.providerSettings, (path, value) =>
      runtime
        ? application.get('VaultService').getSecretTx(db, providerHeader(row.providerId, path[2]), value)
        : maskSecret(
            value,
            application.get('VaultService').getMaskedHintTx(db, providerHeader(row.providerId, path[2]))
          )
    )
  }

  // An uploaded logo's file id lives in the ref table (single source of truth);
  // resolve it main-side so the renderer never reconstructs a disk path. Empty
  // slot → no lookup. A present id is never dangling (the ref row's
  // `file_entry_id` FK is `on delete cascade`), so letting `getUrl` throw
  // surfaces a real invariant break instead of swallowing it.
  const logoFileId =
    preloadedLogoFileId !== undefined
      ? preloadedLogoFileId
      : getSingleFileRefId(providerLogoFileRefTable, row.providerId)

  return {
    id: row.providerId,
    presetProviderId: row.presetProviderId ?? undefined,
    name: row.name,
    // Preset icon key stays on `logo`, an uploaded one on `logoSrc` — mutually exclusive.
    logo: row.logoKey ?? undefined,
    logoSrc: logoFileId ? application.get('FileManager').getUrl(logoFileId) : undefined,
    description: presetMetadata.description,
    websites: presetMetadata.websites,
    availableInEditions: presetMetadata.availableInEditions,
    // Registry-owned connection facts (adapterFamily, modelsApiUrls, the
    // endpoint-type key set) resolve from the CURRENT registry at read time
    // (#17096 — the seeder is insert-only, so the row alone goes stale);
    // the row contributes user-owned baseUrl and dialect overrides. Legacy
    // registry-only fields such as `reasoningFormatType` are stripped first.
    endpointConfigs:
      providerRegistryService.mergeEndpointConfigs(row.endpointConfigs, row.providerId, row.presetProviderId) ??
      undefined,
    defaultChatEndpoint: row.defaultChatEndpoint ?? presetMetadata.defaultChatEndpoint,
    modelListSource: presetMetadata.modelListSource,
    supplementModelsFromRegistry: presetMetadata.supplementModelsFromRegistry,
    authMethods: presetMetadata.authMethods,
    authOptional: presetMetadata.authOptional,
    serverTools: presetMetadata.serverTools ?? [],
    ...(presetMetadata.reportedCostCurrency ? { reportedCostCurrency: presetMetadata.reportedCostCurrency } : {}),
    reportsActualCost: presetMetadata.reportsActualCost ?? false,
    fastMode: presetMetadata.fastMode,
    apiKeys,
    authType,
    settings,
    isEnabled: row.isEnabled && !row.needsRebind,
    ...(row.deletedAt != null ? { deletedAt: timestampToISOOrUndefined(row.deletedAt) } : {}),
    ...(row.deletedRevision != null ? { deletedRevision: row.deletedRevision } : {}),
    ...(row.needsRebind ? { needsRebind: true } : {})
  }
}

/** Internal cache key holding the rotation pointer (id of the key last handed out). */
function rotationCacheKey(providerId: string): string {
  return `settings.provider.${providerId}.last_used_key_id`
}

class ProviderService {
  transformVaultCredentialsTx(tx: DbOrTx, transform: TransformVaultCredentials) {
    for (const row of tx.select().from(userProviderTable).all()) {
      const field = transform('providers', [row.providerId])
      const apiKeys = Array.isArray(row.apiKeys)
        ? row.apiKeys.map((entry) => ({
            ...entry,
            key: field(['api-keys', entry.id], 'provider.api-key', entry.key)
          }))
        : row.apiKeys
      let authConfig = row.authConfig
      const savedRef = authReference(authConfig)
      const schema = authConfig && authSchema(authConfig)
      if (authConfig && (savedRef || schema)) {
        const value = savedRef ?? JSON.stringify(authConfig)
        const transformed = field(['auth-config'], schema || 'provider.auth-config', value)
        if (transformed !== value)
          authConfig = savedRef
            ? (JSON.parse(transformed) as AuthConfig)
            : makeStoredAuthConfig(authConfig, transformed)
      }
      const providerSettings = row.providerSettings?.extraHeaders
        ? {
            ...row.providerSettings,
            extraHeaders:
              mapRecord(row.providerSettings.extraHeaders, (key, value) =>
                isSensitiveKey(key) ? field(['headers', key], 'provider.header', value) : value
              ) ?? undefined
          }
        : row.providerSettings
      if (
        JSON.stringify([apiKeys, authConfig, providerSettings]) !==
        JSON.stringify([row.apiKeys, row.authConfig, row.providerSettings])
      ) {
        tx.update(userProviderTable)
          .set({ apiKeys, authConfig, providerSettings })
          .where(eq(userProviderTable.providerId, row.providerId))
          .run()
      }
    }
  }

  private syncBinding?: string

  bindProviderSync(binding: string): () => void {
    if (this.syncBinding) throw new Error('Provider sync is already bound')
    this.syncBinding = binding
    return () => {
      this.syncBinding = undefined
    }
  }

  private clearProviderNeedsRebindTx(tx: DbOrTx, providerId: string): void {
    if (!this.syncBinding) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const wireId = getSyncProviderWireId(state, providerId)
    if (!wireId) return
    const key = `provider/${wireId}` as const
    if (!state.needsRebindProviders[key]) return
    delete state.needsRebindProviders[key]
    writePreferenceSyncState(tx, state)
  }

  private enqueueProviderSyncTx(
    tx: DbOrTx,
    row: UserProviderRow,
    previous?: Pick<UserProviderRow, 'name' | 'endpointConfigs' | 'defaultChatEndpoint' | 'isEnabled'>
  ): void {
    if (!this.syncBinding || row.presetProviderId !== null || row.deletedAt != null) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const wireId = getSyncProviderWireId(state, row.providerId)
    if (!wireId) return
    const parsed = syncProvider.safeParse({ key: `provider/${wireId}`, value: { name: row.name } })
    if (!parsed.success) return

    const provider = parsed.data
    const membership = state.providers[provider.key]
    if (
      state.heldProviders[provider.key] ||
      state.purgedProviders[provider.key] ||
      state.deletedProviders[provider.key] ||
      membership === 'removed' ||
      (previous && !isSyncEntityTracked(membership))
    )
      return
    state.providers[provider.key] ??= 'linked'
    this.enqueueProviderRecords(state, provider, row, previous)
    writePreferenceSyncState(tx, state)
  }

  listProviderImportCandidatesTx(tx: DbOrTx, state: PreferenceSyncState) {
    return tx
      .select()
      .from(userProviderTable)
      .where(and(isNull(userProviderTable.presetProviderId), isNull(userProviderTable.deletedAt)))
      .all()
      .flatMap((row) => {
        const wireId = getSyncProviderWireId(state, row.providerId)
        if (!wireId) return []
        const key = `provider/${wireId}` as const
        if (
          state.providers[key] ||
          state.heldProviders[key] ||
          state.revisions[key] ||
          state.purgedProviders[key] ||
          state.deletedProviders[key]
        )
          return []
        const parsed = syncProvider.safeParse({ key, value: { name: row.name } })
        return parsed.success ? [{ row, record: parsed.data }] : []
      })
  }

  enqueueProviderImport(state: PreferenceSyncState, candidate: { row: UserProviderRow; record: SyncProvider }): void {
    const { row, record } = candidate
    state.providers[record.key] = 'importing'
    this.enqueueProviderRecords(state, record, row)
  }

  private enqueueProviderRecords(
    state: PreferenceSyncState,
    provider: SyncProvider,
    row: UserProviderRow,
    previous?: Pick<UserProviderRow, 'name' | 'endpointConfigs' | 'defaultChatEndpoint' | 'isEnabled'>
  ): void {
    const wireId = provider.key.slice('provider/'.length)
    if (previous?.name !== row.name) enqueueSyncRecord(state, provider)
    if ((previous?.defaultChatEndpoint ?? null) !== row.defaultChatEndpoint) {
      enqueueSyncRecord(
        state,
        syncProviderSetting.parse({
          key: `provider_setting/${wireId}/default-endpoint`,
          value: row.defaultChatEndpoint
        })
      )
    }
    if (
      previous ? previous.isEnabled !== row.isEnabled : state.providers[provider.key] === 'importing' && row.isEnabled
    ) {
      enqueueSyncRecord(
        state,
        syncProviderSetting.parse({
          key: `provider_setting/${wireId}/enabled`,
          value: row.isEnabled
        })
      )
    }
    for (const endpoint of endpointTypes) {
      const old = previous?.endpointConfigs?.[endpoint]?.baseUrl || null
      const value = row.endpointConfigs?.[endpoint]?.baseUrl || null
      if (old === value) continue
      const key = `provider_endpoint/${wireId}/${endpoint}` as const
      const record = syncProviderEndpoint.safeParse({ key, value })
      if (record.success && (value !== null || portableProviderUrl.safeParse(old).success)) {
        enqueueSyncRecord(state, record.data)
      } else if (value !== null) {
        delete state.pending[key]
      }
    }
  }

  listEndpointReviews(providerId: string): ProviderEndpointReview[] {
    if (!this.syncBinding) return []
    const db = application.get('DbService').getDb()
    const state = readPreferenceSyncState(db, this.syncBinding)
    const row = this.getLinkedCustomProvider(db, state, providerId)
    if (!row) return []
    return endpointTypes.flatMap((endpoint) => this.endpointReview(state, row, endpoint) ?? [])
  }

  canPublishProviderSettingsTx(tx: DbOrTx, state: PreferenceSyncState, wireId: string): boolean {
    const key = `provider/${wireId}` as const
    return (
      !state.deletedProviders[key] &&
      !state.purgedProviders[key] &&
      Boolean(this.getLinkedCustomProvider(tx, state, getSyncProviderLocalId(state, wireId)))
    )
  }

  private getLinkedCustomProvider(tx: DbOrTx, state: PreferenceSyncState, providerId: string) {
    const wireId = getSyncProviderWireId(state, providerId)
    if (!wireId || state.providers[`provider/${wireId}`] !== 'linked') return
    const row = tx.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
    return row?.presetProviderId === null && row.deletedAt == null ? row : undefined
  }

  private endpointReview(state: PreferenceSyncState, row: UserProviderRow, endpoint: EndpointType) {
    const wireId = getSyncProviderWireId(state, row.providerId)
    if (!wireId) return
    const key = `provider_endpoint/${wireId}/${endpoint}` as const
    const revision = state.revisions[key]
    if (!revision || state.pending[key] || state.frozen?.preference.key === key) return
    const conflict = state.conflicts[key]?.remote
    const candidate = state.providerEndpointReviews[key]
    const value =
      conflict && isProviderEndpointSyncRecord(conflict)
        ? conflict.value
        : candidate?.revision === revision
          ? candidate.value
          : undefined
    const current = row.endpointConfigs?.[endpoint]?.baseUrl || null
    if (value === undefined || current === value) return
    return {
      endpoint,
      baseUrl: value,
      revision,
      localUpdatedAt: row.updatedAt,
      canApply:
        !hasLocalConnectionCredentials(row) && (current === null || portableProviderUrl.safeParse(current).success)
    } satisfies ProviderEndpointReview
  }

  applyEndpointReview(providerId: string, dto: ApplyProviderEndpointReviewDto): void {
    const binding = this.syncBinding
    if (!binding) throw DataApiErrorFactory.notFound('Provider endpoint review', providerId)
    application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const wireId = getSyncProviderWireId(state, providerId)
      const row = this.getLinkedCustomProvider(tx, state, providerId)
      if (!row || !wireId) throw DataApiErrorFactory.notFound('Provider endpoint review', providerId)
      const review = this.endpointReview(state, row, dto.endpoint)
      if (!review?.canApply || review.revision !== dto.revision || review.localUpdatedAt !== dto.localUpdatedAt)
        throw DataApiErrorFactory.conflict('The reviewed address or local connection has changed', 'Provider')

      const endpointConfigs = { ...row.endpointConfigs }
      const override = { ...endpointConfigs[dto.endpoint] }
      if (review.baseUrl === null) delete override.baseUrl
      else override.baseUrl = review.baseUrl
      if (Object.keys(override).length) endpointConfigs[dto.endpoint] = override
      else delete endpointConfigs[dto.endpoint]
      tx.update(userProviderTable)
        .set({
          endpointConfigs: Object.keys(endpointConfigs).length ? endpointConfigs : null,
          isEnabled: false,
          needsRebind: false,
          updatedAt: Math.max(Date.now(), row.updatedAt + 1)
        })
        .where(eq(userProviderTable.providerId, providerId))
        .run()
      const key = `provider_endpoint/${wireId}/${dto.endpoint}` as const
      delete state.providerEndpointReviews[key]
      delete state.conflicts[key]
      delete state.needsRebindProviders[`provider/${wireId}` as const]
      writePreferenceSyncState(tx, state)
    })
    notifyDataApiDataChange([
      { endpoint: '/providers', kind: 'projection', entityIds: [providerId] },
      { endpoint: '/providers/:providerId', entityIds: [providerId] },
      { endpoint: '/providers/:providerId/endpoint-review', kind: 'projection', entityIds: [providerId] }
    ])
  }

  listSettingReviews(providerId: string): ProviderSettingReview[] {
    if (!this.syncBinding) return []
    const db = application.get('DbService').getDb()
    const state = readPreferenceSyncState(db, this.syncBinding)
    const row = this.getLinkedCustomProvider(db, state, providerId)
    return row ? syncSettings.flatMap((setting) => this.settingReview(state, row, setting) ?? []) : []
  }

  private settingReview(
    state: PreferenceSyncState,
    row: UserProviderRow,
    setting: ProviderSyncSetting
  ): ProviderSettingReview | undefined {
    const wireId = getSyncProviderWireId(state, row.providerId)
    if (!wireId) return
    const key = `provider_setting/${wireId}/${setting}` as const
    const revision = state.revisions[key]
    if (!revision || state.pending[key] || state.frozen?.preference.key === key) return
    const conflict = state.conflicts[key]?.remote
    const candidate = state.providerSettingReviews[key]
    const record =
      conflict && isProviderSettingSyncRecord(conflict)
        ? conflict
        : candidate?.revision === revision
          ? candidate.record
          : undefined
    if (!record || record.key !== key) return

    const context = { revision, localUpdatedAt: row.updatedAt }
    const { primaryBaseUrl } = getProviderHostTopology(rowToRuntimeProvider(row))
    if (typeof record.value === 'boolean') {
      if (row.isEnabled === record.value) return
      const auth = row.authConfig
      const canUseLocalKey = auth === null || auth.type === 'api-key'
      const hasKey = Boolean(row.apiKeys?.some(({ isEnabled, key }) => isEnabled && key.trim()))
      const keyOptional = auth?.type === 'api-key' && auth.required === false
      const configured =
        portableProviderUrl.safeParse(primaryBaseUrl).success && canUseLocalKey && (keyOptional || hasKey)
      return { ...context, setting: 'enabled', value: record.value, canApply: !record.value || configured }
    }

    if (row.defaultChatEndpoint === record.value) return
    const next = getProviderHostTopology(
      rowToRuntimeProvider({ ...row, defaultChatEndpoint: record.value })
    ).primaryBaseUrl
    const canApply =
      portableProviderUrl.safeParse(next).success && (next === primaryBaseUrl || !hasLocalConnectionCredentials(row))
    return { ...context, setting: 'default-endpoint', value: record.value, canApply }
  }

  applySettingReview(providerId: string, dto: ApplyProviderSettingReviewDto): void {
    const binding = this.syncBinding
    if (!binding) throw DataApiErrorFactory.notFound('Provider settings review', providerId)
    application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const wireId = getSyncProviderWireId(state, providerId)
      const row = this.getLinkedCustomProvider(tx, state, providerId)
      if (!row || !wireId) throw DataApiErrorFactory.notFound('Provider settings review', providerId)
      const review = this.settingReview(state, row, dto.setting)
      if (!review?.canApply || review.revision !== dto.revision || review.localUpdatedAt !== dto.localUpdatedAt)
        throw DataApiErrorFactory.conflict('The reviewed setting or local connection has changed', 'Provider')
      const changes =
        review.setting === 'enabled'
          ? { isEnabled: review.value, ...(review.value ? { needsRebind: false } : {}) }
          : { defaultChatEndpoint: review.value, isEnabled: false }
      tx.update(userProviderTable)
        .set({ ...changes, updatedAt: Math.max(Date.now(), row.updatedAt + 1) })
        .where(eq(userProviderTable.providerId, providerId))
        .run()
      const key = `provider_setting/${wireId}/${dto.setting}` as const
      delete state.providerSettingReviews[key]
      delete state.conflicts[key]
      if (review.setting === 'enabled' && review.value) delete state.needsRebindProviders[`provider/${wireId}` as const]
      writePreferenceSyncState(tx, state)
    })
    notifyDataApiDataChange([
      { endpoint: '/providers', kind: 'projection', entityIds: [providerId] },
      { endpoint: '/providers/:providerId', entityIds: [providerId] },
      { endpoint: '/providers/:providerId/settings-review', kind: 'projection', entityIds: [providerId] }
    ])
  }

  private readSyncIdentityReview(tx: DbOrTx, state: PreferenceSyncState, providerId: string) {
    const key = `provider/${providerId}` as const
    const remote = state.heldProviders[key]
    const revision = state.revisions[key]
    if (
      !remote ||
      !revision ||
      state.providerAliases[providerId] ||
      state.deletedProviders[key] ||
      state.purgedProviders[key] ||
      state.providers[key] ||
      state.conflicts[key]
    )
      return null
    const sameProvider = (recordKey: string) =>
      recordKey === key ||
      recordKey.startsWith(`provider_endpoint/${providerId}/`) ||
      recordKey.startsWith(`provider_setting/${providerId}/`) ||
      recordKey.startsWith(`model/${providerId}::`) ||
      recordKey.startsWith(`model_setting/${providerId}::`)
    const unsettled = [state.frozen, ...Object.values(state.pending), ...Object.values(state.deferredBatches)]
    if (unsettled.some((edit) => edit && sameProvider(edit.preference.key))) return null
    const row = tx.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
    if (!row || row.presetProviderId !== null) return null
    const version = createHash('sha256')
      .update(JSON.stringify([state.binding, key, revision, row.updatedAt, remote.value.name]))
      .digest('hex')
    return { version, localName: row.name, remoteName: remote.value.name }
  }

  keepBothSyncProviders(providerId: string, version: string): string {
    const binding = this.syncBinding
    if (!binding) throw DataApiErrorFactory.notFound('Provider identity review', providerId)
    const localId = application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const review = this.readSyncIdentityReview(tx, state, providerId)
      if (!review || review.version !== version)
        throw DataApiErrorFactory.conflict('The reviewed provider identity has changed', 'Provider')

      const key = `provider/${providerId}` as const
      const record = state.heldProviders[key]!
      const id = uuidv4()
      state.providerAliases[providerId] = id
      delete state.heldProviders[key]
      this.applyProviderSyncTx(tx, state, record)
      const models = getDataService('ModelService')
      const isChild = (key: string) => key.startsWith(`model/${providerId}::`)
      for (const record of Object.values(state.heldModels)) {
        if (!record || !isChild(record.key)) continue
        state.deferredModels[record.key] = record
        delete state.heldModels[record.key]
      }
      for (const modelKey of Object.keys(state.deferredModelRestores) as SyncModel['key'][]) {
        if (!isChild(modelKey) || !isDeferredModelRestoreReady(state, modelKey)) continue
        models.applyModelLifecycleSyncTx(tx, state, {
          key: modelKey,
          value: null,
          action: 'restore',
          restoreRevision: state.deferredModelRestores[modelKey]
        })
      }
      for (const record of Object.values(state.deferredModels)) {
        if (record && isChild(record.key) && isDeferredModelReady(state, record))
          models.applyModelSyncTx(tx, state, record)
      }
      this.applyProviderSyncOrderTx(tx, state)
      writePreferenceSyncState(tx, state)
      return id
    })
    notifyDataApiDataChange([
      { endpoint: '/providers', kind: 'membership', entityIds: [providerId, localId] },
      { endpoint: '/providers/:providerId/sync-conflict', entityIds: [providerId] },
      { endpoint: '/models', kind: 'membership' }
    ])
    return localId
  }

  getSyncConflict(providerId: string): ProviderSyncConflict | null {
    if (!this.syncBinding) return null
    const db = application.get('DbService').getDb()
    const state = readPreferenceSyncState(db, this.syncBinding)
    const identity = this.readSyncIdentityReview(db, state, providerId)
    if (identity) {
      return {
        version: identity.version,
        canResolve: true,
        identityConflict: true,
        changes: [{ field: 'name', local: identity.localName, remote: identity.remoteName }]
      }
    }
    return this.readSyncConflict(state, providerId)?.review ?? null
  }

  private readSyncConflict(state: PreferenceSyncState, providerId: string) {
    const wireId = getSyncProviderWireId(state, providerId)
    if (!wireId) return
    const key = `provider/${wireId}` as const
    const conflict = state.conflicts[key]
    const revision = state.revisions[key]
    if (!revision || !conflict || findFrozenSyncEdit(state, key)) return
    const remotePurge = isProviderLifecycleSyncRecord(conflict.remote) && conflict.remote.action === 'purge'
    if (state.providers[key] !== 'linked' && !remotePurge) return
    const local = conflict.local
    const remote = conflict.remote
    if (isProviderSyncRecord(local) && isProviderSyncRecord(remote)) {
      const changes = isEqual(local.value.name, remote.value.name)
        ? []
        : [{ field: 'name' as const, local: local.value.name, remote: remote.value.name }]
      const version = createHash('sha256')
        .update(JSON.stringify([state.binding, key, revision, local, remote]))
        .digest('hex')
      return { kind: 'metadata' as const, local, remote, review: { version, canResolve: true, changes } }
    }
    const localLifecycle = isProviderLifecycleSyncRecord(local) ? local : null
    const remoteLifecycle = isProviderLifecycleSyncRecord(remote) ? remote : null
    if (!localLifecycle && !remoteLifecycle) return
    const changes: Array<{
      field: ProviderSyncConflictField
      local: string | null
      remote: string | null
    }> = []
    if (localLifecycle) {
      changes.push({ field: 'lifecycle', local: localLifecycle.action, remote: remoteLifecycle?.action ?? 'edited' })
    } else if (isProviderSyncRecord(local) && remoteLifecycle) {
      changes.push({ field: 'name', local: local.value.name, remote: null })
      changes.push({ field: 'lifecycle', local: 'edited', remote: remoteLifecycle.action })
    } else {
      return
    }
    const version = createHash('sha256')
      .update(JSON.stringify([state.binding, key, revision, local, remote]))
      .digest('hex')
    return {
      kind: 'lifecycle' as const,
      local,
      remote,
      review: {
        version,
        canResolve:
          (!localLifecycle || localLifecycle.action !== 'purge') &&
          (!remoteLifecycle || remoteLifecycle.action !== 'purge'),
        changes
      }
    }
  }

  resolveSyncConflict(providerId: string, dto: ResolveProviderSyncConflictDto): void {
    if (dto.choice === 'both') {
      this.keepBothSyncProviders(providerId, dto.version)
      return
    }
    const binding = this.syncBinding
    if (!binding) throw DataApiErrorFactory.notFound('Provider sync conflict', providerId)
    const lifecycleEffects = createLifecycleDeletionEffects()
    application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const conflict = this.readSyncConflict(state, providerId)
      if (!conflict?.review.canResolve || conflict.review.version !== dto.version)
        throw DataApiErrorFactory.conflict('The reviewed provider configuration has changed', 'Provider')
      const key = conflict.local.key
      const wireId = key.slice('provider/'.length)
      const keepLocal = dto.choice === 'local'
      const revision = state.revisions[key]!
      const clearRelated = () => {
        for (const endpoint of endpointTypes) {
          delete state.pending[`provider_endpoint/${wireId}/${endpoint}` as const]
          delete state.conflicts[`provider_endpoint/${wireId}/${endpoint}` as const]
        }
        for (const setting of syncSettings) {
          delete state.pending[`provider_setting/${wireId}/${setting}` as const]
          delete state.conflicts[`provider_setting/${wireId}/${setting}` as const]
        }
      }
      delete state.conflicts[key]
      delete state.pending[key]
      if (conflict.kind === 'metadata') {
        if (keepLocal) enqueueSyncRecord(state, conflict.local)
        else {
          this.applyProviderSyncTx(tx, state, conflict.remote)
          delete state.conflicts[key]
        }
      } else {
        const localLifecycle = isProviderLifecycleSyncRecord(conflict.local) ? conflict.local : null
        const remoteLifecycle = isProviderLifecycleSyncRecord(conflict.remote) ? conflict.remote : null
        if (localLifecycle) {
          if (keepLocal) {
            if (localLifecycle.action === 'delete') {
              const record = syncProviderLifecycle.safeParse({ key, value: null, action: 'delete' })
              if (!record.success) throw new Error('Preference sync could not build a provider delete')
              delete state.needsRebindProviders[key]
              delete state.restoreFollowUps[key]
              state.pending[key] = { preference: record.data, baseRevision: revision }
            } else if (localLifecycle.action === 'restore') {
              const restoreRevision = state.deletedProviders[key]
              if (restoreRevision === undefined)
                throw new Error('Preference sync could not find the provider deletion to restore')
              const record = syncProviderLifecycle.safeParse({
                key,
                value: null,
                action: 'restore',
                restoreRevision
              })
              if (!record.success) throw new Error('Preference sync could not build a provider restore')
              delete state.purgeFollowUps[key]
              state.pending[key] = { preference: record.data, baseRevision: revision }
            }
          } else if (remoteLifecycle) {
            this.applyProviderLifecycleSyncTx(tx, state, remoteLifecycle, lifecycleEffects)
            clearRelated()
          } else if (isProviderSyncRecord(conflict.remote)) {
            if (localLifecycle.action === 'delete') {
              const row = tx.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
              if (row && row.presetProviderId === null) {
                tx.update(userProviderTable)
                  .set({
                    deletedAt: null,
                    deletedRevision: null,
                    needsRebind: false,
                    isEnabled: false,
                    updatedAt: Math.max(Date.now(), row.updatedAt + 1)
                  })
                  .where(eq(userProviderTable.providerId, providerId))
                  .run()
              }
              delete state.restoreFollowUps[key]
              delete state.purgeFollowUps[key]
              this.applyProviderSyncTx(tx, state, conflict.remote)
            } else if (localLifecycle.action === 'restore') {
              this.applyProviderSyncTx(tx, state, conflict.remote)
              const restoreRevision = state.deletedProviders[key]
              if (restoreRevision !== undefined) {
                const record = syncProviderLifecycle.safeParse({
                  key,
                  value: null,
                  action: 'restore',
                  restoreRevision
                })
                if (!record.success) throw new Error('Preference sync could not build a provider restore')
                delete state.purgeFollowUps[key]
                state.pending[key] = { preference: record.data, baseRevision: revision }
              }
            }
          }
        } else if (remoteLifecycle) {
          if (!keepLocal) {
            this.applyProviderLifecycleSyncTx(tx, state, remoteLifecycle, lifecycleEffects)
            clearRelated()
          } else if (remoteLifecycle.action === 'delete') {
            const restore = syncProviderLifecycle.safeParse({
              key,
              value: null,
              action: 'restore',
              restoreRevision: revision
            })
            if (!restore.success) throw new Error('Preference sync could not build a provider restore')
            state.restoreFollowUps[key] = conflict.local
            state.pending[key] = { preference: restore.data, baseRevision: revision }
          } else if (remoteLifecycle.action === 'restore') {
            this.applyProviderLifecycleSyncTx(tx, state, remoteLifecycle, lifecycleEffects)
            state.pending[key] = { preference: conflict.local, baseRevision: revision }
          }
        }
      }
      writePreferenceSyncState(tx, state)
    })
    notifyLifecycleDeletionEffects(lifecycleEffects)
    notifyDataApiDataChange([
      { endpoint: '/providers', kind: 'projection', entityIds: [providerId] },
      { endpoint: '/providers/:providerId', entityIds: [providerId] },
      { endpoint: '/providers/:providerId/sync-conflict', entityIds: [providerId] },
      { endpoint: '/models', kind: 'projection' }
    ])
  }

  applyProviderSyncTx(tx: DbOrTx, state: PreferenceSyncState, provider: SyncProvider): string | undefined {
    const { key, value } = provider
    const providerId = getSyncProviderLocalId(state, key.slice('provider/'.length))
    const membership = state.providers[key]
    if (membership === 'removed' || state.purgedProviders[key]) return

    const existing = tx
      .select({
        ...providerAvailabilityColumns,
        name: userProviderTable.name,
        updatedAt: userProviderTable.updatedAt
      })
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, providerId))
      .get()
    if (membership === 'linked') {
      if (!existing || existing.presetProviderId !== null) throw new Error('Synced Provider identity changed')
      if (!isProviderIdentityAvailable(existing)) return
      tx.update(userProviderTable)
        .set({ name: value.name, updatedAt: Math.max(Date.now(), existing.updatedAt + 1) })
        .where(eq(userProviderTable.providerId, providerId))
        .run()
    } else {
      if (existing || state.heldProviders[key]) {
        state.heldProviders[key] = provider
        return
      }
      insertWithOrderKey(
        tx,
        userProviderTable,
        { providerId, name: value.name, isEnabled: false, needsRebind: Boolean(state.needsRebindProviders[key]) },
        {
          pkColumn: userProviderTable.providerId,
          position: 'first'
        }
      )
      state.providers[key] = 'linked'
    }
    return providerId
  }

  applyProviderLifecycleSyncTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    record: SyncProviderLifecycle,
    effects?: LifecycleDeletionEffects
  ): string | undefined {
    const wireId = record.key.slice('provider/'.length)
    const providerId = getSyncProviderLocalId(state, wireId)
    if (state.purgedProviders[record.key] && record.action !== 'purge') return
    const membership = state.providers[record.key]
    const linked = membership === 'linked'
    const row = tx.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()

    if (record.action === 'delete') {
      if (!linked || !row || row.presetProviderId !== null) return
      const updatedAt = Math.max(Date.now(), row.updatedAt + 1)
      tx.update(userProviderTable)
        .set({
          deletedAt: row.deletedAt ?? updatedAt,
          deletedRevision: state.deletedProviders[record.key] ?? row.deletedRevision,
          needsRebind: false,
          isEnabled: false,
          updatedAt
        })
        .where(eq(userProviderTable.providerId, providerId))
        .run()
      return providerId
    }

    if (record.action === 'restore') {
      const needsRebind = Boolean(state.needsRebindProviders[record.key])
      if (linked) {
        if (row) {
          const updatedAt = Math.max(Date.now(), row.updatedAt + 1)
          tx.update(userProviderTable)
            .set({
              deletedAt: null,
              deletedRevision: null,
              needsRebind,
              isEnabled: false,
              updatedAt
            })
            .where(eq(userProviderTable.providerId, providerId))
            .run()
        } else {
          insertWithOrderKey(
            tx,
            userProviderTable,
            { providerId, name: providerId, isEnabled: false, needsRebind },
            { pkColumn: userProviderTable.providerId, position: 'first' }
          )
        }
      } else if (membership === undefined && !row && !state.heldProviders[record.key]) {
        insertWithOrderKey(
          tx,
          userProviderTable,
          { providerId, name: providerId, isEnabled: false, needsRebind },
          { pkColumn: userProviderTable.providerId, position: 'first' }
        )
        state.providers[record.key] = 'linked'
      } else {
        return
      }
      return providerId
    }

    if (!linked) return
    const modelIds = tx
      .select({ id: userModelTable.id })
      .from(userModelTable)
      .where(eq(userModelTable.providerId, providerId))
      .all()
      .map(({ id }) => id)
    pinService.purgeForEntitiesTx(tx, 'model', modelIds)
    pluginStorageService.purgeForEntitiesTx(tx, 'model', modelIds)
    const affectedSessionIds = [
      ...selectSessionsUsingModelsTx(tx, modelIds),
      ...clearDeletedLocalAgentModelsTx(tx, modelIds)
    ]
    clearSingleFileRefTx(tx, providerLogoFileRefTable, providerId)
    tx.delete(userProviderTable).where(eq(userProviderTable.providerId, providerId)).run()
    application.get('VaultService').deleteSecretScopeTx(tx, 'providers', [providerId])
    const redactionSettings = application.get('PreferenceService').clearDeletedProviderExemptionsTx(tx, providerId)
    if (effects) {
      if (redactionSettings) effects.redactionSettings = redactionSettings
      clearDeletedModelReferencesTx(tx, modelIds, effects.referenceChanges)
    }
    if (this.syncBinding) {
      state.providers[record.key] = 'removed'
      removeProviderFromPendingOrder(state, wireId)
      for (const id of modelIds) {
        const wireModelId = getSyncModelWireId(state, id)
        if (!wireModelId) continue
        const modelKey = `model/${wireModelId}` as const
        state.purgedModels[modelKey] ??= state.revisions[modelKey] ?? state.revisions[record.key] ?? 1
        if (state.models[modelKey]) state.models[modelKey] = 'removed'
        discardPendingModelReferences(state, wireModelId)
        delete state.deletedModels[modelKey]
        delete state.needsRebindModels[modelKey]
        delete state.pending[modelKey]
        delete state.conflicts[modelKey]
        delete state.deferredModels[modelKey]
        delete state.heldModels[modelKey]
        delete state.restoreFollowUps[modelKey]
        delete state.purgeFollowUps[modelKey]
      }
    }
    if (effects && modelIds.length) {
      effects.pinsPurged = true
      effects.purgedModelIds.push(...modelIds)
      effects.affectedSessionIds.push(...affectedSessionIds)
    }
    return providerId
  }

  private providerOrderSlotsTx(tx: DbOrTx, state: PreferenceSyncState, includeImporting = false) {
    return tx
      .select({
        id: userProviderTable.providerId,
        orderKey: userProviderTable.orderKey,
        updatedAt: userProviderTable.updatedAt
      })
      .from(userProviderTable)
      .where(and(isNull(userProviderTable.presetProviderId), isNull(userProviderTable.deletedAt)))
      .orderBy(asc(userProviderTable.orderKey), asc(userProviderTable.providerId))
      .all()
      .flatMap((slot) => {
        const wireId = getSyncProviderWireId(state, slot.id)
        if (!wireId) return []
        const membership = state.providers[`provider/${wireId}`]
        return membership === 'linked' || (includeImporting && membership === 'importing') ? [{ ...slot, wireId }] : []
      })
  }

  listProviderSyncOrderTx(tx: DbOrTx, state: PreferenceSyncState): string[] {
    return this.providerOrderSlotsTx(tx, state).map(({ wireId }) => wireId)
  }

  enqueueInitialProviderOrderTx(tx: DbOrTx, state: PreferenceSyncState): void {
    const key = providerOrderSyncKey.value
    if (
      state.revisions[key] ||
      state.providerOrder.length ||
      state.pending[key] ||
      state.conflicts[key] ||
      findFrozenSyncEdit(state, key)
    )
      return
    const value = this.providerOrderSlotsTx(tx, state, true).map(({ wireId }) => wireId)
    const order = syncProviderOrder.safeParse({ key, value })
    if (order.success) {
      state.providerOrder = order.data.value
      enqueueSyncRecord(state, order.data)
    }
  }

  applyProviderSyncOrderTx(tx: DbOrTx, state: PreferenceSyncState): string[] {
    if (state.providerOrder.length < 2) return []
    const ids = new Set(state.providerOrder)
    const slots = this.providerOrderSlotsTx(tx, state).filter(({ wireId }) => ids.has(wireId))
    const rows = new Map(slots.map((slot) => [slot.wireId, slot]))
    const ordered = state.providerOrder.flatMap((id) => rows.get(id) ?? [])
    const changed: string[] = []
    for (const [index, row] of ordered.entries()) {
      const orderKey = slots[index].orderKey
      if (row.orderKey === orderKey) continue
      tx.update(userProviderTable)
        .set({ orderKey, updatedAt: row.updatedAt })
        .where(eq(userProviderTable.providerId, row.id))
        .run()
      changed.push(row.id)
    }
    return changed
  }

  notifyProviderSyncOrder(ids: string[]): void {
    if (ids.length) notifyDataApiDataChange([{ endpoint: '/providers', kind: 'projection', entityIds: ids }])
  }

  private rethrowOrderError(error: unknown): never {
    if (
      error instanceof DataApiError &&
      error.code === ErrorCode.NOT_FOUND &&
      error.details?.resource === 'user_provider'
    ) {
      throw DataApiErrorFactory.notFound('Provider', error.details.id)
    }

    throw error
  }

  /**
   * List providers with optional filters
   */
  list(query: ListProvidersQuery): Provider[] {
    const db = application.get('DbService').getDb()

    const conditions: SQLWrapper[] = [
      query.inTrash ? isNotNull(userProviderTable.deletedAt) : isNull(userProviderTable.deletedAt)
    ]

    if (query.enabled !== undefined) {
      conditions.push(eq(userProviderTable.isEnabled, query.enabled))
    }

    const baseQuery = db
      .select({
        provider: userProviderTable,
        logoFileId: providerLogoFileRefTable.fileEntryId
      })
      .from(userProviderTable)
      .leftJoin(providerLogoFileRefTable, eq(providerLogoFileRefTable.sourceId, userProviderTable.providerId))

    const rows =
      conditions.length > 0
        ? baseQuery
            .where(and(...conditions))
            .orderBy(asc(userProviderTable.orderKey))
            .all()
        : baseQuery.orderBy(asc(userProviderTable.orderKey)).all()

    const providers: Provider[] = []
    for (const { provider, logoFileId } of rows) {
      const metadata = getAvailableProviderMetadata(provider)
      if (metadata) providers.push(rowToRuntimeProvider(provider, metadata, logoFileId ?? null))
    }
    return providers
  }

  /** Return matching provider IDs available to desktop callers. */
  listAvailableProviderIds(providerIds?: Iterable<string>): Set<string> {
    const ids = providerIds ? [...new Set(providerIds)] : undefined
    if (ids?.length === 0) return new Set()

    const rows = application
      .get('DbService')
      .getDb()
      .select(providerAvailabilityColumns)
      .from(userProviderTable)
      .where(ids ? inArray(userProviderTable.providerId, ids) : undefined)
      .all()

    return new Set(rows.filter((row) => isProviderCallable(row)).map((row) => row.providerId))
  }

  /** Resolve provider registry contexts inside a caller-owned database transaction. */
  getReasoningContextsByProviderIdsTx(
    tx: Pick<DbType, 'select'>,
    providerIds: Iterable<string>
  ): Map<string, ReasoningProviderContext> {
    const ids = [...new Set(providerIds)]
    if (ids.length === 0) return new Map()

    const rows = tx
      .select({
        ...providerAvailabilityColumns,
        endpointConfigs: userProviderTable.endpointConfigs,
        defaultChatEndpoint: userProviderTable.defaultChatEndpoint
      })
      .from(userProviderTable)
      .where(inArray(userProviderTable.providerId, ids))
      .all()
    const contexts = new Map<string, ReasoningProviderContext>()
    for (const row of rows) {
      const metadata = isProviderCallable(row) ? getAvailableProviderMetadata(row) : null
      if (metadata) contexts.set(row.providerId, rowToReasoningProviderContext(row, metadata))
    }
    return contexts
  }

  /** Check whether a persisted provider is available to desktop callers. */
  isAvailableByProviderId(providerId: string): boolean {
    const [row] = application
      .get('DbService')
      .getDb()
      .select(providerAvailabilityColumns)
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, providerId))
      .limit(1)
      .all()

    return row !== undefined && isProviderCallable(row)
  }

  /** Assert that a persisted provider is available to desktop callers. */
  assertAvailable(providerId: string): void {
    const [row] = application
      .get('DbService')
      .getDb()
      .select(providerAvailabilityColumns)
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, providerId))
      .limit(1)
      .all()

    assertProviderCallable(row, providerId)
  }

  /**
   * Get a provider by its provider ID
   */
  getByProviderId(providerId: string): Provider {
    return this.readProvider(providerId, false)
  }

  getByProviderIdForRuntime(providerId: string): Provider {
    const vault = application.getExisting('VaultService')
    if (vault && !vault.canAccessSecrets) vault.assertWritable()
    return this.readProvider(providerId, true)
  }

  private readProvider(providerId: string, runtime: boolean): Provider {
    const db = application.get('DbService').getDb()
    const provider = this.selectProvider(db, providerId, runtime)
    if (!provider) throw DataApiErrorFactory.notFound('Provider', providerId)
    return provider
  }

  findByProviderIdTx(tx: DbOrTx, providerId: string): Provider | null {
    return this.selectProvider(tx, providerId, false)
  }

  private selectProvider(db: DbOrTx, providerId: string, runtime: boolean): Provider | null {
    const [result] = db
      .select({
        provider: userProviderTable,
        logoFileId: providerLogoFileRefTable.fileEntryId
      })
      .from(userProviderTable)
      .leftJoin(providerLogoFileRefTable, eq(providerLogoFileRefTable.sourceId, userProviderTable.providerId))
      .where(eq(userProviderTable.providerId, providerId))
      .limit(1)
      .all()

    if (!result || !isProviderIdentityAvailable(result.provider)) return null

    return rowToRuntimeProvider(result.provider, undefined, result.logoFileId ?? null, db, runtime)
  }

  /**
   * Create a new provider
   */
  create(dto: CreateProviderDto): Provider {
    if (dto.providerSettings?.billing) ProviderBillingSchema.parse(dto.providerSettings.billing)
    if (isRetiredProvider(dto.providerId, dto.presetProviderId)) {
      throw DataApiErrorFactory.invalidOperation(`create provider ${dto.providerId}`, 'provider is retired')
    }
    assertManagedCherryProviderMutationAllowed(dto.providerId, `create provider ${dto.providerId}`)

    const endpointConfigs = projectEndpointConfigOverrides(
      dto.endpointConfigs,
      dto.providerId,
      dto.presetProviderId ?? null
    )
    const presetMetadata = getDataService('ProviderRegistryService').getProviderDisplayMetadata(
      dto.providerId,
      dto.presetProviderId ?? null
    )
    const defaultChatEndpoint =
      dto.defaultChatEndpoint !== presetMetadata.defaultChatEndpoint ? (dto.defaultChatEndpoint ?? null) : null

    const row = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          const logoCols = reconcileLogoSlotTx(tx, providerLogoFileRefTable, dto.providerId, dto.logo) ?? {
            logoKey: null
          }
          const values: NewUserProviderInput = {
            providerId: dto.providerId,
            presetProviderId: dto.presetProviderId ?? null,
            name: dto.name,
            logoKey: logoCols.logoKey,
            endpointConfigs,
            defaultChatEndpoint,
            apiKeys: storeProviderKeys(tx, dto.providerId, dto.apiKeys ?? []),
            authConfig: storeProviderAuth(tx, dto.providerId, dto.authConfig ?? null),
            providerSettings: storeProviderSettings(tx, dto.providerId, dto.providerSettings ?? null),
            isEnabled: false
          }
          const inserted = insertWithOrderKey(tx, userProviderTable, values, {
            pkColumn: userProviderTable.providerId,
            position: 'first'
          }) as UserProviderRow
          this.enqueueProviderSyncTx(tx, inserted)
          return inserted
        }),
      {
        unique: () => DataApiErrorFactory.conflict(`Provider '${dto.providerId}' already exists`, 'Provider')
      } satisfies SqliteErrorHandlers
    )

    logger.info('Created provider', { providerId: dto.providerId })

    return rowToRuntimeProvider(row)
  }

  /**
   * Update an existing provider. Enabling or disabling does not change
   * `orderKey`; callers that want a new position must use `move` / `reorder`.
   */
  update(providerId: string, dto: UpdateProviderInput): Provider {
    assertManagedCherryProviderPatchAllowed(providerId, dto)

    // Read + merge + write the providerSettings JSON in ONE serialized write
    // transaction. A bare read-then-update would let two concurrent PATCHes both
    // read the same old providerSettings and have the later write clobber the
    // other's keys (lost update); withWriteTx serializes them so each merges on
    // the latest row value.
    const row = application.get('DbService').withWriteTx((tx) => {
      // Read the raw row's providerSettings, not the merged entity. PATCH
      // semantics require merging with the stored partial, not with runtime
      // defaults — otherwise DEFAULT_PROVIDER_SETTINGS would be persisted
      // into the row and break the "row stores only overrides" contract.
      const [current] = tx
        .select({
          ...providerAvailabilityColumns,
          name: userProviderTable.name,
          updatedAt: userProviderTable.updatedAt,
          endpointConfigs: userProviderTable.endpointConfigs,
          authConfig: userProviderTable.authConfig,
          defaultChatEndpoint: userProviderTable.defaultChatEndpoint,
          isEnabled: userProviderTable.isEnabled,
          providerSettings: userProviderTable.providerSettings
        })
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .limit(1)
        .all()

      assertProviderAvailable(current, providerId)

      const updates: Partial<InsertUserProviderRow> = {}

      if (dto.name !== undefined) updates.name = dto.name
      // DB-only logo reconcile: replace the slot's file_ref + set the logo key.
      const logoCols = reconcileLogoSlotTx(tx, providerLogoFileRefTable, providerId, dto.logo)
      if (logoCols) {
        updates.logoKey = logoCols.logoKey
      }
      // PATCH replaces endpointConfigs wholesale; only the user-owned override
      // shape is persisted — registry-owned fields resolve at read time.
      if (dto.endpointConfigs !== undefined) {
        updates.endpointConfigs = projectEndpointConfigOverrides(
          dto.endpointConfigs,
          providerId,
          current.presetProviderId,
          current.endpointConfigs
        )
      }
      if (dto.authConfig !== undefined)
        updates.authConfig = storeProviderAuth(
          tx,
          providerId,
          dto.authConfig,
          current.authConfig,
          dto.clearAuthCredentials
        )
      const presetMetadata =
        dto.defaultChatEndpoint !== undefined
          ? getDataService('ProviderRegistryService').getProviderDisplayMetadata(providerId, current.presetProviderId)
          : undefined
      // A renderer may echo the merged runtime value while editing an unrelated
      // field. Drop a baseline-equal endpoint instead of freezing that registry
      // default into the row.
      if (dto.defaultChatEndpoint !== undefined) {
        updates.defaultChatEndpoint =
          dto.defaultChatEndpoint === presetMetadata?.defaultChatEndpoint ? null : dto.defaultChatEndpoint
      }
      if (dto.providerSettings !== undefined) {
        updates.providerSettings = applyJsonMergePatch(
          current.providerSettings,
          dto.providerSettings
        ) as Partial<ProviderSettings>
        if (updates.providerSettings?.billing) ProviderBillingSchema.parse(updates.providerSettings.billing)
        updates.providerSettings = storeProviderSettings(
          tx,
          providerId,
          updates.providerSettings,
          current.providerSettings
        )
      }

      if (dto.isEnabled !== undefined) updates.isEnabled = dto.isEnabled
      if (current.needsRebind) {
        const endpoints = dto.endpointConfigs === undefined ? current.endpointConfigs : updates.endpointConfigs
        const endpointBound = Object.values(endpoints ?? {}).some(
          (config) => typeof config?.baseUrl === 'string' && isHttpUrl(config.baseUrl)
        )
        const credentialBound = hasLocalConnectionCredentials({
          ...current,
          ...updates
        } as UserProviderRow)
        if (dto.isEnabled === true && !endpointBound && !credentialBound) {
          throw DataApiErrorFactory.invalidOperation(
            `enable provider ${providerId}`,
            'restored provider requires local credentials or an endpoint before it can be enabled'
          )
        }
        if (endpointBound || credentialBound) {
          updates.needsRebind = false
          this.clearProviderNeedsRebindTx(tx, providerId)
        }
      }
      if (this.syncBinding) updates.updatedAt = Math.max(Date.now(), current.updatedAt + 1)

      const [updated] = tx
        .update(userProviderTable)
        .set(updates)
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      if (!updated) {
        throw DataApiErrorFactory.notFound('Provider', providerId)
      }
      if (
        updated.name !== current.name ||
        !isEqual(updated.endpointConfigs, current.endpointConfigs) ||
        updated.defaultChatEndpoint !== current.defaultChatEndpoint ||
        updated.isEnabled !== current.isEnabled
      )
        this.enqueueProviderSyncTx(tx, updated, current)
      return updated
    })

    logger.info('Updated provider', { providerId, changes: Object.keys(dto) })

    return rowToRuntimeProvider(row)
  }

  /**
   * Batch insert providers (used by PresetProviderSeeder for preset seeding).
   * Insert-only — existing providers are filtered out before order keys are assigned.
   * All user-customizable fields are preserved.
   */
  batchUpsert(providers: NewUserProviderInput[]): void {
    if (providers.length === 0) return

    const db = application.get('DbService').getDb()
    const insertedCount = db.transaction((tx) => this.batchUpsertTx(tx, providers))

    logger.info('Batch upserted providers', { insertedCount })
  }

  batchUpsertTx(tx: DbOrTx, providers: NewUserProviderInput[]): number {
    const existing = tx.select({ providerId: userProviderTable.providerId }).from(userProviderTable).all()
    const existingIds = new Set(existing.map((row) => row.providerId))
    const newProviders = providers.filter((provider) => !existingIds.has(provider.providerId))

    if (newProviders.length === 0) return 0

    const stored = newProviders.map((row) => ({
      ...row,
      apiKeys: storeProviderKeys(tx, row.providerId, row.apiKeys ?? []),
      authConfig: storeProviderAuth(tx, row.providerId, row.authConfig ?? null),
      providerSettings: storeProviderSettings(tx, row.providerId, row.providerSettings ?? null)
    }))
    insertManyWithOrderKey(tx, userProviderTable, stored, {
      pkColumn: userProviderTable.providerId
    })
    return newProviders.length
  }

  /**
   * Select an API-key candidate and capture its identity atomically. The
   * provider config builder decides whether this value or provider-level auth
   * actually serves the request. An explicit override is never rotated, but is
   * matched back to a stored key when possible.
   */
  resolveApiKey(providerId: string, override?: string): ResolvedProviderApiKey {
    const db = application.get('DbService').getDb()
    const [row] = db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).limit(1).all()

    assertProviderCallable(row, providerId)

    const allKeys = runtimeApiKeys(db, row)
    if (override !== undefined) {
      if (override.startsWith(MASKED_VAULT_SECRET) || isVaultRef(override)) {
        throw DataApiErrorFactory.validation({ key: ['A stored credential must be selected by the provider'] })
      }
      const matched = allKeys.find((entry) => entry.key === override)
      return matched ? toResolvedProviderApiKey(override, 'matched', matched) : unknownCredential(override)
    }

    const enabledKeys = allKeys.filter((k) => k.isEnabled)

    if (enabledKeys.length === 0) {
      return unknownCredential('')
    }

    if (enabledKeys.length === 1) {
      return toResolvedProviderApiKey(enabledKeys[0].key, 'explicit', enabledKeys[0])
    }

    // Round-robin using CacheService
    const cache = application.get('CacheService')
    const cacheKey = rotationCacheKey(providerId)
    const lastUsedKeyId = cache.get<string>(cacheKey)

    if (!lastUsedKeyId) {
      cache.set(cacheKey, enabledKeys[0].id)
      return toResolvedProviderApiKey(enabledKeys[0].key, 'explicit', enabledKeys[0])
    }

    const currentIndex = enabledKeys.findIndex((k) => k.id === lastUsedKeyId)
    const nextIndex = (currentIndex + 1) % enabledKeys.length
    const nextKey = enabledKeys[nextIndex]
    cache.set(cacheKey, nextKey.id)

    return toResolvedProviderApiKey(nextKey.key, 'explicit', nextKey)
  }

  /**
   * Compatibility wrapper for consumers that only need the credential value.
   * Billing-aware callers should use {@link resolveApiKey}.
   */
  getRotatedApiKey(providerId: string): string {
    return this.resolveApiKey(providerId).value
  }

  /**
   * Get API keys for a provider.
   *
   * Pass `{ enabled: true }` to filter to enabled keys only (e.g. health check
   * iteration, rotation consumers); omit it to get all keys (settings management
   * UI that needs to preserve disabled entries).
   */
  getApiKeysForRuntime(providerId: string, options: { enabled?: boolean } = {}): ApiKeyEntry[] {
    const db = application.get('DbService').getDb()
    const [row] = db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).limit(1).all()

    assertProviderAvailable(row, providerId)

    const apiKeys = runtimeApiKeys(db, row)
    return options.enabled ? apiKeys.filter((k) => k.isEnabled) : apiKeys
  }

  /**
   * Get full auth config (includes sensitive credentials).
   */
  getAuthConfigForRuntime(providerId: string): AuthConfig | null {
    const db = application.get('DbService').getDb()
    const [row] = db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).limit(1).all()

    assertProviderAvailable(row, providerId)

    const vault = application.getExisting('VaultService')
    if (vault && !vault.canAccessSecrets) vault.assertWritable()
    return readProviderAuth(db, providerId, row.authConfig)
  }

  listApiKeyMetadata(providerId: string, { enabled }: { enabled?: boolean } = {}) {
    const db = application.get('DbService').getDb()
    const row = db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
    assertProviderAvailable(row, providerId)
    return readStoredApiKeys(row)
      .filter((entry) => !enabled || entry.isEnabled)
      .map(({ id, key, label, isEnabled }) => ({
        id,
        label,
        isEnabled,
        maskedKey: maskSecret(key, application.get('VaultService').getMaskedHintTx(db, providerApiKey(providerId, id))),
        hasKey: true as const
      }))
  }

  getAuthConfigMetadata(providerId: string) {
    const db = application.get('DbService').getDb()
    const row = db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
    assertProviderAvailable(row, providerId)
    const auth = projectAuthConfig(row.authConfig)
    return auth
      ? { ...auth, hasSecret: Boolean(authReference(row.authConfig) || (row.authConfig && authSchema(row.authConfig))) }
      : null
  }

  /**
   * Add an API key to a provider. Skips if the key value already exists.
   * Returns the updated Provider.
   */
  addApiKey(providerId: string, key: string, label?: string): Provider {
    assertManagedCherryProviderMutationAllowed(providerId, `add API key to provider ${providerId}`)

    const db = application.get('DbService').getDb()
    const { provider, added } = db.transaction((tx) => {
      const [row] = tx
        .select()
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .limit(1)
        .all()

      assertProviderAvailable(row, providerId)

      const existingKeys = readStoredApiKeys(row)

      // Skip if key value already exists
      if (runtimeApiKeys(tx, row).some((entry) => entry.key === key.trim())) {
        return { provider: row, added: false }
      }

      const newEntry = {
        id: uuidv4(),
        key,
        ...(label ? { label } : {}),
        isEnabled: true
      }

      const updatedKeys = storeProviderKeys(tx, providerId, [...existingKeys, newEntry], existingKeys)

      const [updated] = tx
        .update(userProviderTable)
        .set({ apiKeys: updatedKeys, ...(row.needsRebind ? { needsRebind: false } : {}) })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      if (row.needsRebind) this.clearProviderNeedsRebindTx(tx, providerId)
      return { provider: updated, added: true }
    })

    if (added) {
      logger.info('Added API key to provider', { providerId })
    } else {
      logger.info('API key already exists, skipping', { providerId })
    }

    return rowToRuntimeProvider(provider)
  }

  /**
   * Replace the full API key list via the dedicated API-key resource.
   */
  replaceApiKeys(providerId: string, apiKeys: ApiKeyEntry[]): Provider {
    assertManagedCherryProviderMutationAllowed(providerId, `replace API keys for provider ${providerId}`)

    const db = application.get('DbService').getDb()
    const provider = db.transaction((tx) => {
      const [current] = tx
        .select()
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .limit(1)
        .all()

      assertProviderAvailable(current, providerId)

      const normalizedApiKeys = storeProviderKeys(tx, providerId, apiKeys, readStoredApiKeys(current))
      const [row] = tx
        .update(userProviderTable)
        .set({ apiKeys: normalizedApiKeys, ...(normalizedApiKeys.length ? { needsRebind: false } : {}) })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      if (!row) {
        throw DataApiErrorFactory.notFound('Provider', providerId)
      }
      if (normalizedApiKeys.length) this.clearProviderNeedsRebindTx(tx, providerId)

      return row
    })

    logger.info('Replaced provider API keys', { providerId, count: apiKeys.length })

    return rowToRuntimeProvider(provider)
  }

  /**
   * Update a single API key entry by key ID.
   */
  updateApiKey(
    providerId: string,
    keyId: string,
    updates: {
      key?: string
      label?: string
      isEnabled?: boolean
    }
  ): Provider {
    assertManagedCherryProviderMutationAllowed(providerId, `update API key for provider ${providerId}`)

    const db = application.get('DbService').getDb()
    const provider = db.transaction((tx) => {
      const [row] = tx
        .select()
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .limit(1)
        .all()

      assertProviderAvailable(row, providerId)

      const existingKeys = readStoredApiKeys(row)
      const keyIndex = existingKeys.findIndex((entry) => entry.id === keyId)

      if (keyIndex === -1) {
        throw DataApiErrorFactory.notFound('API key', keyId)
      }

      const nextKeyValue = updates.key?.trim()
      const updatedKeys = existingKeys.map((entry, index) => {
        if (index !== keyIndex) {
          return entry
        }

        const updatedEntry = {
          ...entry,
          ...(updates.isEnabled !== undefined ? { isEnabled: updates.isEnabled } : {}),
          ...(nextKeyValue ? { key: nextKeyValue } : {}),
          // Only the edited entry is touched: a metadata edit backfills the durable revision a
          // legacy entry lacks, a credential replacement rotates it, siblings stay as they are.
          revision: Boolean(nextKeyValue) && nextKeyValue !== entry.key ? uuidv4() : (entry.revision ?? uuidv4())
        }

        if (updates.label !== undefined) {
          if (updates.label) {
            updatedEntry.label = updates.label
          } else {
            delete updatedEntry.label
          }
        }

        return updatedEntry
      })

      const [updated] = tx
        .update(userProviderTable)
        .set({
          apiKeys: nextKeyValue ? storeProviderKeys(tx, providerId, updatedKeys, existingKeys) : updatedKeys,
          ...(row.needsRebind && (nextKeyValue || updates.isEnabled) ? { needsRebind: false } : {})
        })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()
      if (row.needsRebind && (nextKeyValue || updates.isEnabled)) this.clearProviderNeedsRebindTx(tx, providerId)

      return updated
    })

    logger.info('Updated API key', { providerId, keyId, changes: Object.keys(updates) })

    return rowToRuntimeProvider(provider)
  }

  /**
   * Delete an API key by key ID and return updated provider.
   */
  deleteApiKey(providerId: string, keyId: string): Provider {
    assertManagedCherryProviderMutationAllowed(providerId, `delete API key from provider ${providerId}`)

    const db = application.get('DbService').getDb()
    const provider = db.transaction((tx) => {
      const [row] = tx
        .select()
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .limit(1)
        .all()

      assertProviderAvailable(row, providerId)

      const existingKeys = readStoredApiKeys(row)
      const updatedKeys = existingKeys.filter((entry) => entry.id !== keyId)

      if (updatedKeys.length === existingKeys.length) {
        throw DataApiErrorFactory.notFound('API key', keyId)
      }

      const removed = existingKeys.find((entry) => entry.id === keyId)
      if (removed && isVaultRef(removed.key)) {
        application.get('VaultService').deleteSecretTx(tx, providerApiKey(providerId, keyId))
      }
      const [updated] = tx
        .update(userProviderTable)
        .set({ apiKeys: updatedKeys })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      return updated
    })

    logger.info('Deleted API key from provider', { providerId, keyId })

    return rowToRuntimeProvider(provider)
  }

  /**
   * Move a custom provider to the local Recycle Bin, or permanently delete a
   * provider that is already there. Ordinary deletion preserves local data and
   * dependent models so it can be restored or recovered.
   * Canonical preset providers cannot be deleted.
   */
  delete(providerId: string, query: DeleteProviderQuery = {}): void {
    assertManagedCherryProviderMutationAllowed(providerId, `delete provider ${providerId}`)
    const permanent = query.permanent === true
    const providerModelIds: string[] = []
    let affectedSessionIds: string[] = []
    let purgedModels = 0
    const defaultModelIds = getUserDefaultModelIds()
    const referenceChanges = createModelDeletionReferenceChanges()
    const preferences = application.get('PreferenceService')
    let redactionSettings: ReturnType<typeof preferences.clearDeletedProviderExemptionsTx>

    application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
      if (!row || isRetiredProvider(providerId, row.presetProviderId)) {
        throw DataApiErrorFactory.notFound('Provider', providerId)
      }

      // Block deletion of canonical preset rows. `presetProviderId === providerId`
      // covers presets that group under themselves; the registry check also
      // covers presets that group under a different preset (e.g. zai → zhipu,
      // minimax-global → minimax) whose presetProviderId no longer equals their id.
      const providerRegistryService = getDataService('ProviderRegistryService')
      if (
        (row.presetProviderId && row.presetProviderId === providerId) ||
        (row.presetProviderId !== null && providerRegistryService.isRegistryProvider(providerId))
      ) {
        throw DataApiErrorFactory.invalidOperation(`Cannot delete preset provider '${providerId}'`)
      }

      const models = tx
        .select({ id: userModelTable.id })
        .from(userModelTable)
        .where(eq(userModelTable.providerId, providerId))
        .all()

      providerModelIds.push(...models.map((model) => model.id))
      const defaultModel = providerModelIds.find((modelId) => defaultModelIds.has(modelId))
      if (defaultModel) {
        throw DataApiErrorFactory.invalidOperation(
          `delete provider ${providerId}`,
          `Select a different default model before removing ${defaultModel}`
        )
      }
      assertModelsNotUsedByKnowledgeBasesTx(tx, providerModelIds, `delete provider ${providerId}`)

      if (!permanent) {
        if (row.deletedAt != null) {
          throw DataApiErrorFactory.conflict('Provider is already in the Recycle Bin', 'Provider')
        }
        const now = Math.max(Date.now(), row.updatedAt + 1)
        tx.update(userProviderTable)
          .set({
            deletedAt: now,
            deletedRevision: null,
            needsRebind: false,
            isEnabled: false,
            updatedAt: now
          })
          .where(eq(userProviderTable.providerId, providerId))
          .run()

        if (this.syncBinding) {
          const state = readPreferenceSyncState(tx, this.syncBinding)
          const wireId = getSyncProviderWireId(state, providerId)
          const key = `provider/${wireId}` as const
          if (wireId && isSyncEntityTracked(state.providers[key]) && !state.purgedProviders[key]) {
            const revision = state.revisions[key] ?? 0
            delete state.pending[key]
            delete state.conflicts[key]
            delete state.restoreFollowUps[key]
            delete state.purgeFollowUps[key]
            delete state.needsRebindProviders[key]
            if (revision > 0 || findFrozenSyncEdit(state, key)) {
              const record = syncProviderLifecycle.safeParse({ key, value: null, action: 'delete' })
              if (record.success) state.pending[key] = { preference: record.data, baseRevision: revision }
            } else {
              state.providers[key] = 'removed'
              discardProviderSettingsForPurge(state, wireId)
            }
            for (const { id } of models) {
              const wireModelId = getSyncModelWireId(state, id)
              if (!wireModelId) continue
              const modelKey = `model/${wireModelId}` as const
              const pending = state.pending[modelKey]
              const lifecycle = pending && isModelLifecycleSyncRecord(pending.preference) ? pending : undefined
              const restoreFollowUp = state.restoreFollowUps[modelKey]
              const purgeFollowUp = state.purgeFollowUps[modelKey]
              discardPendingModelReferences(state, wireModelId)
              if (lifecycle) state.pending[modelKey] = lifecycle
              if (restoreFollowUp) state.restoreFollowUps[modelKey] = restoreFollowUp
              if (purgeFollowUp) state.purgeFollowUps[modelKey] = purgeFollowUp
            }
            removeProviderFromPendingOrder(state, wireId)
            writePreferenceSyncState(tx, state)
          }
        }
        return
      }

      if (row.deletedAt == null) {
        throw DataApiErrorFactory.invalidOperation(
          `permanently delete provider ${providerId}`,
          'provider must be moved to the Recycle Bin before permanent deletion'
        )
      }

      if (query.archivedAt !== undefined && row.deletedAt !== query.archivedAt)
        throw DataApiErrorFactory.conflict('Provider archive entry changed', 'Provider')

      pinService.purgeForEntitiesTx(tx, 'model', providerModelIds)
      pluginStorageService.purgeForEntitiesTx(tx, 'model', providerModelIds)
      // Read affected session overrides before the provider-row delete: the FK
      // cascade clears agent_session.model (via user_model) inside this same tx.
      affectedSessionIds = [
        ...selectSessionsUsingModelsTx(tx, providerModelIds),
        ...clearDeletedLocalAgentModelsTx(tx, providerModelIds)
      ]
      clearDeletedModelReferencesTx(tx, providerModelIds, referenceChanges)
      clearSingleFileRefTx(tx, providerLogoFileRefTable, providerId)

      const deleted = tx
        .delete(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .returning({ providerId: userProviderTable.providerId })
        .all()
      if (deleted.length === 0) throw DataApiErrorFactory.notFound('Provider', providerId)
      purgedModels = models.length

      if (this.syncBinding) {
        const state = readPreferenceSyncState(tx, this.syncBinding)
        const wireId = getSyncProviderWireId(state, providerId)
        const key = `provider/${wireId}` as const
        if (wireId && (isSyncEntityTracked(state.providers[key]) || state.deletedProviders[key])) {
          if (state.providers[key] !== 'importing') state.providers[key] = 'removed'
          removeProviderFromPendingOrder(state, wireId)
          delete state.pending[key]
          delete state.conflicts[key]
          delete state.restoreFollowUps[key]
          discardProviderSettingsForPurge(state, wireId)
          for (const { id } of models) {
            const wireModelId = getSyncModelWireId(state, id)
            if (!wireModelId) continue
            const modelKey = `model/${wireModelId}` as const
            discardPendingModelReferences(state, wireModelId)
            if (state.models[modelKey]) state.models[modelKey] = 'removed'
            delete state.pending[modelKey]
            delete state.conflicts[modelKey]
            delete state.deferredModels[modelKey]
            delete state.restoreFollowUps[modelKey]
            delete state.purgeFollowUps[modelKey]
          }
          const deletedRevision = state.deletedProviders[key]
          const revision = state.revisions[key] ?? 0
          const frozen = findFrozenSyncEdit(state, key)
          const purge = syncProviderLifecycle.safeParse({ key, value: null, action: 'purge' })
          if (deletedRevision !== undefined && !frozen && purge.success) {
            state.pending[key] = { preference: purge.data, baseRevision: deletedRevision }
            delete state.purgeFollowUps[key]
          } else if (revision > 0 || frozen) {
            if (
              !frozen ||
              !isProviderLifecycleSyncRecord(frozen.preference) ||
              frozen.preference.action === 'restore'
            ) {
              const deleteRecord = syncProviderLifecycle.safeParse({ key, value: null, action: 'delete' })
              if (deleteRecord.success) state.pending[key] = { preference: deleteRecord.data, baseRevision: revision }
            }
            state.purgeFollowUps[key] = true
          } else {
            delete state.pending[key]
            delete state.purgeFollowUps[key]
          }
          writePreferenceSyncState(tx, state)
        }
      }
      application.get('VaultService').deleteSecretScopeTx(tx, 'providers', [providerId])
      redactionSettings = preferences.clearDeletedProviderExemptionsTx(tx, providerId)
    })

    if (permanent) {
      if (purgedModels > 0) pinService.notifyPurged()
      notifyModelsDeleted(providerModelIds, affectedSessionIds, referenceChanges)
      if (redactionSettings) {
        void preferences
          .syncCommittedValue('feature.redaction.settings', redactionSettings)
          .catch(() => logger.warn('Failed to sync redaction exemptions after provider deletion'))
      }
      notifyDataApiDataChange([
        { endpoint: '/providers', kind: 'membership', entityIds: [providerId] },
        { endpoint: '/providers/:providerId', entityIds: [providerId] }
      ])
      logger.info('Permanently deleted provider', { providerId })
    } else {
      notifyDataApiDataChange([
        { endpoint: '/providers', kind: 'membership', entityIds: [providerId] },
        { endpoint: '/providers/:providerId', entityIds: [providerId] },
        { endpoint: '/models', kind: 'projection' }
      ])
      logger.info('Moved provider to Recycle Bin', { providerId })
    }
  }

  restore(providerId: string, dto: RestoreProviderDto = {}): Provider {
    assertManagedCherryProviderMutationAllowed(providerId, `restore provider ${providerId}`)
    const provider = application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
      if (!row) throw DataApiErrorFactory.notFound('Provider', providerId)
      if (row.deletedAt == null) {
        throw DataApiErrorFactory.conflict('Provider is not in the Recycle Bin', 'Provider')
      }
      if (dto.archivedAt !== undefined && row.deletedAt !== dto.archivedAt)
        throw DataApiErrorFactory.conflict('Provider archive entry changed', 'Provider')
      if (
        (row.presetProviderId && row.presetProviderId === providerId) ||
        (row.presetProviderId !== null && getDataService('ProviderRegistryService').isRegistryProvider(providerId))
      ) {
        throw DataApiErrorFactory.invalidOperation(`Cannot restore preset provider '${providerId}'`)
      }

      if (this.syncBinding) {
        const state = readPreferenceSyncState(tx, this.syncBinding)
        const wireId = getSyncProviderWireId(state, providerId)
        const key = `provider/${wireId}` as const
        if (wireId) {
          if (state.purgedProviders[key]) {
            throw DataApiErrorFactory.invalidOperation(
              `restore provider ${providerId}`,
              'provider was permanently deleted'
            )
          }
          const deletedRevision = state.deletedProviders[key]
          if (deletedRevision !== undefined) {
            if (dto.deletedRevision !== undefined && dto.deletedRevision !== deletedRevision) {
              throw DataApiErrorFactory.conflict('Provider deletion revision changed', 'Provider')
            }
            const frozen = findFrozenSyncEdit(state, key)
            if (frozen) {
              throw DataApiErrorFactory.conflict('Provider deletion is still being synchronized', 'Provider')
            }
            const conflictLocal = state.conflicts[key]?.local
            if (conflictLocal && conflictLocal.key === key && !isProviderLifecycleSyncRecord(conflictLocal)) {
              state.restoreFollowUps[key] = conflictLocal
            }
            delete state.conflicts[key]
            delete state.pending[key]
            delete state.purgeFollowUps[key]
            delete state.needsRebindProviders[key]
            const record = syncProviderLifecycle.safeParse({
              key,
              value: null,
              action: 'restore',
              restoreRevision: deletedRevision
            })
            if (!record.success) throw new Error('Preference sync could not build a provider restore')
            state.pending[key] = { preference: record.data, baseRevision: deletedRevision }
          } else {
            const frozen = findFrozenSyncEdit(state, key)
            if (frozen) {
              throw DataApiErrorFactory.conflict('Provider deletion is still being synchronized', 'Provider')
            }
            const pending = state.pending[key]
            if (
              pending &&
              isProviderLifecycleSyncRecord(pending.preference) &&
              pending.preference.action === 'delete'
            ) {
              delete state.pending[key]
            }
            delete state.purgeFollowUps[key]
            delete state.needsRebindProviders[key]
            if (state.providers[key] === 'removed') state.providers[key] = 'linked'
          }
          writePreferenceSyncState(tx, state)
        }
      }

      const updatedAt = Math.max(Date.now(), row.updatedAt + 1)
      const [updated] = tx
        .update(userProviderTable)
        .set({
          deletedAt: null,
          deletedRevision: null,
          needsRebind: false,
          isEnabled: false,
          updatedAt
        })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()
      if (!updated) throw DataApiErrorFactory.notFound('Provider', providerId)
      return rowToRuntimeProvider(updated)
    })
    notifyDataApiDataChange([
      { endpoint: '/providers', kind: 'membership', entityIds: [providerId] },
      { endpoint: '/providers/:providerId', entityIds: [providerId] },
      { endpoint: '/models', kind: 'projection' }
    ])
    logger.info('Restored provider from Recycle Bin', { providerId })
    return provider
  }

  move(providerId: string, anchor: OrderRequest): void {
    this.reorder([{ id: providerId, anchor }])
  }

  reorder(moves: OrderBatchRequest['moves']): void {
    for (const move of moves) {
      assertManagedCherryProviderMutationAllowed(move.id, `move provider ${move.id}`)
      this.assertAvailable(move.id)
    }

    try {
      application.get('DbService').withWriteTx((tx) => {
        const state = this.syncBinding ? readPreferenceSyncState(tx, this.syncBinding) : undefined
        const before = state ? this.listProviderSyncOrderTx(tx, state) : []
        applyMoves(tx, userProviderTable, moves, { pkColumn: userProviderTable.providerId })
        if (!state) return
        const after = this.listProviderSyncOrderTx(tx, state)
        const key = providerOrderSyncKey.value
        if (after.length < 2) {
          if (state.pending[key] || state.conflicts[key]) {
            delete state.pending[key]
            delete state.conflicts[key]
            state.providerOrder = []
            writePreferenceSyncState(tx, state)
          }
          return
        }
        if (isEqual(before, after)) return
        const value = mergeProviderOrder(state.providerOrder, after)
        const order = syncProviderOrder.safeParse({ key, value })
        if (!order.success) {
          // The local layout cannot be represented, so older pending order must not publish.
          if (state.pending[key] || state.conflicts[key] || state.providerOrder.length) {
            delete state.pending[key]
            delete state.conflicts[key]
            state.providerOrder = []
            writePreferenceSyncState(tx, state)
          }
          return
        }
        state.providerOrder = order.data.value
        delete state.conflicts[key]
        enqueueSyncRecord(state, order.data)
        writePreferenceSyncState(tx, state)
      })
    } catch (error) {
      this.rethrowOrderError(error)
    }
    logger.info('Reordered providers', { count: moves.length })
  }
}

export const providerService = new ProviderService()

registerDataService('ProviderService', providerService)
