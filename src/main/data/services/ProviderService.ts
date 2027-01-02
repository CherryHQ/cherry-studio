/**
 * Provider Service - handles provider CRUD operations
 *
 * Provides business logic for:
 * - Provider CRUD operations
 * - Row to Provider conversion
 */

import { and, asc, eq, inArray, type SQLWrapper } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { providerLogoFileRefTable } from '@data/db/schemas/fileRelations'
import { userModelTable } from '@data/db/schemas/userModel'
import type { InsertUserProviderRow, UserProviderRow } from '@data/db/schemas/userProvider'
import {
  type EndpointRevisions,
  type StoredEndpointConfigOverride,
  userProviderTable
} from '@data/db/schemas/userProvider'
import { type SqliteErrorHandlers, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx, DbType } from '@data/db/types'
import { getDataService, registerDataService } from '@data/services/dataServiceRegistry'
import {
  clearDeletedLocalAgentModelsTx,
  clearDeletedModelReferencesTx,
  createModelDeletionReferenceChanges,
  getUserDefaultModelIds,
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
import type { CreateProviderDto, ListProvidersQuery, UpdateProviderDto } from '@shared/data/api/schemas/providers'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import type { FileEntryId } from '@shared/data/types/file'
import type { EndpointType } from '@shared/data/types/model'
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
import { isSensitiveKey } from '@shared/utils/redaction'
import { providerApiKey, providerAuthConfig, providerHeader } from '@shared/utils/vault'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'
import { isCredentialPlaceholder, isVaultRef } from '@shared/utils/vault'

import { isRetiredProvider } from '../retiredProviders'

const logger = loggerService.withContext('DataApi:ProviderService')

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
  presetProviderId: userProviderTable.presetProviderId
}

type ProviderIdentity = Pick<UserProviderRow, keyof typeof providerAvailabilityColumns>

export function isProviderIdentityAvailable(row: ProviderIdentity): boolean {
  return !isRetiredProvider(row.providerId, row.presetProviderId)
}

function getAvailableProviderMetadata(row: ProviderIdentity): ProviderDisplayMetadata | null {
  if (!isProviderIdentityAvailable(row)) return null
  return getDataService('ProviderRegistryService').getProviderDisplayMetadata(row.providerId, row.presetProviderId)
}

