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
import { type StoredEndpointConfigOverride, userProviderTable } from '@data/db/schemas/userProvider'
import { type SqliteErrorHandlers, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbType } from '@data/db/types'
import { getDataService, registerDataService } from '@data/services/dataServiceRegistry'
import {
  clearDeletedCompressionModelsTx,
  clearSessionsUsingLocalModelsTx,
  type CompressionModelChanges,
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

import { isRetiredProvider } from '../retiredProviders'
import { getCoHostedSiblingEndpoints, normalizePresetBaseUrlForComparison } from './utils/coHostedEndpoints'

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
  row: Pick<UserProviderRow, 'providerId' | 'presetProviderId' | 'endpointConfigs' | 'defaultChatEndpoint'>,
  metadata: ProviderDisplayMetadata
): ReasoningProviderContext {
  const providerRegistryService = getDataService('ProviderRegistryService')
  const effectiveDefaultChatEndpoint = row.defaultChatEndpoint ?? metadata.defaultChatEndpoint

  return {
    id: row.providerId,
    presetProviderId: row.presetProviderId,
    endpointConfigs:
      providerRegistryService.mergeEndpointConfigs(
        row.endpointConfigs,
        row.providerId,
        row.presetProviderId,
        effectiveDefaultChatEndpoint
      ) ?? undefined,
    defaultChatEndpoint: effectiveDefaultChatEndpoint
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
 *
 * Co-hosted delta (#27221): siblings sharing the preset primary host must not
 * freeze an inherited URL into the row. The main Host editor writes only the
 * primary, so the runtime snapshot it echoes still carries the sibling's old
 * (stale inherited) or new (same-as-primary) value — persisting either would
 * pin the sibling and defeat read-time inheritance on the next edit/reset.
 */
function projectEndpointConfigOverrides(
  configs: Partial<Record<EndpointType, EndpointConfigOverride>> | null | undefined,
  providerId: string,
  presetProviderId: string | null,
  storedConfigs?: Partial<Record<EndpointType, StoredEndpointConfigOverride>> | null,
  effectiveDefaultChatEndpoint?: EndpointType | null,
  // Creation DTOs are built only from non-empty form fields, so a present
  // entry is typed input rather than a runtime echo to delta-reduce.
  isCreation = false,
  // The row's stored default before this write, so echo/divergence checks
  // judge stored pins against the primary they were stored under — a PATCH
  // that promotes a distinct-host endpoint must not reclassify them.
  storedDefaultChatEndpoint?: EndpointType | null
): Partial<Record<EndpointType, StoredEndpointConfigOverride>> | null {
  if (!configs || Object.keys(configs).length === 0) return null

  // Registry baseline for delta reduction. Renderer PATCHes echo the merged
  // runtime snapshot, so without this every settings edit would re-freeze
  // registry baseUrls into the row and defeat the delta.
  const registryService = getDataService('ProviderRegistryService')
  const presetConfigs = registryService.getProviderPreset(
    providerId,
    ['endpointConfigs'],
    presetProviderId
  ).endpointConfigs
  const presetPrimary =
    registryService.getProviderDisplayMetadata(providerId, presetProviderId).defaultChatEndpoint ?? null
  // Prefer the effective default when the caller knows it (row override or
  // in-flight PATCH); fall back to the registry default when it has no
  // preset entry.
  const primary: EndpointType | null =
    effectiveDefaultChatEndpoint && presetConfigs?.[effectiveDefaultChatEndpoint]
      ? effectiveDefaultChatEndpoint
      : presetPrimary
  const coHostedSiblings = primary ? getCoHostedSiblingEndpoints(presetConfigs, primary) : new Set<EndpointType>()
  // Previous effective primary (the stored default before this write):
  // stored pins/mirrors are judged against it, since a promotion PATCH
  // changes `primary` without touching the sibling values it echoes.
  const previousPrimary: EndpointType | null =
    storedDefaultChatEndpoint && presetConfigs?.[storedDefaultChatEndpoint] ? storedDefaultChatEndpoint : presetPrimary
  const previousCoHostedSiblings = previousPrimary
    ? getCoHostedSiblingEndpoints(presetConfigs, previousPrimary)
    : new Set<EndpointType>()
  const incomingPrimaryBaseUrl = primary ? configs[primary]?.baseUrl : undefined
  const storedPrimaryBaseUrl = primary ? storedConfigs?.[primary]?.baseUrl : undefined
  const storedPreviousPrimaryBaseUrl = previousPrimary ? storedConfigs?.[previousPrimary]?.baseUrl : undefined
  const presetPrimaryBaseUrl = primary ? presetConfigs?.[primary]?.baseUrl : undefined
  // Effective primary for explicit-vendor detection: the in-flight primary
  // when the PATCH touches it, otherwise the currently stored primary.
  const effectivePrimaryBaseUrl = incomingPrimaryBaseUrl ?? storedPrimaryBaseUrl

  const result: Partial<Record<EndpointType, StoredEndpointConfigOverride>> = {}
  for (const [key, config] of Object.entries(configs)) {
    if (!config) continue
    const ep = key as EndpointType
    const presetConfig = presetConfigs?.[ep]
    const override: StoredEndpointConfigOverride = {}
    if (config.baseUrl !== undefined && config.baseUrl !== presetConfig?.baseUrl) override.baseUrl = config.baseUrl
    const storedSiblingBaseUrl = storedConfigs?.[ep]?.baseUrl
    const storedSiblingBaseUrlExplicit = storedConfigs?.[ep]?.baseUrlExplicit === true
    // Runtime sibling before this PATCH: a stored row value wins, else the
    // co-hosted inheritance from the previous primary's stored row, else the
    // preset. Inheritance only applies when the sibling was co-hosted with
    // the *previous* primary — an unrelated previous primary's host is not
    // this sibling's runtime value, so an echo of the preset must not look
    // like a change. An echoed sibling equal to that value was not edited here.
    const inheritedFromPreviousPrimaryBaseUrl = previousCoHostedSiblings.has(ep)
      ? storedPreviousPrimaryBaseUrl
      : undefined
    const preEditSiblingBaseUrl = storedSiblingBaseUrl ?? inheritedFromPreviousPrimaryBaseUrl ?? presetConfig?.baseUrl
    // Mirroring is judged against the *previous* primary row, and only when
    // the sibling was co-hosted with that primary: equality with an unrelated
    // primary's host is coincidence (e.g. a multiplexed proxy), not mirroring.
    // A sibling-only preset pin (no primary row stored) mirrors nothing and
    // is an explicit pin, not a frozen snapshot, and a promotion must not
    // reclassify a frozen snapshot (mirroring the previous primary) as
    // diverged merely because the new primary has no stored row.
    const storedSiblingMirrorsPreviousPrimary =
      previousCoHostedSiblings.has(ep) &&
      storedSiblingBaseUrl !== undefined &&
      storedPreviousPrimaryBaseUrl !== undefined &&
      normalizePresetBaseUrlForComparison(storedSiblingBaseUrl) ===
        normalizePresetBaseUrlForComparison(storedPreviousPrimaryBaseUrl)
    // An unchanged echo of a stored sibling pin that diverges from the
    // previous primary row (normalized comparison: read-time mirroring may
    // have normalized a trailing-slash variant away). This survives a
    // primary reset too: while the primary sits at the preset, the pin and
    // the inherited value coincide, but dropping the pin would make the
    // sibling inherit the *next* primary host instead of staying pinned.
    const echoesStoredDivergedSiblingPin =
      storedSiblingBaseUrl !== undefined &&
      !storedSiblingMirrorsPreviousPrimary &&
      normalizePresetBaseUrlForComparison(config.baseUrl) === normalizePresetBaseUrlForComparison(storedSiblingBaseUrl)
    // The sibling changed in this PATCH relative to its pre-edit runtime
    // value (normalized, so a trailing-slash-only difference from a mirrored
    // frozen row is still an unchanged echo, not an edit).
    const siblingChangedInPatch =
      normalizePresetBaseUrlForComparison(config.baseUrl) !== normalizePresetBaseUrlForComparison(preEditSiblingBaseUrl)
    // Explicitly re-selecting the preset host for a co-hosted sibling while
    // the primary stays custom is an intentional split (Request Configuration
    // drawer): the delta would otherwise drop it as catalog-equal and the
    // read-time inheritance would then replace it with the custom primary.
    // Preserve it so the sibling resolves to the vendor URL (#27843/3).
    // A first Host edit is not a split: the PATCH echoes the untouched preset
    // sibling from the runtime snapshot, so a change in this PATCH only
    // counts while the effective primary is custom — resetting the primary
    // to the preset still reverts inherited siblings. But an unchanged echo
    // of a stored pin that already diverged from the previous primary is
    // kept regardless of the new primary's grouping — even when a promotion
    // moves the effective primary out of the co-hosted group — or the next
    // primary move would silently re-host it. A stored sibling mirroring
    // the previous primary is a frozen snapshot echo, not a split. Without
    // this the first edit pins the preset sibling.
    // On creation there is no echo to reduce: the duplicate form submits
    // only non-empty fields, so a present catalog-equal sibling is typed
    // input and is preserved even though it equals the preset.
    const isCatalogEqualSiblingValue =
      override.baseUrl === undefined && config.baseUrl !== undefined && config.baseUrl === presetConfig?.baseUrl
    if (
      ep !== primary &&
      isCatalogEqualSiblingValue &&
      (echoesStoredDivergedSiblingPin ||
        (primary !== null &&
          coHostedSiblings.has(ep) &&
          (isCreation ||
            (effectivePrimaryBaseUrl !== undefined &&
              presetPrimaryBaseUrl !== undefined &&
              effectivePrimaryBaseUrl !== presetPrimaryBaseUrl &&
              siblingChangedInPatch))))
    ) {
      override.baseUrl = config.baseUrl
    }
    // Co-hosted siblings inherit the primary host at read time — drop the
    // echoed value instead of freezing it, unless the row already holds a
    // diverged sibling override (user diverged it via Request Configuration).
    if (primary && ep !== primary && coHostedSiblings.has(ep) && override.baseUrl !== undefined) {
      if (storedSiblingBaseUrl === undefined) {
        // A PATCH without the primary (e.g. Responses-only replacement) is
        // not a Host-editor echo: never treat its sibling as stale (#27843/1).
        // Both drops below apply only to an unchanged echo of the pre-edit
        // runtime value: a sibling changed in this PATCH (e.g. a drawer save
        // that promotes this endpoint, moves the primary, and explicitly sets
        // the sibling to the stored or incoming primary host) is typed input,
        // not an echo, even when it coincides with a primary host.
        if (
          !isCreation &&
          !siblingChangedInPatch &&
          incomingPrimaryBaseUrl !== undefined &&
          normalizePresetBaseUrlForComparison(override.baseUrl) ===
            normalizePresetBaseUrlForComparison(incomingPrimaryBaseUrl)
        ) {
          // Same-as-primary echo: inherited, not an explicit pin. Creation
          // entries are typed form input, never echoes, so they stay.
          delete override.baseUrl
        } else if (
          !siblingChangedInPatch &&
          incomingPrimaryBaseUrl !== undefined &&
          storedPrimaryBaseUrl !== undefined &&
          normalizePresetBaseUrlForComparison(override.baseUrl) ===
            normalizePresetBaseUrlForComparison(storedPrimaryBaseUrl)
        ) {
          // Stale inherited value from the previous primary host (main Host
          // editor spreads the runtime snapshot and overwrites only the
          // primary) — drop so the sibling follows the new primary.
          delete override.baseUrl
        }
        // Otherwise the sibling diverges from both the current primary and
        // the previous primary: an explicit Request Configuration edit — keep.
      } else if (
        // Historical frozen snapshot: the unchanged echo mirrors the previous
        // primary row (both froze at the seed-time catalog host) while the
        // primary moves. Dropping it lets read-time inheritance follow the
        // new primary instead of leaking requests to the old catalog host.
        // Mirroring is judged against the *previous* primary, not the new
        // one: equality with the promoted endpoint's stored row is
        // coincidence when the sibling was not co-hosted with the previous
        // primary (e.g. Anthropic promoted out, Chat promoted back and
        // moved), so an explicit pin at that host survives the promotion
        // instead of silently inheriting the next primary host. A diverged
        // stored pin, or a sibling changed in this PATCH, is kept. The
        // exception is a within-group swap, where the sibling *was* the
        // previous primary: its row is the primary row the new primary
        // mirrored, so its unchanged echo is still a frozen snapshot.
        !storedSiblingBaseUrlExplicit &&
        (storedSiblingMirrorsPreviousPrimary || ep === previousPrimary) &&
        !siblingChangedInPatch &&
        incomingPrimaryBaseUrl !== undefined &&
        storedPrimaryBaseUrl !== undefined &&
        normalizePresetBaseUrlForComparison(config.baseUrl) ===
          normalizePresetBaseUrlForComparison(storedSiblingBaseUrl) &&
        normalizePresetBaseUrlForComparison(override.baseUrl) ===
          normalizePresetBaseUrlForComparison(storedPrimaryBaseUrl) &&
        normalizePresetBaseUrlForComparison(incomingPrimaryBaseUrl) !==
          normalizePresetBaseUrlForComparison(storedPrimaryBaseUrl)
      ) {
        delete override.baseUrl
      }
    }
    // Leaving the co-hosted group by promotion: an unchanged echo of the
    // previous primary's host is not an explicit pin, so drop it and let the
    // sibling resolve to the current catalog host instead of leaking to the
    // seed-time (frozen snapshot) or previous-primary (live inherited) host.
    // The inherited case has no stored sibling row: the drawer seeded the
    // read-time inherited value, and merely promoting another endpoint must
    // not freeze it. A diverged stored pin (kept above) and a sibling
    // changed in this PATCH are unaffected.
    if (
      !isCreation &&
      primary !== null &&
      previousPrimary !== null &&
      primary !== previousPrimary &&
      ep !== primary &&
      ep !== previousPrimary &&
      previousCoHostedSiblings.has(ep) &&
      !coHostedSiblings.has(ep) &&
      !storedSiblingBaseUrlExplicit &&
      !siblingChangedInPatch &&
      (storedSiblingMirrorsPreviousPrimary || storedSiblingBaseUrl === undefined) &&
      override.baseUrl !== undefined
    ) {
      delete override.baseUrl
    }
    // Record explicit ownership when this write leaves a surviving co-hosted
    // sibling pin equal to the incoming primary. A typed change, a creation
    // entry, an unchanged echo of a stored pin that diverged from the previous
    // primary, and a previously marked pin carried through are all user input,
    // not echoes; but a pin that still diverges from the primary needs no
    // marker yet — the
    // later write that moves the primary onto it observes the divergence and
    // stamps it then. Without stamping at the moment the rows start mirroring
    // each other, the pin would be misclassified as a frozen snapshot on the
    // next primary move and deleted, silently re-hosting the sibling on the
    // new primary. Mirroring legacy rows that merely survive because the
    // primary did not move are deliberately left unmarked so they still drop
    // later as frozen snapshots.
    if (
      override.baseUrl !== undefined &&
      ep !== primary &&
      (coHostedSiblings.has(ep) || previousCoHostedSiblings.has(ep)) &&
      incomingPrimaryBaseUrl !== undefined &&
      normalizePresetBaseUrlForComparison(override.baseUrl) ===
        normalizePresetBaseUrlForComparison(incomingPrimaryBaseUrl) &&
      (storedSiblingBaseUrlExplicit || siblingChangedInPatch || echoesStoredDivergedSiblingPin || isCreation)
    ) {
      override.baseUrlExplicit = true
    }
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
  preloadedLogoFileId?: FileEntryId | null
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
    ...row.providerSettings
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
    // Co-hosted siblings (#27221) inherit the user's primary host here.
    endpointConfigs:
      providerRegistryService.mergeEndpointConfigs(
        row.endpointConfigs,
        row.providerId,
        row.presetProviderId,
        row.defaultChatEndpoint ?? presetMetadata.defaultChatEndpoint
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

    return rowToRuntimeProvider(result.provider, undefined, result.logoFileId ?? null)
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

    const presetMetadata = getDataService('ProviderRegistryService').getProviderDisplayMetadata(
      dto.providerId,
      dto.presetProviderId ?? null
    )
    const endpointConfigs = projectEndpointConfigOverrides(
      dto.endpointConfigs,
      dto.providerId,
      dto.presetProviderId ?? null,
      undefined,
      dto.defaultChatEndpoint ?? presetMetadata.defaultChatEndpoint ?? null,
      true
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
            apiKeys: dto.apiKeys ?? [],
            authConfig: dto.authConfig ?? null,
            providerSettings: dto.providerSettings ?? null,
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
          providerSettings: userProviderTable.providerSettings,
          defaultChatEndpoint: userProviderTable.defaultChatEndpoint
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
      // Co-hosted siblings (#27221) inherit the primary host, so an echoed
      // inherited URL must not freeze into the row.
      if (dto.endpointConfigs !== undefined) {
        const effectiveDefaultChatEndpoint = dto.defaultChatEndpoint ?? current.defaultChatEndpoint ?? null
        updates.endpointConfigs = projectEndpointConfigOverrides(
          dto.endpointConfigs,
          providerId,
          current.presetProviderId,
          current.endpointConfigs,
          effectiveDefaultChatEndpoint,
          false,
          current.defaultChatEndpoint ?? null
        )
      }
      if (dto.authConfig !== undefined) updates.authConfig = dto.authConfig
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

  batchUpsertTx(tx: Pick<DbType, 'select' | 'insert'>, providers: NewUserProviderInput[]): number {
    const existing = tx.select({ providerId: userProviderTable.providerId }).from(userProviderTable).all()
    const existingIds = new Set(existing.map((row) => row.providerId))
    const newProviders = providers.filter((provider) => !existingIds.has(provider.providerId))

    if (newProviders.length === 0) return 0

    insertManyWithOrderKey(tx, userProviderTable, newProviders, {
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

    const allKeys = readStoredApiKeys(row)
    if (override !== undefined) {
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
  getApiKeys(providerId: string, options: { enabled?: boolean } = {}): ApiKeyEntry[] {
    const db = application.get('DbService').getDb()
    const [row] = db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).limit(1).all()

    assertProviderAvailable(row, providerId)

    const apiKeys = readStoredApiKeys(row)
    return options.enabled ? apiKeys.filter((k) => k.isEnabled) : apiKeys
  }

  /**
   * Get full auth config (includes sensitive credentials).
   */
  getAuthConfig(providerId: string): AuthConfig | null {
    const db = application.get('DbService').getDb()
    const [row] = db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).limit(1).all()

    assertProviderAvailable(row, providerId)

    return row.authConfig ?? null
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
      if (existingKeys.some((k) => k.key === key)) {
        return { provider: rowToRuntimeProvider(row), added: false }
      }

      const newEntry = {
        id: uuidv4(),
        key,
        ...(label ? { label } : {}),
        isEnabled: true
      }

      const updatedKeys = [...existingKeys, newEntry]

      const [updated] = tx
        .update(userProviderTable)
        .set({ apiKeys: updatedKeys })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      return { provider: rowToRuntimeProvider(updated), added: true }
    })

    if (added) {
      logger.info('Added API key to provider', { providerId })
    } else {
      logger.info('API key already exists, skipping', { providerId })
    }

    return provider
  }

  /**
   * Replace the full API key list via the dedicated API-key resource.
   */
  replaceApiKeys(providerId: string, apiKeys: ApiKeyEntry[]): Provider {
    assertManagedCherryProviderMutationAllowed(providerId, `replace API keys for provider ${providerId}`)

    const db = application.get('DbService').getDb()
    const provider = db.transaction((tx) => {
      const [current] = tx
        .select(providerAvailabilityColumns)
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .limit(1)
        .all()

      assertProviderAvailable(current, providerId)

      const normalizedApiKeys = normalizeApiKeyEntries(apiKeys)
      const [row] = tx
        .update(userProviderTable)
        .set({ apiKeys: normalizedApiKeys })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      if (!row) {
        throw DataApiErrorFactory.notFound('Provider', providerId)
      }

      return rowToRuntimeProvider(row)
    })

    logger.info('Replaced provider API keys', { providerId, count: apiKeys.length })

    return provider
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
      if (updates.key !== undefined && !nextKeyValue) {
        throw DataApiErrorFactory.validation({ key: ['API key cannot be empty'] })
      }

      if (nextKeyValue && existingKeys.some((entry, index) => index !== keyIndex && entry.key === nextKeyValue)) {
        throw DataApiErrorFactory.conflict('API key already exists', 'API key')
      }

      const updatedKeys = existingKeys.map((entry, index) => {
        if (index !== keyIndex) {
          return entry
        }

        const updatedEntry = {
          ...entry,
          ...(updates.isEnabled !== undefined ? { isEnabled: updates.isEnabled } : {}),
          ...(nextKeyValue ? { key: nextKeyValue } : {})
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
        .set({ apiKeys: updatedKeys })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      return rowToRuntimeProvider(updated)
    })

    logger.info('Updated API key', { providerId, keyId, changes: Object.keys(updates) })

    return provider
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

      const [updated] = tx
        .update(userProviderTable)
        .set({ apiKeys: updatedKeys })
        .where(eq(userProviderTable.providerId, providerId))
        .returning()
        .all()

      return rowToRuntimeProvider(updated)
    })

    logger.info('Deleted API key from provider', { providerId, keyId })

    return provider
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
    const compressionChanges: CompressionModelChanges = { assistantIds: [] }
    const deletedModelCount = application.get('DbService').withWriteTx((tx) => {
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
        ...clearSessionsUsingLocalModelsTx(tx, providerModelIds)
      ]
      clearDeletedCompressionModelsTx(tx, providerModelIds, compressionChanges)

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

      return models.length
    })

    if (deletedModelCount > 0) pinService.notifyPurged()
    notifyModelsDeleted(providerModelIds, affectedSessionIds, compressionChanges)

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