function rowToReasoningProviderContext(
  row: Pick<
    UserProviderRow,
    'providerId' | 'presetProviderId' | 'endpointConfigs' | 'endpointRevisions' | 'defaultChatEndpoint'
  >,
  metadata: ProviderDisplayMetadata
): ReasoningProviderContext {
  const providerRegistryService = getDataService('ProviderRegistryService')

  return {
    id: row.providerId,
    presetProviderId: row.presetProviderId,
    endpointConfigs:
      providerRegistryService.mergeEndpointConfigs(
        row.endpointConfigs,
        row.providerId,
        row.presetProviderId,
        row.endpointRevisions
      ) ?? undefined,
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

/**
 * Resolve a provider's stored sensitive-header refs to plaintext so a before/after comparison can
 * see a value swap. `setSecretTx` stores such a value behind a ref derived from the provider id and
 * the header name alone, so swapping secret A for secret B leaves the identical stored string and
 * `requestConfigurationChanged` would see nothing.
 */
function resolveProviderSettingsPlaintext(
  tx: Pick<DbType, 'select'>,
  id: string,
  settings: ProviderSettings | null
): ProviderSettings | null {
  if (!settings?.extraHeaders) return settings
  return {
    ...settings,
    extraHeaders: Object.fromEntries(
      Object.entries(settings.extraHeaders).map(([name, value]) => [
        name,
        typeof value === 'string' ? resolveHeaderPlaintext(tx, id, name, value) : value
      ])
    )
  }
}

function resolveHeaderPlaintext(tx: Pick<DbType, 'select'>, id: string, name: string, value: string): string {
  if (!isVaultRef(value)) return value
  try {
    return application.get('VaultService').getSecretTx(tx, providerHeader(id, name), value)
  } catch {
    // A missing secret already breaks this provider's reads; compare the stored ref rather than
    // failing the update, and let a false "changed" rotate evidence - the safe direction.
    return value
  }
}

/**
 * Read an incoming settings patch as the caller meant it: a masked value or a stored ref is the
 * renderer echoing what it was shown, not a new secret, so it stands for the previous plaintext.
 */
function resolveIncomingSettingsPlaintext(
  previous: ProviderSettings | null,
  incoming: Partial<ProviderSettings>
): Partial<ProviderSettings> {
  if (!incoming.extraHeaders) return incoming
  const previousHeaders = previous?.extraHeaders ?? {}
  return {
    ...incoming,
    extraHeaders: Object.fromEntries(
      Object.entries(incoming.extraHeaders).map(([name, value]) => [
        name,
        typeof value === 'string' && isCredentialPlaceholder(value) ? (previousHeaders[name] ?? value) : value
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
/** Settings that change what the probe actually sends. Labels, notes and billing do not. */
const REQUEST_CONFIGURATION_KEYS = [
  'streamOptions',
  'apiVersion',
  'cacheControl',
  'keepAliveTime',
  'rateLimit',
  'timeout',
  'extraHeaders'
] as const

function requestConfigurationChanged(
  before: Partial<ProviderSettings> | null | undefined,
  after: Partial<ProviderSettings> | null | undefined
): boolean {
  const pick = (settings: Partial<ProviderSettings> | null | undefined) =>
    JSON.stringify(REQUEST_CONFIGURATION_KEYS.map((key) => settings?.[key] ?? null))
  return pick(before) !== pick(after)
}

/**
 * Rotate every endpoint revision in a row. A request-configuration change is provider-wide - the
 * same headers, stream options and timeouts ride every endpoint - so the honest response is to
 * stale all of a provider's evidence rather than pretend one endpoint is unaffected. Only the
 * endpoints that own a revision rotate; an endpoint that inherits another's URL has none.
 */
function rotateEndpointRevisions(revisions: EndpointRevisions | null | undefined): EndpointRevisions | null {
  if (!revisions) return null
  return Object.fromEntries(Object.keys(revisions).map((endpointType) => [endpointType, uuidv4()])) as EndpointRevisions
}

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
    const stored = storedConfigs?.[ep]
    if (presetProviderId === null && stored?.adapterFamily !== undefined) {
      override.adapterFamily = stored.adapterFamily
    }
    // An endpoint the registry does not declare and that has no override or stored row has
    // nothing to keep; every other endpoint stays in the row as membership, with no revision
    // inside it - revisions live in their own column so a reset cannot take one with it.
    if (Object.keys(override).length === 0 && !presetConfig && !stored) continue
    result[ep] = override
  }
  return Object.keys(result).length > 0 ? result : null
}

/**
 * Work out the durable revision of every endpoint that owns a configuration.
 *
 * The set is the union of the submitted overrides, the registry's endpoints and the stored row, so
 * an endpoint that a PATCH omits - the reset-to-preset path - still gets an answer instead of
 * silently losing the revision its evidence depends on. A revision is kept only while the endpoint
 * supplies the same URL and dialect it did before; any change, including a reset back to the preset
 * URL, mints a new one. An endpoint with no URL of its own inherits another endpoint's at read
 * time, so it owns no identity and carries no revision.
 */
function projectEndpointRevisions(
  providerId: string,
  presetProviderId: string | null,
  configs: Partial<Record<EndpointType, EndpointConfigOverride>> | null | undefined,
  storedConfigs: Partial<Record<EndpointType, StoredEndpointConfigOverride>> | null | undefined,
  storedRevisions: EndpointRevisions | null | undefined
): EndpointRevisions | null {
  const presetConfigs = getDataService('ProviderRegistryService').getProviderPreset(
    providerId,
    ['endpointConfigs'],
    presetProviderId
  ).endpointConfigs
  const keys = new Set<string>([
    ...Object.keys(configs ?? {}),
    ...Object.keys(presetConfigs ?? {}),
    ...Object.keys(storedConfigs ?? {})
  ])
  const revisions: EndpointRevisions = {}
  for (const key of keys) {
    const ep = key as EndpointType
    const submitted = configs?.[ep]
    const preset = presetConfigs?.[ep]
    const stored = storedConfigs?.[ep]
    const effectiveUrl = submitted?.baseUrl ?? preset?.baseUrl
    if (effectiveUrl === undefined) continue
    const previousUrl = stored?.baseUrl ?? preset?.baseUrl
    const effectiveDialect = JSON.stringify({ ...preset?.dialect, ...submitted?.dialect })
    const previousDialect = JSON.stringify({ ...preset?.dialect, ...stored?.dialect })
    const kept = storedRevisions?.[ep]
    revisions[ep] = kept && previousUrl === effectiveUrl && previousDialect === effectiveDialect ? kept : uuidv4()
  }
  return Object.keys(revisions).length > 0 ? revisions : null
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
      providerRegistryService.mergeEndpointConfigs(
        row.endpointConfigs,
        row.providerId,
        row.presetProviderId,
        row.endpointRevisions
      ) ?? undefined,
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
    isEnabled: row.isEnabled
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

    const conditions: SQLWrapper[] = []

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

    return new Set(rows.filter((row) => isProviderIdentityAvailable(row)).map((row) => row.providerId))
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
        endpointRevisions: userProviderTable.endpointRevisions,
        defaultChatEndpoint: userProviderTable.defaultChatEndpoint
      })
      .from(userProviderTable)
      .where(inArray(userProviderTable.providerId, ids))
      .all()
    const contexts = new Map<string, ReasoningProviderContext>()
    for (const row of rows) {
      const metadata = getAvailableProviderMetadata(row)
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

    return row !== undefined && isProviderIdentityAvailable(row)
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

    assertProviderAvailable(row, providerId)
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

    assertProviderAvailable(result?.provider, providerId)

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
    const endpointRevisions = projectEndpointRevisions(
      dto.providerId,
      dto.presetProviderId ?? null,
      dto.endpointConfigs,
      null,
      null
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
            endpointRevisions,
            defaultChatEndpoint,
            apiKeys: storeProviderKeys(tx, dto.providerId, dto.apiKeys ?? []),
            authConfig: storeProviderAuth(tx, dto.providerId, dto.authConfig ?? null),
            providerSettings: storeProviderSettings(tx, dto.providerId, dto.providerSettings ?? null),
            isEnabled: false
          }
          return insertWithOrderKey(tx, userProviderTable, values, {
            pkColumn: userProviderTable.providerId,
            position: 'first'
          }) as UserProviderRow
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
          endpointConfigs: userProviderTable.endpointConfigs,
          endpointRevisions: userProviderTable.endpointRevisions,
          authConfig: userProviderTable.authConfig,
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
        updates.endpointRevisions = projectEndpointRevisions(
          providerId,
          current.presetProviderId,
          dto.endpointConfigs,
          current.endpointConfigs,
          current.endpointRevisions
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
        // A sensitive header is stored behind a ref built from the provider id and header name, so a
        // replaced secret stores identically and the post-store comparison below cannot see it.
        // Resolve both sides to plaintext before the vault write overwrites the previous value.
        const previousPlaintext = resolveProviderSettingsPlaintext(tx, providerId, current.providerSettings)
        const requestConfigurationChangedBeforeStore = requestConfigurationChanged(
          previousPlaintext,
          resolveIncomingSettingsPlaintext(previousPlaintext, updates.providerSettings)
        )
        updates.providerSettings = storeProviderSettings(
          tx,
          providerId,
          updates.providerSettings,
          current.providerSettings
        )
        // A change to what the probe sends has to stale evidence even when the URL, key and model
        // are untouched, which is the case a URL-only identity cannot see.
        if (
          requestConfigurationChangedBeforeStore ||
          requestConfigurationChanged(current.providerSettings, updates.providerSettings)
        ) {
          const rotated = rotateEndpointRevisions(updates.endpointRevisions ?? current.endpointRevisions)
          if (rotated) updates.endpointRevisions = rotated
        }
      }

      if (dto.isEnabled !== undefined) updates.isEnabled = dto.isEnabled

      const [updated] = tx
        .update(userProviderTable)
        .set(updates)
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      if (!updated) {
        throw DataApiErrorFactory.notFound('Provider', providerId)
      }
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

    assertProviderAvailable(row, providerId)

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
        .set({ apiKeys: updatedKeys })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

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
        .set({ apiKeys: normalizedApiKeys })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      if (!row) {
        throw DataApiErrorFactory.notFound('Provider', providerId)
      }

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
        .set({ apiKeys: nextKeyValue ? storeProviderKeys(tx, providerId, updatedKeys, existingKeys) : updatedKeys })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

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
   * Delete a provider. Canonical preset providers (where providerId === presetProviderId)
   * cannot be deleted. Switch any default models before deleting a user-created provider.
   */
  delete(providerId: string): void {
    assertManagedCherryProviderMutationAllowed(providerId, `delete provider ${providerId}`)

    const defaultModelIds = getUserDefaultModelIds()
    const providerModelIds: string[] = []
    let affectedSessionIds: string[] = []
    const referenceChanges = createModelDeletionReferenceChanges()
    const preferences = application.get('PreferenceService')
    const { deletedModelCount, redactionSettings } = application.get('DbService').withWriteTx((tx) => {
      const [provider] = tx
        .select(providerAvailabilityColumns)
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .limit(1)
        .all()

      assertProviderAvailable(provider, providerId)

      // Block deletion of canonical preset rows. `presetProviderId === providerId`
      // covers presets that group under themselves; the registry check also
      // covers presets that group under a different preset (e.g. zai → zhipu,
      // minimax-global → minimax) whose presetProviderId no longer equals their id.
      const providerRegistryService = getDataService('ProviderRegistryService')
      if (
        (provider.presetProviderId && provider.presetProviderId === providerId) ||
        (provider.presetProviderId !== null && providerRegistryService.isRegistryProvider(providerId))
      ) {
        throw DataApiErrorFactory.invalidOperation(`Cannot delete preset provider '${providerId}'`)
      }

      const models = tx
        .select({ id: userModelTable.id })
        .from(userModelTable)
        .where(eq(userModelTable.providerId, providerId))
        .all()

      providerModelIds.push(...models.map((model) => model.id))
      const defaultModel = providerModelIds.find((id) => defaultModelIds.has(id))
      if (defaultModel) {
        throw DataApiErrorFactory.invalidOperation(
          `delete provider ${providerId}`,
          `Select a different default model before removing ${defaultModel}`
        )
      }

      pinService.purgeForEntitiesTx(tx, 'model', providerModelIds)
      pluginStorageService.purgeForEntitiesTx(tx, 'model', providerModelIds)
      // Read affected session overrides before the provider-row delete: the FK
      // cascade clears agent_session.model (via user_model) inside this same tx.
      affectedSessionIds = [
        ...selectSessionsUsingModelsTx(tx, providerModelIds),
        ...clearDeletedLocalAgentModelsTx(tx, providerModelIds)
      ]
      clearDeletedModelReferencesTx(tx, providerModelIds, referenceChanges)

      // DB-only: drop the logo slot's ref (the file is preserved per the
      // file layer's policy). The FK cascade would also clear it on row delete;
      // the explicit clear keeps the intent local to this flow.
      clearSingleFileRefTx(tx, providerLogoFileRefTable, providerId)

      const deleted = tx
        .delete(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .returning({ providerId: userProviderTable.providerId })
        .all()

      if (deleted.length === 0) {
        throw DataApiErrorFactory.notFound('Provider', providerId)
      }

      application.get('VaultService').deleteSecretScopeTx(tx, 'providers', [providerId])
      return {
        deletedModelCount: models.length,
        redactionSettings: preferences.clearDeletedProviderExemptionsTx(tx, providerId)
      }
    })

    if (redactionSettings) {
      void preferences
        .syncCommittedValue('feature.redaction.settings', redactionSettings)
        .catch(() => logger.warn('Failed to sync redaction exemptions after provider deletion'))
    }
    if (deletedModelCount > 0) pinService.notifyPurged()
    notifyModelsDeleted(providerModelIds, affectedSessionIds, referenceChanges)

    logger.info('Deleted provider', { providerId })
  }

  move(providerId: string, anchor: OrderRequest): void {
    assertManagedCherryProviderMutationAllowed(providerId, `move provider ${providerId}`)
    this.assertAvailable(providerId)

    const db = application.get('DbService').getDb()

    try {
      db.transaction((tx) => {
        applyMoves(tx, userProviderTable, [{ id: providerId, anchor }], {
          pkColumn: userProviderTable.providerId
        })
      })
    } catch (error) {
      this.rethrowOrderError(error)
    }
    logger.info('Moved provider', { providerId, anchor })
  }

  reorder(moves: OrderBatchRequest['moves']): void {
    for (const move of moves) {
      assertManagedCherryProviderMutationAllowed(move.id, `move provider ${move.id}`)
      this.assertAvailable(move.id)
    }

    const db = application.get('DbService').getDb()

    try {
      db.transaction((tx) => {
        applyMoves(tx, userProviderTable, moves, {
          pkColumn: userProviderTable.providerId
        })
      })
    } catch (error) {
      this.rethrowOrderError(error)
    }
    logger.info('Reordered providers', { count: moves.length })
  }
}

export const providerService = new ProviderService()

registerDataService('ProviderService', providerService)
