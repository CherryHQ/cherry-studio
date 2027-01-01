/**
 * Model Service - handles model CRUD operations
 *
 * Provides business logic for:
 * - Model CRUD operations
 * - Row to Model conversion
 * - Registry import support
 */

import { createHash } from 'node:crypto'

import { and, asc, eq, inArray, isNotNull, isNull, type SQL } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'
import * as z from 'zod'

import { application } from '@application'
import type { ModelLookupResult } from '@cherrystudio/provider-registry'
import { inferReasoningOwnedBy, REASONING_FORMAT_PROFILES } from '@cherrystudio/provider-registry'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { appStateTable } from '@data/db/schemas/appState'
import type { InsertUserModelRow, UserModelRow } from '@data/db/schemas/userModel'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { defaultHandlersFor, type SqliteErrorHandlers, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx, DbType } from '@data/db/types'
import { type PresetDefaultModelReference, presetDefaultModelReference } from '@data/preferenceSyncReferences'
import {
  archiveModelSyncConflict,
  discardPendingModelReferences,
  discardModelSettingsForPurge,
  enqueueSyncRecord,
  findFrozenSyncEdit,
  getSyncModelLocalId,
  getSyncModelWireId,
  getSyncProviderLocalId,
  getSyncProviderWireId,
  isModelLifecycleSyncRecord,
  isModelSettingSyncRecord,
  isModelSyncRecord,
  isSyncEntityTracked,
  isPresetModelSyncRecord,
  modelSettingId,
  markSyncModelRemoved,
  portableProviderUrl,
  overlayPresetModelOverrides,
  type PreferenceSyncState,
  presetModelOverrides,
  presetModelSyncId,
  readPreferenceSyncState,
  type SyncModel,
  type SyncModelLifecycle,
  type SyncModelSetting,
  type SyncPresetModel,
  syncModel,
  syncModelConfiguration,
  syncModelLifecycle,
  syncModelSetting,
  syncPresetModel,
  writePreferenceSyncState
} from '@data/preferenceSyncState'
import { registerDataService } from '@data/services/dataServiceRegistry'
import {
  clearDeletedLocalAgentModelsTx,
  clearDeletedModelReferencesTx,
  createModelDeletionReferenceChanges,
  getUserDefaultModelIds,
  assertModelsNotUsedByKnowledgeBasesTx,
  createLifecycleDeletionEffects,
  findModelsUsedByKnowledgeBasesTx,
  type LifecycleDeletionEffects,
  notifyLifecycleDeletionEffects,
  notifyModelsDeleted,
  selectSessionsUsingModelsTx
} from '@data/services/modelDeletionEffects'
import { pinService } from '@data/services/PinService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import {
  createCustomModel,
  inferCustomModelReasoning,
  matchesModelPricingBaseline,
  mergePresetModel,
  projectRuntimeReasoning,
  providerRegistryService,
  type ReasoningProviderContext,
  type ResolvedReasoningProfile,
  type ResolvedServiceTierControl
} from '@data/services/ProviderRegistryService'
import {
  isProviderIdentityAvailable,
  providerAvailabilityColumns,
  providerService
} from '@data/services/ProviderService'
import { insertManyWithOrderKey } from '@data/services/utils/orderKey'
import { timestampToISOOrUndefined } from '@data/services/utils/rowMappers'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type {
  CreateModelDto,
  DeleteModelQuery,
  RestoreModelDto,
  ListModelsQuery,
  ModelSyncConflict,
  ModelSyncConflictField,
  ResolveModelSyncConflictDto,
  UpdateModelDto
} from '@shared/data/api/schemas/models'
import {
  CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
  CHERRYAI_PROVIDER_ID,
  isManagedCherryAiDefaultModel
} from '@shared/data/presets/cherryai'
import {
  LOCAL_LLM_PROVIDER_ID,
  localLlmCapabilities,
  type LocalLlmModel,
  localLlmUniqueModelId
} from '@shared/data/presets/localLlm'
import type {
  EndpointType,
  Modality,
  Model,
  ModelCapability,
  RuntimeModelPricing,
  RuntimeParameterSupport,
  RuntimeReasoning
} from '@shared/data/types/model'
import {
  createUniqueModelId,
  MODEL_CAPABILITY,
  parseUniqueModelId,
  ReasoningConfigSchema,
  UNIQUE_MODEL_ID_SEPARATOR,
  UniqueModelIdSchema
} from '@shared/data/types/model'
import {
  getRawModelId,
  isAvailablePaintingModel,
  isGenerateImageModel,
  isNonChatModel,
  projectModelParameterSupport
} from '@shared/utils/model'
import { isOllamaProvider, isSupportedOpenRouterChatModel } from '@shared/utils/provider'

const logger = loggerService.withContext('DataApi:ModelService')
const SQLITE_INARRAY_CHUNK = 500

function syncModelCore({
  name,
  capabilities,
  supportsStreaming,
  contextWindow,
  maxInputTokens,
  maxOutputTokens
}: UserModelRow) {
  return { name, capabilities, supportsStreaming, contextWindow, maxInputTokens, maxOutputTokens }
}

function displayModelConflictValue(value: unknown): string {
  if (typeof value === 'string' && value) return value
  if (value === undefined) return ''
  return JSON.stringify(value, null, 2)
}

function conflictFieldsToPublish(
  local: Record<string, unknown> | undefined,
  remote: Record<string, unknown> | undefined,
  keepLocal: boolean
) {
  return Object.fromEntries(
    Object.entries(local ?? {}).filter(([field, value]) =>
      keepLocal ? !isEqual(value, remote?.[field]) : !remote || !Object.hasOwn(remote, field)
    )
  )
}

const savedModelConfiguration = z.strictObject({ binding: z.string(), preference: syncModel })
const savedModelConfigurationKey = (key: SyncModel['key']) => `sync.model-identity-previous.v1.${key}`

function linkPresetModelFields(state: PreferenceSyncState, record: SyncPresetModel): void {
  const {
    key,
    value: { overrides }
  } = record
  const fields = Object.keys(overrides) as Array<keyof typeof overrides>
  state.linkedPresetModelFields[key] = [...new Set([...(state.linkedPresetModelFields[key] ?? []), ...fields])]
}

/**
 * Model rows joined to their provider's identity columns, so retired provider filtering
 * is decided from this one query. Every `user_model` row has a provider row (FK,
 * ON DELETE CASCADE), so the inner join drops nothing.
 */
function selectWithProviderIdentity(tx: Pick<DbType, 'select'>) {
  return tx
    .select({
      model: userModelTable,
      ...providerAvailabilityColumns
    })
    .from(userModelTable)
    .innerJoin(userProviderTable, eq(userProviderTable.providerId, userModelTable.providerId))
}

/** Reason string for DataApiError when deleting a model currently set as a user default */
const MODEL_IN_USE_AS_DEFAULT_REASON = 'model is in use as the default model'

const PRESET_DELTA_FIELDS = [
  'name',
  'description',
  'group',
  'capabilities',
  'inputModalities',
  'outputModalities',
  'endpointTypes',
  'contextWindow',
  'maxInputTokens',
  'maxOutputTokens',
  'supportsStreaming',
  'parameters',
  'pricing'
] as const

type PresetDeltaField = (typeof PRESET_DELTA_FIELDS)[number]

const PRESET_DELTA_FIELD_SET: ReadonlySet<string> = new Set(PRESET_DELTA_FIELDS)

function isPresetDeltaField(field: string): field is PresetDeltaField {
  return PRESET_DELTA_FIELD_SET.has(field)
}

/** Throw INVALID_OPERATION if the model is currently set as a user default. */
function assertModelNotUsedAsDefaultModel(uniqueModelId: string, operation: string): void {
  if (getUserDefaultModelIds().has(uniqueModelId)) {
    throw DataApiErrorFactory.invalidOperation(operation, MODEL_IN_USE_AS_DEFAULT_REASON)
  }
}

function assertManagedCherryAiDefaultModelPatchAllowed(providerId: string, modelId: string, dto: UpdateModelDto): void {
  if (!isManagedCherryAiDefaultModel(providerId, modelId) || Object.keys(dto).length === 0) {
    return
  }

  assertManagedCherryAiDefaultModelMutationAllowed(providerId, modelId, `update model ${providerId}/${modelId}`)
}

function assertManagedCherryAiDefaultModelMutationAllowed(
  providerId: string,
  modelId: string,
  operation: string
): void {
  if (!isManagedCherryAiDefaultModel(providerId, modelId)) {
    return
  }

  throw DataApiErrorFactory.invalidOperation(operation, 'managed CherryAI default model cannot be modified')
}

function assertProvidersAvailable(providerIds: Iterable<string>): void {
  const uniqueIds = [...new Set(providerIds)]
  if (uniqueIds.length === 0) return
  const available = providerService.listAvailableProviderIds(uniqueIds)
  const missing = uniqueIds.find((providerId) => !available.has(providerId))
  if (missing !== undefined) {
    throw DataApiErrorFactory.notFound('Provider', missing)
  }
}

/**
 * Registry data for model creation.
 * Must stay in sync with the return type of {@link ProviderRegistryService.lookupModel}.
 * Defined explicitly (not via ReturnType) to avoid a circular import.
 */
type CreateModelRegistryData = ModelLookupResult & {
  providerModel?: Model
  reasoningProfile: ResolvedReasoningProfile
  serviceTierControl?: ResolvedServiceTierControl
}

type ReconcileRemovalFilterResult = {
  toRemove: string[]
  presetBackedRemovalIds: Set<string>
}

/**
 * Subset of user-row fields that can override registry-derived baseline values.
 *
 * Status fields (`isEnabled`, `isHidden`) are intentionally excluded: they are
 * user state managed via `PATCH /models/:id`, not preset baseline overrides.
 * They are stored independently from registry-backed configuration.
 */
export interface UserModelOverlay {
  name?: string | null
  description?: string | null
  group?: string | null
  capabilities?: ModelCapability[] | null
  inputModalities?: Modality[] | null
  outputModalities?: Modality[] | null
  endpointTypes?: EndpointType[] | null
  contextWindow?: number | null
  maxInputTokens?: number | null
  maxOutputTokens?: number | null
  supportsStreaming?: boolean | null
  parameterSupport?: RuntimeParameterSupport | null
  pricing?: RuntimeModelPricing | null
  // Persisted reasoning rows may have optional fields the runtime type requires;
  // applyUserOverlay narrows it via cast on copy.
  reasoning?: Partial<RuntimeReasoning> | null
}

/**
 * Apply user-row values on top of a registry-derived baseline Model.
 *
 * Composed with `providerRegistryService.mergePresetModel` to produce the
 * final merged Model: the registry service handles preset → override
 * resolution, and this overlay handles user precedence. `undefined` / `null`
 * mean "not set"; explicit empty strings and arrays are preserved.
 */
export function applyUserOverlay(baseline: Model, overlay: UserModelOverlay): Model {
  const result: Model = { ...baseline }

  if (overlay.capabilities != null) {
    result.capabilities = [...overlay.capabilities]
  }
  if (overlay.endpointTypes != null) {
    result.endpointTypes = [...overlay.endpointTypes]
  }
  if (overlay.inputModalities != null) {
    result.inputModalities = [...overlay.inputModalities]
  }
  if (overlay.outputModalities != null) {
    result.outputModalities = [...overlay.outputModalities]
  }
  if (overlay.name != null) {
    result.name = overlay.name
  }
  if (overlay.description != null) {
    result.description = overlay.description
  }
  if (overlay.contextWindow != null) {
    result.contextWindow = overlay.contextWindow
  }
  if (overlay.maxInputTokens != null) {
    result.maxInputTokens = overlay.maxInputTokens
  }
  if (overlay.maxOutputTokens != null) {
    result.maxOutputTokens = overlay.maxOutputTokens
  }
  if (overlay.reasoning) {
    result.reasoning = overlay.reasoning as RuntimeReasoning
  }
  if (overlay.supportsStreaming != null) {
    result.supportsStreaming = overlay.supportsStreaming
  }
  if (overlay.group != null) {
    result.group = overlay.group
  }
  if (overlay.parameterSupport != null) {
    result.parameterSupport = overlay.parameterSupport
  }
  if (overlay.pricing != null) {
    result.pricing = overlay.pricing
  }

  return result
}

export interface CreateModelInput {
  dto: CreateModelDto
  registryData?: CreateModelRegistryData
}

interface ProviderModelReconcilePayload {
  toAdd: CreateModelInput[]
  toRemove: string[]
  ollamaVisionIds?: string[]
}

interface ProviderModelReconcileResult {
  models: Model[]
  deletedIds: string[]
}

type NewUserModelInput = Omit<InsertUserModelRow, 'orderKey'>

function createModelsSqliteHandlers(values: NewUserModelInput[]): SqliteErrorHandlers {
  const providerIds = [...new Set(values.map((value) => value.providerId))]
  const identifier =
    values.length === 1 ? `${values[0].providerId}/${values[0].modelId}` : `batch(${values.length} items)`
  const uniqueMessage =
    values.length === 1 ? `Model '${identifier}' already exists` : 'One or more models already exist'

  return {
    ...defaultHandlersFor('Model', identifier),
    unique: () => DataApiErrorFactory.conflict(uniqueMessage, 'Model'),
    foreignKey: () =>
      DataApiErrorFactory.notFound('Provider', providerIds.length === 1 ? providerIds[0] : providerIds.join(', '))
  }
}

function deleteModelsSqliteHandlers(identifier: string): SqliteErrorHandlers {
  return {
    foreignKey: () =>
      DataApiErrorFactory.invalidOperation(`delete model ${identifier}`, 'model is in use by a knowledge base')
  } satisfies SqliteErrorHandlers
}

/**
 * Mapping from UpdateModelDto field → DB column for the update path.
 * Entries are either a shared key name, or [dtoKey, dbColumn] when names differ.
 * Exported for test coverage — ensures no DTO field is silently dropped.
 */
export const UPDATE_MODEL_FIELD_MAP: Array<keyof UpdateModelDto | [keyof UpdateModelDto, keyof InsertUserModelRow]> = [
  'name',
  'description',
  'group',
  'capabilities',
  'inputModalities',
  'outputModalities',
  'endpointTypes',
  ['parameterSupport', 'parameters'],
  'reasoning',
  'supportsStreaming',
  'contextWindow',
  'maxInputTokens',
  'maxOutputTokens',
  'pricing',
  'customParameters',
  'isEnabled',
  'isHidden',
  'isDeprecated',
  'notes'
]

function mergeUserReasoning(
  existing: InsertUserModelRow['reasoning'],
  patch: UpdateModelDto['reasoning']
): InsertUserModelRow['reasoning'] {
  if (patch?.defaultEffort === undefined) return existing ?? null
  const reasoning = { ...existing }
  if (patch.defaultEffort === null) delete reasoning.defaultEffort
  else reasoning.defaultEffort = patch.defaultEffort
  return Object.keys(reasoning).length ? reasoning : null
}

/** Convert CreateModelDto to an InsertUserModelRow (shared by preset and custom paths). */
function dtoToNewUserModel(dto: CreateModelDto): NewUserModelInput {
  return {
    id: createUniqueModelId(dto.providerId, dto.modelId),
    providerId: dto.providerId,
    modelId: dto.modelId,
    presetModelId: null,
    name: dto.name ?? dto.modelId,
    description: dto.description ?? null,
    group: dto.group ?? null,
    capabilities: dto.capabilities ?? [],
    inputModalities: dto.inputModalities ?? null,
    inputModalitiesExplicit: dto.inputModalities !== undefined,
    outputModalities: dto.outputModalities ?? null,
    endpointTypes: dto.endpointTypes ?? null,
    contextWindow: dto.contextWindow ?? null,
    maxInputTokens: dto.maxInputTokens ?? null,
    maxOutputTokens: dto.maxOutputTokens ?? null,
    supportsStreaming: dto.supportsStreaming ?? true,
    reasoning: null,
    parameters: dto.parameterSupport ?? null,
    pricing: dto.pricing ?? null,
    customParameters: dto.customParameters ?? null,
    isEnabled: true,
    isHidden: false
  }
}

function dtoKeyToDbKey(key: keyof UpdateModelDto): string {
  const mapping = UPDATE_MODEL_FIELD_MAP.find((entry) => (Array.isArray(entry) ? entry[0] === key : false))
  return mapping && Array.isArray(mapping) ? mapping[1] : key
}

function getBaselineField(model: Model, field: PresetDeltaField): unknown {
  if (field === 'parameters') return model.parameterSupport
  return model[field as keyof Model]
}

function matchesBaseline(value: unknown, baseline: unknown, field: PresetDeltaField): boolean {
  if (field === 'pricing') {
    return matchesModelPricingBaseline(value, baseline)
  }
  return isEqual(value, baseline)
}

function collectPresetDeltaFields(dto: CreateModelDto | UpdateModelDto, baseline: Model | null): PresetDeltaField[] {
  const deltaFields = new Set<PresetDeltaField>()

  for (const key of Object.keys(dto) as (keyof UpdateModelDto)[]) {
    const field = dtoKeyToDbKey(key)
    if (!isPresetDeltaField(field)) continue

    const value = dto[key]
    if (value === undefined) continue
    if (!baseline || !matchesBaseline(value, getBaselineField(baseline, field), field)) {
      deltaFields.add(field)
    }
  }

  return [...deltaFields]
}

function presetDeltaToNewUserModel(
  dto: CreateModelDto,
  presetModelId: string,
  deltaFields: readonly PresetDeltaField[]
): NewUserModelInput {
  const fields = new Set(deltaFields)
  return {
    id: createUniqueModelId(dto.providerId, dto.modelId),
    providerId: dto.providerId,
    modelId: dto.modelId,
    presetModelId,
    name: fields.has('name') ? (dto.name ?? null) : null,
    description: fields.has('description') ? (dto.description ?? null) : null,
    group: fields.has('group') ? (dto.group ?? null) : null,
    capabilities: fields.has('capabilities') ? (dto.capabilities ?? null) : null,
    inputModalities: fields.has('inputModalities') ? (dto.inputModalities ?? null) : null,
    inputModalitiesExplicit: fields.has('inputModalities'),
    outputModalities: fields.has('outputModalities') ? (dto.outputModalities ?? null) : null,
    endpointTypes: fields.has('endpointTypes') ? (dto.endpointTypes ?? null) : null,
    contextWindow: fields.has('contextWindow') ? (dto.contextWindow ?? null) : null,
    maxInputTokens: fields.has('maxInputTokens') ? (dto.maxInputTokens ?? null) : null,
    maxOutputTokens: fields.has('maxOutputTokens') ? (dto.maxOutputTokens ?? null) : null,
    supportsStreaming: fields.has('supportsStreaming') ? (dto.supportsStreaming ?? null) : null,
    reasoning: mergeUserReasoning(null, dto.reasoning),
    parameters: fields.has('parameters') ? (dto.parameterSupport ?? null) : null,
    pricing: fields.has('pricing') ? (dto.pricing ?? null) : null,
    customParameters: dto.customParameters ?? null,
    isEnabled: true,
    isHidden: false
  }
}

function applyStoredPresetDeltas(baseline: Model, row: UserModelRow): Model {
  return applyUserOverlay(baseline, {
    name: row.name,
    description: row.description,
    group: row.group,
    capabilities: row.capabilities,
    inputModalities: row.inputModalities,
    outputModalities: row.outputModalities,
    endpointTypes: row.endpointTypes,
    contextWindow: row.contextWindow,
    maxInputTokens: row.maxInputTokens,
    maxOutputTokens: row.maxOutputTokens,
    supportsStreaming: row.supportsStreaming,
    parameterSupport: projectModelParameterSupport(row.parameters),
    pricing: row.pricing
  })
}

/** Convert a complete custom-model row to a runtime entity. */
type CompleteCustomModelRow = UserModelRow & {
  presetModelId: null
  name: string
  capabilities: ModelCapability[]
  supportsStreaming: boolean
}

function assertCompleteCustomModelRow(row: UserModelRow): asserts row is CompleteCustomModelRow {
  if (row.presetModelId !== null || row.name === null || row.capabilities === null || row.supportsStreaming === null) {
    throw new Error(`Custom model row '${row.id}' violates user_model_custom_config_check`)
  }
}

function hasExplicitInputModalities(
  row: Pick<UserModelRow, 'inputModalities' | 'inputModalitiesExplicit' | 'capabilities' | 'presetModelId'>
): boolean {
  // Migrated saved Vision/Audio/Video choices can predate the modalities column.
  // Custom rows store complete user config. Preset capability deltas can also
  // contain inherited modalities, so they cannot prove saved modality intent.
  const legacySelection =
    row.presetModelId === null &&
    row.inputModalities === null &&
    row.capabilities?.some(
      (capability) =>
        capability === MODEL_CAPABILITY.IMAGE_RECOGNITION ||
        capability === MODEL_CAPABILITY.AUDIO_RECOGNITION ||
        capability === MODEL_CAPABILITY.VIDEO_RECOGNITION
    )
  return (
    row.inputModalitiesExplicit ||
    (row.inputModalities !== null && row.inputModalities.length > 0) ||
    Boolean(legacySelection)
  )
}

function customRowToRuntimeModel(row: UserModelRow): Model {
  assertCompleteCustomModelRow(row)
  const reasoning = row.reasoning ? ReasoningConfigSchema.parse(row.reasoning) : undefined

  return {
    id: createUniqueModelId(row.providerId, row.modelId),
    providerId: row.providerId,
    apiModelId: row.modelId,
    presetModelId: row.presetModelId,
    name: row.name,
    description: row.description ?? undefined,
    group: row.group ?? undefined,
    capabilities: row.capabilities,
    inputModalities: row.inputModalities ?? undefined,
    outputModalities: row.outputModalities ?? undefined,
    contextWindow: row.contextWindow ?? undefined,
    maxInputTokens: row.maxInputTokens ?? undefined,
    maxOutputTokens: row.maxOutputTokens ?? undefined,
    endpointTypes: row.endpointTypes ?? undefined,
    supportsStreaming: row.supportsStreaming,
    // Strip legacy fields (notably `type`) and materialize the runtime-only
    // selection list until registry enrichment projects the active profile.
    reasoning: reasoning ? { ...reasoning, selectableEfforts: reasoning.selectableEfforts ?? [] } : undefined,
    userDefaultReasoningEffort: row.reasoning?.defaultEffort,
    parameterSupport: projectModelParameterSupport(row.parameters),
    pricing: row.pricing ?? undefined,
    customParameters: row.customParameters ?? undefined,
    hasCustomPricing: row.pricing != null,
    isEnabled: row.isEnabled && !row.needsRebind,
    isHidden: row.isHidden,
    isDeprecated: row.isDeprecated,
    notes: row.notes ?? undefined,
    ...(row.deletedAt != null ? { deletedAt: timestampToISOOrUndefined(row.deletedAt) } : {}),
    ...(row.deletedRevision != null ? { deletedRevision: row.deletedRevision } : {}),
    ...(row.needsRebind ? { needsRebind: true } : {})
  }
}

function applyStoredModelState(model: Model, row: UserModelRow): Model {
  return {
    ...model,
    customParameters: row.customParameters ?? undefined,
    hasCustomPricing: row.pricing != null,
    ...(model.reasoning && row.reasoning?.defaultEffort !== undefined
      ? { reasoning: { ...model.reasoning, defaultEffort: row.reasoning.defaultEffort } }
      : {}),
    userDefaultReasoningEffort: row.reasoning?.defaultEffort,
    id: createUniqueModelId(row.providerId, row.modelId),
    providerId: row.providerId,
    apiModelId: row.modelId,
    presetModelId: row.presetModelId,
    isEnabled: row.isEnabled && !row.needsRebind,
    isHidden: row.isHidden,
    isDeprecated: row.isDeprecated,
    notes: row.notes ?? undefined,
    ...(row.deletedAt != null ? { deletedAt: timestampToISOOrUndefined(row.deletedAt) } : {}),
    ...(row.deletedRevision != null ? { deletedRevision: row.deletedRevision } : {}),
    ...(row.needsRebind ? { needsRebind: true } : {})
  }
}

function createPresetFallback(
  row: UserModelRow,
  profile?: ResolvedReasoningProfile['wire'],
  serviceTierControl?: ResolvedServiceTierControl
): Model {
  const baseline = createCustomModel(row.providerId, row.modelId, profile, serviceTierControl)
  return applyStoredModelState(applyStoredPresetDeltas(baseline, row), row)
}

function localChatFields(model: LocalLlmModel) {
  return {
    capabilities: localLlmCapabilities(model),
    inputModalities: [...model.inputModalities],
    inputModalitiesExplicit: true,
    outputModalities: ['text'],
    contextWindow: model.contextWindow,
    supportsStreaming: true,
    reasoning: model.thinkingToggle ? { controls: [{ kind: 'toggle', default: false }] } : null
  } satisfies Partial<InsertUserModelRow>
}

class ModelService {
  // Rebuilt from committed installations at startup. isEnabled remains the user's preference.
  private availableLocalModels = new Set<string>()

  isLocalChatAvailable(modelId: string): boolean {
    return this.availableLocalModels.has(modelId)
  }

  private isAvailable(row: UserModelRow) {
    return row.providerId !== LOCAL_LLM_PROVIDER_ID || this.isLocalChatAvailable(row.modelId)
  }

  syncLocalChatModels(models: readonly LocalLlmModel[]): boolean {
    const next = new Set(models.map((model) => model.bundleId))
    const changed =
      models.length > 0 &&
      application.get('DbService').withWriteTx((tx) => {
        const scope = eq(userModelTable.providerId, LOCAL_LLM_PROVIDER_ID)
        const existing = new Map(
          tx
            .select()
            .from(userModelTable)
            .where(scope)
            .all()
            .map((row) => [row.modelId, row])
        )
        const missing: NewUserModelInput[] = []
        let updated = false
        for (const model of models) {
          const fields = localChatFields(model)
          const row = existing.get(model.bundleId)
          if (!row) {
            missing.push({
              id: localLlmUniqueModelId(model.bundleId),
              providerId: LOCAL_LLM_PROVIDER_ID,
              modelId: model.bundleId,
              name: model.name,
              group: model.group,
              isEnabled: true,
              ...fields
            })
          } else if (Object.entries(fields).some(([key, value]) => !isEqual(row[key as keyof UserModelRow], value))) {
            tx.update(userModelTable).set(fields).where(eq(userModelTable.id, row.id)).run()
            updated = true
          }
        }
        insertManyWithOrderKey(tx, userModelTable, missing, { pkColumn: userModelTable.id, scope })
        return updated || missing.length > 0
      })
    const membershipChanged = !isEqual(this.availableLocalModels, next)
    this.availableLocalModels = next
    return changed || membershipChanged
  }

  private syncBinding?: string

  bindModelSync(binding: string): () => void {
    if (this.syncBinding) throw new Error('Model sync is already bound')
    this.syncBinding = binding
    return () => {
      this.syncBinding = undefined
    }
  }

  private clearModelNeedsRebindTx(tx: DbOrTx, id: string): void {
    if (!this.syncBinding) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const wireId = getSyncModelWireId(state, id)
    if (!wireId) return
    const key = `model/${wireId}` as const
    if (!state.needsRebindModels[key]) return
    delete state.needsRebindModels[key]
    writePreferenceSyncState(tx, state)
  }

  private enqueueModelSyncTx(tx: DbOrTx, row: UserModelRow, previous?: UserModelRow): void {
    if (!this.syncBinding || row.deletedAt != null) return
    if (row.presetModelId !== null) {
      if (previous) this.enqueuePresetModelOverrideTx(tx, this.syncBinding, row, previous)
      return
    }
    const value = syncModelCore(row)
    const changes = this.getPortableModelChanges(row, previous)
    const coreChanged = !previous || !isEqual(value, syncModelCore(previous)) || Object.keys(changes).length > 0
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const wireProviderId = getSyncProviderWireId(state, row.providerId)
    if (!wireProviderId) return
    const wireId = createUniqueModelId(wireProviderId, row.modelId)
    const parsed = syncModel.safeParse({ key: `model/${wireId}`, value })
    if (!parsed.success) return
    const { key } = parsed.data
    const membership = state.models[key]
    const provider = state.providers[`provider/${wireProviderId}`]
    if (
      !isSyncEntityTracked(provider) ||
      state.heldModels[key] ||
      state.purgedModels[key] ||
      state.deletedModels[key] ||
      membership === 'removed' ||
      (previous && !isSyncEntityTracked(membership))
    )
      return

    const settingsChanged = this.enqueueModelSettings(state, row, previous)
    if (!coreChanged) {
      if (settingsChanged) writePreferenceSyncState(tx, state)
      return
    }

    const queued = state.conflicts[key]?.local ?? state.pending[key]?.preference
    const prior = queued && isModelSyncRecord(queued) ? queued.value.configuration : undefined
    const configuration = Object.fromEntries(
      Object.entries({ ...prior, ...changes }).filter(([, field]) => field !== undefined)
    )
    if (Object.keys(configuration).length || state.modelsAtSchema2[key]) {
      parsed.data.value.configuration = syncModelConfiguration.parse(configuration)
    }

    state.models[key] ??= provider === 'importing' ? 'importing' : 'linked'
    enqueueSyncRecord(state, parsed.data)
    writePreferenceSyncState(tx, state)
  }

  private enqueueModelSettings(state: PreferenceSyncState, row: UserModelRow, previous?: UserModelRow): boolean {
    const wireId = getSyncModelWireId(state, row.id)
    if (!wireId) return false
    const settings: Array<{ key: string; value: SyncModelSetting['value'] }> = []
    if (!isEqual(row.endpointTypes, previous?.endpointTypes ?? null)) {
      settings.push({ key: `model_setting/${wireId}/endpoints`, value: row.endpointTypes })
    }
    if (row.isEnabled !== (previous?.isEnabled ?? true)) {
      settings.push({ key: `model_setting/${wireId}/enabled`, value: row.isEnabled })
    }
    let changed = false
    for (const setting of settings) {
      const parsed = syncModelSetting.safeParse(setting)
      if (!parsed.success) continue
      const { key, value } = parsed.data
      const review = state.modelSettingReviews[key]
      if (review) {
        delete state.modelSettingReviews[key]
        if (!isEqual(review.value, value)) state.conflicts[key] = { local: parsed.data, remote: review }
      }
      if (!review || state.conflicts[key]) enqueueSyncRecord(state, parsed.data)
      changed = true
    }
    return changed
  }

  enqueueModelImportSettingsTx(tx: DbOrTx, state: PreferenceSyncState, model: SyncModel): void {
    const row = tx
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, getSyncModelLocalId(state, model.key.slice('model/'.length))))
      .get()
    if (row) this.enqueueModelSettings(state, row)
  }

  canPublishModelSettingTx(tx: DbOrTx, state: PreferenceSyncState, record: SyncModelSetting): boolean {
    const wireId = modelSettingId(record.key)
    const id = getSyncModelLocalId(state, wireId)
    const key = `model/${wireId}` as const
    if (!state.revisions[key] || state.models[key] !== 'linked' || state.heldModels[key]) return false
    const row = tx.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    return Boolean(
      row &&
      this.isModelSettingReviewable(state, row) &&
      providerService.canPublishProviderSettingsTx(
        tx,
        state,
        parseUniqueModelId(UniqueModelIdSchema.parse(wireId)).providerId
      )
    )
  }

  private isModelSettingReviewable(state: PreferenceSyncState, row: UserModelRow): boolean {
    const wireProviderId = getSyncProviderWireId(state, row.providerId)
    if (!wireProviderId) return false
    const key = `model/${createUniqueModelId(wireProviderId, row.modelId)}` as const
    const providerKey = `provider/${wireProviderId}` as const
    return (
      row.presetModelId === null &&
      row.deletedAt === null &&
      state.models[key] === 'linked' &&
      !state.deletedModels[key] &&
      !state.purgedModels[key] &&
      state.providers[providerKey] === 'linked' &&
      !state.deletedProviders[providerKey] &&
      !state.purgedProviders[providerKey]
    )
  }

  stageModelSettingReviewTx(tx: DbOrTx, state: PreferenceSyncState, record: SyncModelSetting): void {
    const wireId = modelSettingId(record.key)
    const key = `model/${wireId}` as const
    const providerKey = `provider/${wireId.slice(0, wireId.indexOf(UNIQUE_MODEL_ID_SEPARATOR))}` as const
    if (
      state.models[key] === 'removed' ||
      state.purgedModels[key] ||
      state.providers[providerKey] === 'removed' ||
      state.purgedProviders[providerKey] ||
      state.purgeFollowUps[key] ||
      state.purgeFollowUps[providerKey]
    )
      return

    const row = tx
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, getSyncModelLocalId(state, wireId)))
      .get()
    const local = typeof record.value === 'boolean' ? row?.isEnabled : row?.endpointTypes
    if (row && this.isModelSettingReviewable(state, row) && isEqual(local, record.value)) {
      delete state.modelSettingReviews[record.key]
    } else {
      state.modelSettingReviews[record.key] = record
    }
  }

  listModelImportCandidatesTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    providersToImport: ReadonlySet<string>
  ): SyncModel[] {
    return tx
      .select()
      .from(userModelTable)
      .where(and(isNull(userModelTable.presetModelId), isNull(userModelTable.deletedAt)))
      .all()
      .flatMap((row) => {
        const wireProviderId = getSyncProviderWireId(state, row.providerId)
        if (!wireProviderId) return []
        const key = `model/${createUniqueModelId(wireProviderId, row.modelId)}` as const
        if (
          state.models[key] ||
          state.heldModels[key] ||
          state.revisions[key] ||
          state.purgedModels[key] ||
          state.deletedModels[key]
        )
          return []
        if (
          !isSyncEntityTracked(state.providers[`provider/${wireProviderId}`]) &&
          !providersToImport.has(row.providerId)
        )
          return []
        const configuration = Object.fromEntries(
          Object.entries(this.getPortableModelChanges(row)).filter(([, field]) => field !== undefined)
        )
        const value = {
          ...syncModelCore(row),
          ...(Object.keys(configuration).length ? { configuration } : {})
        }
        const parsed = syncModel.safeParse({ key, value })
        return parsed.success ? [parsed.data] : []
      })
  }

  private getPortableModelChanges(row: UserModelRow, previous?: UserModelRow) {
    const baseline = this.getPortableModelConfiguration(previous)
    return Object.fromEntries(
      Object.entries(this.getPortableModelConfiguration(row)).filter(
        ([key, field]) => !isEqual(field, baseline[key as keyof typeof baseline])
      )
    )
  }

  private getPortableModelConfiguration(row?: UserModelRow) {
    const { shape } = syncModelConfiguration
    return {
      description: shape.description.safeParse(row?.description ?? null).data,
      group: shape.group.safeParse(row?.group ?? null).data,
      input: shape.input.safeParse({
        modalities: row?.inputModalities ?? null,
        explicit: row?.inputModalitiesExplicit ?? false
      }).data,
      outputModalities: shape.outputModalities.safeParse(row?.outputModalities ?? null).data,
      parameters: shape.parameters.safeParse(row?.parameters ?? null).data,
      isHidden: row?.isHidden ?? false
    }
  }

  private enqueuePresetModelOverrideTx(tx: DbOrTx, binding: string, row: UserModelRow, previous: UserModelRow): void {
    const fields = Object.keys(presetModelOverrides.shape) as Array<keyof typeof presetModelOverrides.shape>
    const overrides = Object.fromEntries(
      fields.flatMap((field) => {
        if (isEqual(row[field], previous[field])) return []
        const parsed = presetModelOverrides.shape[field].safeParse(row[field])
        return parsed.success ? [[field, parsed.data]] : []
      })
    )
    if (!Object.keys(overrides).length || !row.presetModelId || !this.isPresetSyncProviderTx(tx, row.providerId)) return

    const record = syncPresetModel.safeParse({
      key: `preset_model/${encodeURIComponent(row.presetModelId)}/${row.id}`,
      value: { presetModelId: row.presetModelId, overrides }
    })
    if (!record.success) return

    const state = readPreferenceSyncState(tx, binding)
    const { key } = record.data
    const pending = state.conflicts[key]?.local ?? state.pending[key]?.preference
    const next =
      pending && isPresetModelSyncRecord(pending) ? overlayPresetModelOverrides(pending, record.data) : record.data
    linkPresetModelFields(state, next)
    enqueueSyncRecord(state, next)
    writePreferenceSyncState(tx, state)
  }

  private isPresetSyncProviderTx(tx: DbOrTx, providerId: string): boolean {
    const provider = tx
      .select(providerAvailabilityColumns)
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, providerId))
      .get()
    return Boolean(provider?.presetProviderId && isProviderIdentityAvailable(provider))
  }

  private findPresetSyncModelTx(tx: DbOrTx, record: SyncPresetModel): UserModelRow | undefined {
    const id = presetModelSyncId(record)
    const row = tx.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    if (
      !row ||
      row.presetModelId !== record.value.presetModelId ||
      isManagedCherryAiDefaultModel(row.providerId, row.modelId) ||
      !this.isPresetSyncProviderTx(tx, row.providerId)
    )
      return
    return row
  }

  private projectPresetModelOverridesTx(tx: DbOrTx, state: PreferenceSyncState, id: string, record: SyncPresetModel) {
    const { overrides } = record.value
    tx.update(userModelTable)
      .set({
        ...overrides,
        ...(Object.hasOwn(overrides, 'inputModalities')
          ? { inputModalitiesExplicit: overrides.inputModalities !== null }
          : {})
      })
      .where(eq(userModelTable.id, id))
      .run()
    linkPresetModelFields(state, record)
  }

  canPublishPresetModelSyncTx(tx: DbOrTx, record: SyncPresetModel): boolean {
    const row = this.findPresetSyncModelTx(tx, record)
    return Boolean(
      row &&
      Object.entries(record.value.overrides).every(([field, value]) =>
        isEqual(row[field as keyof SyncPresetModel['value']['overrides']], value)
      )
    )
  }

  applyPresetModelSyncTx(tx: DbOrTx, state: PreferenceSyncState, incoming: SyncPresetModel): string | undefined {
    const { key } = incoming
    const previous = state.deferredPresetModels[key]
    const record = previous ? overlayPresetModelOverrides(previous, incoming) : incoming
    const row = this.findPresetSyncModelTx(tx, record)
    if (!row) {
      state.deferredPresetModels[key] = record
      return
    }

    const { overrides } = record.value
    const fields = Object.keys(overrides) as Array<keyof typeof overrides>
    const known = new Set(state.linkedPresetModelFields[key])
    const occupied = fields.some((field) => {
      const current = row[field]
      return (
        !known.has(field) && current !== (field === 'isHidden' ? false : null) && !isEqual(current, overrides[field])
      )
    })
    if (occupied) {
      const pending = state.pending[key]?.preference
      const pendingFields =
        pending && isPresetModelSyncRecord(pending) ? (Object.keys(pending.value.overrides) as typeof fields) : []
      const local = syncPresetModel.safeParse({
        key,
        value: {
          presetModelId: row.presetModelId,
          overrides: Object.fromEntries([...new Set([...fields, ...pendingFields])].map((field) => [field, row[field]]))
        }
      })
      if (!local.success) {
        state.deferredPresetModels[key] = record
        return
      }
      state.conflicts[key] = { local: local.data, remote: record }
      delete state.pending[key]
    } else {
      this.projectPresetModelOverridesTx(tx, state, row.id, record)
    }
    delete state.deferredPresetModels[key]
    return occupied ? undefined : row.id
  }

  getSyncConflict(id: string): ModelSyncConflict | null {
    if (!this.syncBinding) return null
    const db = application.get('DbService').getDb()
    return this.readSyncConflict(db, readPreferenceSyncState(db, this.syncBinding), id)?.review ?? null
  }

  private readSyncConflict(tx: DbOrTx, state: PreferenceSyncState, id: string) {
    const wireId = getSyncModelWireId(state, id)
    if (!wireId) return
    const key = `model/${wireId}` as const
    const conflict = state.conflicts[key]
    const revision = state.revisions[key]
    const providerId = parseUniqueModelId(wireId).providerId
    const providerLinked = providerId ? state.providers[`provider/${providerId}`] === 'linked' : false
    if (conflict && revision && !findFrozenSyncEdit(state, key) && providerLinked) {
      const local = conflict.local
      const remote = conflict.remote
      const localLifecycle = isModelLifecycleSyncRecord(local) ? local : null
      const remoteLifecycle = isModelLifecycleSyncRecord(remote) ? remote : null
      const remotePurge = remoteLifecycle?.action === 'purge'
      if (
        (state.models[key] === 'linked' || remotePurge) &&
        (localLifecycle || remoteLifecycle) &&
        (localLifecycle ? isModelLifecycleSyncRecord(local) : isModelSyncRecord(local)) &&
        (remoteLifecycle ? isModelLifecycleSyncRecord(remote) : isModelSyncRecord(remote))
      ) {
        const changes: Array<{ field: ModelSyncConflictField; local: string | null; remote: string | null }> = []
        if (localLifecycle) {
          changes.push({
            field: 'lifecycle',
            local: localLifecycle.action,
            remote: remoteLifecycle?.action ?? 'edited'
          })
        } else {
          changes.push({ field: 'lifecycle', local: 'edited', remote: remoteLifecycle!.action })
        }
        const version = createHash('sha256')
          .update(JSON.stringify([state.binding, revision, local, remote]))
          .digest('hex')
        return {
          kind: 'lifecycle' as const,
          review: {
            version,
            canResolve:
              (!localLifecycle || localLifecycle.action !== 'purge') &&
              (!remoteLifecycle || remoteLifecycle.action !== 'purge'),
            changes
          },
          local,
          remote
        }
      }
    }

    const row = tx.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    if (!row) return
    if (row.presetModelId !== null) return this.readPresetSyncConflict(tx, state, row, row.presetModelId)

    const identity =
      providerLinked && revision && !conflict && !state.pending[key] && !findFrozenSyncEdit(state, key)
        ? this.readModelIdentityReview(tx, state, key, row, providerId, revision)
        : undefined
    if (
      state.models[key] !== 'linked' ||
      findFrozenSyncEdit(state, key) ||
      !revision ||
      !conflict ||
      !isModelSyncRecord(conflict.local) ||
      !isModelSyncRecord(conflict.remote)
    )
      return this.readModelSettingReview(tx, state, row) ?? identity

    if (!providerLinked) return

    const { configuration: remoteFields, ...remoteCore } = conflict.remote.value
    const currentFields = this.getPortableModelConfiguration(row)
    const relevantFields = { ...conflict.local.value.configuration, ...remoteFields }
    const fields = Object.keys(relevantFields) as Array<keyof typeof currentFields>
    const configuration = Object.fromEntries(fields.map((field) => [field, currentFields[field]]))
    const parsed = syncModel.safeParse({ key, value: { ...syncModelCore(row), configuration } })
    const canResolve = parsed.success && fields.every((field) => currentFields[field] !== undefined)
    const local = parsed.success ? parsed.data : conflict.local
    const { configuration: localFields, ...localCore } = local.value
    const current = { ...localCore, ...localFields }
    const changes = Object.entries({ ...remoteCore, ...remoteFields }).flatMap(([name, remote]) => {
      const field = name as ModelSyncConflictField
      const value = current[field]
      return isEqual(value, remote)
        ? []
        : [{ field, local: displayModelConflictValue(value), remote: displayModelConflictValue(remote) }]
    })
    const version = createHash('sha256')
      .update(JSON.stringify([state.binding, revision, local, conflict.remote]))
      .digest('hex')
    const review: ModelSyncConflict = { version, canResolve, changes }
    return { kind: 'custom' as const, review, local, remote: conflict.remote }
  }

  private readModelIdentityReview(
    tx: DbOrTx,
    state: PreferenceSyncState,
    key: SyncModel['key'],
    row: UserModelRow,
    wireProviderId: string,
    revision: number
  ) {
    if (
      row.deletedAt !== null ||
      state.deletedModels[key] ||
      state.purgedModels[key] ||
      !providerService.canPublishProviderSettingsTx(tx, state, wireProviderId)
    )
      return

    const membership = state.models[key]
    let remote: SyncModel | undefined
    if (membership === undefined) remote = state.heldModels[key]
    else if (membership === 'linked') {
      const saved = tx
        .select({ value: appStateTable.value })
        .from(appStateTable)
        .where(eq(appStateTable.key, savedModelConfigurationKey(key)))
        .get()
      const entry = savedModelConfiguration.safeParse(saved?.value)
      if (entry.success && entry.data.binding === state.binding && entry.data.preference.key === key)
        remote = entry.data.preference
    }
    if (!remote) return

    const { configuration: remoteFields, ...remoteCore } = remote.value
    const current = this.getPortableModelConfiguration(row)
    const fields = new Set([...Object.keys(this.getPortableModelChanges(row)), ...Object.keys(remoteFields ?? {})])
    const localFields = Object.fromEntries(
      [...fields]
        .map((field) => [field, current[field as keyof typeof current]])
        .filter(([, value]) => value !== undefined)
    )
    const local = syncModel.safeParse({ key, value: { ...syncModelCore(row), configuration: localFields } })
    const canResolve =
      local.success &&
      Object.keys(remoteFields ?? {}).every((field) => current[field as keyof typeof current] !== undefined)
    const currentValues: Record<string, unknown> = { ...syncModelCore(row), ...localFields }
    const changes = Object.entries({ ...remoteCore, ...remoteFields }).flatMap(([field, value]) => {
      const local = currentValues[field]
      return isEqual(local, value)
        ? []
        : [
            {
              field: field as ModelSyncConflictField,
              local: displayModelConflictValue(local),
              remote: displayModelConflictValue(value)
            }
          ]
    })
    const kind = membership === 'linked' ? 'identity-recovery' : 'identity'
    if (kind === 'identity-recovery' && changes.length === 0) return
    const version = createHash('sha256')
      .update(JSON.stringify([state.binding, kind, revision, row.updatedAt, local.data, remote]))
      .digest('hex')
    const review: ModelSyncConflict = {
      version,
      canResolve,
      changes,
      ...(kind === 'identity' ? { identityConflict: true } : { savedConfiguration: true })
    }
    return { kind, review, local: local.data ?? remote, remote } as const
  }

  private readModelSettingReview(tx: DbOrTx, state: PreferenceSyncState, row: UserModelRow) {
    if (!this.isModelSettingReviewable(state, row)) return
    const wireId = getSyncModelWireId(state, row.id)
    if (!wireId) return
    for (const setting of ['endpoints', 'enabled'] as const) {
      const key = `model_setting/${wireId}/${setting}` as const
      const revision = state.revisions[key]
      const conflict = state.conflicts[key]
      const remote = conflict?.remote ?? state.modelSettingReviews[key]
      if (!revision || !remote || !isModelSettingSyncRecord(remote) || findFrozenSyncEdit(state, key)) continue

      const value = setting === 'endpoints' ? row.endpointTypes : row.isEnabled
      const local = syncModelSetting.safeParse({ key, value })
      if (!local.success) continue
      const connection = remote.value === true ? this.getModelEnableConnectionTx(tx, state, row) : undefined
      const mayEnable = remote.value !== true || connection !== undefined
      const field = setting === 'endpoints' ? 'endpointTypes' : 'isEnabled'
      const display = (value: SyncModelSetting['value']) =>
        Array.isArray(value) ? value.join(', ') : value === null ? null : String(value)
      const version = createHash('sha256')
        .update(JSON.stringify([state.binding, revision, row.updatedAt, row.isEnabled, local.data, remote, connection]))
        .digest('hex')
      const review: ModelSyncConflict = {
        version,
        canResolve: true,
        canUseRemote: mayEnable,
        changes: [{ field, local: display(value), remote: display(remote.value) }]
      }
      return { kind: 'setting' as const, review, local: local.data, remote, row }
    }
    return undefined
  }

  private getModelEnableConnectionTx(tx: DbOrTx, state: PreferenceSyncState, row: UserModelRow) {
    const wireId = getSyncModelWireId(state, row.id)
    if (!wireId) return
    const endpointKey = `model_setting/${wireId}/endpoints` as const
    if (row.needsRebind || row.isDeprecated || state.modelSettingReviews[endpointKey] || state.conflicts[endpointKey]) {
      return undefined
    }
    const provider = providerService.findByProviderIdTx(tx, row.providerId)
    if (!provider?.isEnabled || provider.authType !== 'api-key') return undefined
    const endpoint = row.endpointTypes?.[0] ?? provider.defaultChatEndpoint
    // Check the exact local route; a fallback could send credentials to a different host.
    const address = endpoint ? provider.endpointConfigs?.[endpoint]?.baseUrl : undefined
    if (!address || !portableProviderUrl.safeParse(address).success) return undefined
    const connection = tx
      .select({ apiKeys: userProviderTable.apiKeys, updatedAt: userProviderTable.updatedAt })
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, row.providerId))
      .get()
    if (
      !connection ||
      (!provider.authOptional && !connection.apiKeys?.some(({ isEnabled, key }) => isEnabled && key.trim()))
    ) {
      return undefined
    }
    return [address, connection.updatedAt] as const
  }

  private readPresetSyncConflict(tx: DbOrTx, state: PreferenceSyncState, row: UserModelRow, presetModelId: string) {
    const key = `preset_model/${encodeURIComponent(presetModelId)}/${row.id}` as const
    const conflict = state.conflicts[key]
    const revision = state.revisions[key]
    if (
      !revision ||
      findFrozenSyncEdit(state, key) ||
      !conflict ||
      !isPresetModelSyncRecord(conflict.local) ||
      !isPresetModelSyncRecord(conflict.remote) ||
      conflict.remote.value.presetModelId !== presetModelId ||
      isManagedCherryAiDefaultModel(row.providerId, row.modelId) ||
      !this.isPresetSyncProviderTx(tx, row.providerId)
    )
      return

    const remote = conflict.remote
    const remoteOverrides = remote.value.overrides
    const fields = Object.keys({ ...conflict.local.value.overrides, ...remoteOverrides }) as Array<
      keyof typeof remoteOverrides
    >
    const parsed = syncPresetModel.safeParse({
      key,
      value: { presetModelId, overrides: Object.fromEntries(fields.map((field) => [field, row[field]])) }
    })
    const local = parsed.success ? parsed.data : conflict.local
    const changes = Object.entries(remoteOverrides).flatMap(([name, remoteValue]) => {
      const field = name as Exclude<ModelSyncConflictField, 'input'> | 'inputModalities'
      const localValue = local.value.overrides[field]
      return isEqual(localValue, remoteValue)
        ? []
        : [
            {
              field: field === 'inputModalities' ? ('input' as const) : field,
              local: localValue === null ? null : displayModelConflictValue(localValue),
              remote: remoteValue === null ? null : displayModelConflictValue(remoteValue)
            }
          ]
    })
    const version = createHash('sha256')
      .update(JSON.stringify([state.binding, revision, local, remote]))
      .digest('hex')
    const review: ModelSyncConflict = { version, canResolve: parsed.success, changes }
    return { kind: 'preset' as const, review, local, remote }
  }

  resolveSyncConflict(id: string, dto: ResolveModelSyncConflictDto): void {
    const binding = this.syncBinding
    if (!binding) throw DataApiErrorFactory.notFound('Model sync conflict', id)
    const lifecycleEffects = createLifecycleDeletionEffects()
    application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const conflict = this.readSyncConflict(tx, state, id)
      if (!conflict?.review.canResolve || conflict.review.version !== dto.version)
        throw DataApiErrorFactory.conflict('The reviewed model configuration has changed', 'Model')
      if ((dto.choice === 'recover') !== (conflict.kind === 'identity-recovery'))
        throw DataApiErrorFactory.conflict('The reviewed model configuration has changed', 'Model')

      if (dto.choice === 'remote' && conflict.kind === 'setting' && conflict.review.canUseRemote === false)
        throw DataApiErrorFactory.conflict('The model requires a locally configured connection', 'Model')

      const { local, remote } = conflict
      const key = local.key
      const keepLocal = dto.choice === 'local'
      if (conflict.kind === 'identity' || conflict.kind === 'identity-recovery') {
        const { local, remote } = conflict
        archiveModelSyncConflict(tx, dto.version, { binding, local, remote })
        const previous = { binding, preference: keepLocal ? remote : local }
        tx.insert(appStateTable)
          .values({ key: savedModelConfigurationKey(local.key), value: previous })
          .onConflictDoUpdate({ target: appStateTable.key, set: { value: previous } })
          .run()
        state.models[local.key] = 'linked'
        delete state.heldModels[local.key]
        delete state.deferredModelRestores[local.key]
        if (state.needsRebindModels[local.key] && !keepLocal) {
          tx.update(userModelTable).set({ needsRebind: true, isEnabled: false }).where(eq(userModelTable.id, id)).run()
        } else if (keepLocal) {
          delete state.needsRebindModels[local.key]
        }
        if (!keepLocal) this.applyModelSyncTx(tx, state, remote)
        if (keepLocal || dto.choice === 'recover') {
          const { configuration, ...core } = keepLocal ? local.value : remote.value
          const { configuration: previousFields, ...previousCore } = keepLocal ? remote.value : local.value
          const changes = conflictFieldsToPublish(configuration, previousFields, true)
          if (!isEqual(core, previousCore) || Object.keys(changes).length) {
            enqueueSyncRecord(state, {
              key: local.key,
              value: {
                ...core,
                ...(state.modelsAtSchema2[local.key] || Object.keys(changes).length ? { configuration: changes } : {})
              }
            })
          }
        }
      } else if (conflict.kind === 'setting') {
        archiveModelSyncConflict(tx, dto.version, { binding, local: conflict.local, remote: conflict.remote })
        const hadLocalEdit = Boolean(state.conflicts[key])
        delete state.conflicts[key]
        delete state.modelSettingReviews[conflict.remote.key]
        if (keepLocal && hadLocalEdit && !isEqual(local.value, remote.value)) enqueueSyncRecord(state, local)
        if (!keepLocal && !isEqual(local.value, remote.value)) {
          const { row, remote } = conflict
          const updates =
            typeof remote.value === 'boolean'
              ? { isEnabled: remote.value }
              : { endpointTypes: remote.value, isEnabled: false }
          tx.update(userModelTable)
            .set({ ...updates, updatedAt: Math.max(Date.now(), row.updatedAt + 1) })
            .where(eq(userModelTable.id, id))
            .run()
        }
      } else if (conflict.kind === 'lifecycle') {
        delete state.conflicts[key]
        const revision = state.revisions[key]!
        const localLifecycle = isModelLifecycleSyncRecord(local) ? local : null
        const remoteLifecycle = isModelLifecycleSyncRecord(remote) ? remote : null
        delete state.pending[key]
        if (localLifecycle) {
          if (keepLocal) {
            if (localLifecycle.action === 'delete') {
              const record = syncModelLifecycle.safeParse({ key, value: null, action: 'delete' })
              if (!record.success) throw new Error('Preference sync could not build a model delete')
              delete state.needsRebindModels[key]
              delete state.restoreFollowUps[key]
              state.pending[key] = { preference: record.data, baseRevision: revision }
            } else if (localLifecycle.action === 'restore') {
              const restoreRevision = state.deletedModels[key]
              if (restoreRevision === undefined)
                throw new Error('Preference sync could not find the model deletion to restore')
              const record = syncModelLifecycle.safeParse({
                key,
                value: null,
                action: 'restore',
                restoreRevision
              })
              if (!record.success) throw new Error('Preference sync could not build a model restore')
              delete state.purgeFollowUps[key]
              state.pending[key] = { preference: record.data, baseRevision: revision }
            }
          } else if (remoteLifecycle) {
            this.applyModelLifecycleSyncTx(tx, state, remoteLifecycle, lifecycleEffects)
          } else if (isModelSyncRecord(remote)) {
            if (localLifecycle.action === 'delete') {
              const row = tx.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
              if (row && row.presetModelId === null) {
                tx.update(userModelTable)
                  .set({
                    deletedAt: null,
                    deletedRevision: null,
                    needsRebind: false,
                    isEnabled: false,
                    updatedAt: Math.max(Date.now(), row.updatedAt + 1)
                  })
                  .where(eq(userModelTable.id, id))
                  .run()
              }
              delete state.restoreFollowUps[key]
              delete state.purgeFollowUps[key]
              this.applyModelSyncTx(tx, state, remote)
            } else if (localLifecycle.action === 'restore') {
              this.applyModelSyncTx(tx, state, remote)
              const restoreRevision = state.deletedModels[key]
              if (restoreRevision !== undefined) {
                const record = syncModelLifecycle.safeParse({
                  key,
                  value: null,
                  action: 'restore',
                  restoreRevision
                })
                if (!record.success) throw new Error('Preference sync could not build a model restore')
                delete state.purgeFollowUps[key]
                state.pending[key] = { preference: record.data, baseRevision: revision }
              }
            }
          }
        } else if (remoteLifecycle) {
          if (!keepLocal) {
            this.applyModelLifecycleSyncTx(tx, state, remoteLifecycle, lifecycleEffects)
          } else if (remoteLifecycle.action === 'delete') {
            const restore = syncModelLifecycle.safeParse({
              key,
              value: null,
              action: 'restore',
              restoreRevision: revision
            })
            if (!restore.success) throw new Error('Preference sync could not build a model restore')
            state.restoreFollowUps[key] = local
            state.pending[key] = { preference: restore.data, baseRevision: revision }
          } else if (remoteLifecycle.action === 'restore') {
            this.applyModelLifecycleSyncTx(tx, state, remoteLifecycle, lifecycleEffects)
            state.pending[key] = { preference: local, baseRevision: revision }
          }
        }
      } else if (conflict.kind === 'preset') {
        const { local, remote } = conflict
        archiveModelSyncConflict(tx, dto.version, { binding, local, remote })
        delete state.conflicts[key]
        const overrides = conflictFieldsToPublish(local.value.overrides, remote.value.overrides, keepLocal)
        if (keepLocal) linkPresetModelFields(state, local)
        else this.projectPresetModelOverridesTx(tx, state, id, remote)
        if (Object.keys(overrides).length > 0) {
          enqueueSyncRecord(state, { key: local.key, value: { presetModelId: local.value.presetModelId, overrides } })
        }
      } else {
        const { local, remote } = conflict
        archiveModelSyncConflict(tx, dto.version, { binding, local, remote })
        delete state.conflicts[key]
        const { configuration: localFields, ...localCore } = local.value
        const { configuration: remoteFields, ...remoteCore } = remote.value
        const configuration = conflictFieldsToPublish(localFields, remoteFields, keepLocal)
        if (!keepLocal) this.applyModelSyncTx(tx, state, remote)
        if ((keepLocal && !isEqual(localCore, remoteCore)) || Object.keys(configuration).length > 0) {
          enqueueSyncRecord(state, {
            key: local.key,
            value: {
              ...(keepLocal ? localCore : remoteCore),
              ...(state.modelsAtSchema2[local.key] || Object.keys(configuration).length ? { configuration } : {})
            }
          })
        }
      }
      writePreferenceSyncState(tx, state)
    })
    notifyLifecycleDeletionEffects(lifecycleEffects)
    notifyDataApiDataChange([
      { endpoint: '/model-sync-conflicts/:uniqueModelId*', entityIds: [id] },
      { endpoint: '/models', kind: 'membership', entityIds: [id] },
      { endpoint: '/models/:uniqueModelId*', entityIds: [id] }
    ])
  }

  applyModelSyncTx(tx: DbOrTx, state: PreferenceSyncState, model: SyncModel): string | undefined {
    const { key, value } = model
    const { configuration, ...core } = value
    const pending = (state.heldModels[key] ?? state.deferredModels[key])?.value.configuration
    const merged = pending ? { ...pending, ...configuration } : configuration
    const wireId = key.slice('model/'.length)
    const { providerId: wireProviderId, modelId } = parseUniqueModelId(UniqueModelIdSchema.parse(wireId))
    const providerId = getSyncProviderLocalId(state, wireProviderId)
    const id = createUniqueModelId(providerId, modelId)
    const providerKey = `provider/${wireProviderId}` as const
    const provider = state.providers[providerKey]
    if (
      provider === 'removed' ||
      state.models[key] === 'removed' ||
      state.purgedModels[key] ||
      state.purgedProviders[providerKey]
    ) {
      delete state.deferredModels[key]
      return
    }
    const deferred = merged ? { key, value: { ...core, configuration: merged } } : model
    if (provider !== 'linked' || state.deletedModels[key] || state.deletedProviders[providerKey]) {
      state.deferredModels[key] = deferred
      return
    }
    const providerRow = tx
      .select({ deletedAt: userProviderTable.deletedAt, needsRebind: userProviderTable.needsRebind })
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, providerId))
      .get()
    if (!providerRow || providerRow.deletedAt != null) {
      state.deferredModels[key] = deferred
      return
    }
    const { input, ...details } = merged ?? {}
    const updates = {
      ...core,
      ...details,
      ...(input ? { inputModalities: input.modalities, inputModalitiesExplicit: input.explicit } : {})
    }
    const existing = tx
      .select({ presetModelId: userModelTable.presetModelId, deletedAt: userModelTable.deletedAt })
      .from(userModelTable)
      .where(eq(userModelTable.id, id))
      .get()
    if (state.models[key] === 'linked') {
      if (!existing || existing.presetModelId !== null) throw new Error('Synced model identity changed')
      if (existing.deletedAt != null) return
      tx.update(userModelTable).set(updates).where(eq(userModelTable.id, id)).run()
    } else {
      if (existing || state.heldModels[key]) {
        state.heldModels[key] = merged ? { key, value: { ...core, configuration: merged } } : model
        delete state.deferredModels[key]
        return
      }
      insertManyWithOrderKey(
        tx,
        userModelTable,
        [
          {
            id,
            providerId,
            modelId,
            isEnabled: false,
            needsRebind: Boolean(providerRow.needsRebind),
            ...updates
          }
        ],
        {
          pkColumn: userModelTable.id,
          scope: eq(userModelTable.providerId, providerId)
        }
      )
      state.models[key] = 'linked'
    }
    delete state.deferredModels[key]
    return id
  }

  applyModelLifecycleSyncTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    record: SyncModelLifecycle,
    effects?: LifecycleDeletionEffects
  ): string | undefined {
    const wireId = record.key.slice('model/'.length)
    const { providerId: wireProviderId, modelId } = parseUniqueModelId(UniqueModelIdSchema.parse(wireId))
    const providerId = getSyncProviderLocalId(state, wireProviderId)
    const id = createUniqueModelId(providerId, modelId)
    if (state.purgedModels[record.key] && record.action !== 'purge') return
    const membership = state.models[record.key]
    const linked = membership === 'linked'
    const row = tx.select().from(userModelTable).where(eq(userModelTable.id, id)).get()

    if (record.action === 'delete') {
      if (!linked || !row || row.presetModelId !== null) return
      const updatedAt = Math.max(Date.now(), row.updatedAt + 1)
      tx.update(userModelTable)
        .set({
          deletedAt: row.deletedAt ?? updatedAt,
          deletedRevision: state.deletedModels[record.key] ?? row.deletedRevision,
          needsRebind: false,
          isEnabled: false,
          updatedAt
        })
        .where(eq(userModelTable.id, id))
        .run()
      return id
    }

    if (record.action === 'restore') {
      const providerKey = `provider/${wireProviderId}` as const
      if (
        state.providers[providerKey] === 'removed' ||
        state.purgedProviders[providerKey] ||
        membership === 'removed'
      ) {
        delete state.deferredModelRestores[record.key]
        return
      }
      if (state.providers[providerKey] !== 'linked' || state.deletedProviders[providerKey]) {
        state.deferredModelRestores[record.key] = record.restoreRevision
        return
      }
      const providerRow = tx
        .select({ deletedAt: userProviderTable.deletedAt, presetProviderId: userProviderTable.presetProviderId })
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .get()
      if (!providerRow || providerRow.deletedAt != null || providerRow.presetProviderId !== null) {
        state.deferredModelRestores[record.key] = record.restoreRevision
        return
      }
      delete state.deferredModelRestores[record.key]
      if (!linked && (membership !== undefined || row || state.heldModels[record.key])) return
      const needsRebind = Boolean(state.needsRebindModels[record.key])
      if (row) {
        if (row.presetModelId !== null) return
        const updatedAt = Math.max(Date.now(), row.updatedAt + 1)
        tx.update(userModelTable)
          .set({ deletedAt: null, deletedRevision: null, needsRebind, isEnabled: false, updatedAt })
          .where(eq(userModelTable.id, id))
          .run()
      } else {
        insertManyWithOrderKey(
          tx,
          userModelTable,
          [
            {
              id,
              providerId,
              modelId,
              name: modelId,
              capabilities: [],
              supportsStreaming: false,
              isEnabled: false,
              needsRebind
            }
          ],
          {
            pkColumn: userModelTable.id,
            scope: eq(userModelTable.providerId, providerId)
          }
        )
        state.models[record.key] = 'linked'
      }
      return id
    }

    if (!linked) return
    if (row) {
      pinService.purgeForEntityTx(tx, 'model', id)
      pluginStorageService.purgeForEntityTx(tx, 'model', id)
      const affectedSessionIds = [...selectSessionsUsingModelsTx(tx, [id]), ...clearDeletedLocalAgentModelsTx(tx, [id])]
      tx.delete(userModelTable).where(eq(userModelTable.id, id)).run()
      if (effects) {
        effects.pinsPurged = true
        clearDeletedModelReferencesTx(tx, [id], effects.referenceChanges)
        effects.purgedModelIds.push(id)
        effects.affectedSessionIds.push(...affectedSessionIds)
      }
    }
    if (this.syncBinding) {
      state.models[record.key] = 'removed'
      state.purgedModels[record.key] ??= state.revisions[record.key] ?? 1
      discardPendingModelReferences(state, wireId)
      delete state.deletedModels[record.key]
      delete state.needsRebindModels[record.key]
      delete state.pending[record.key]
      delete state.deferredModels[record.key]
      delete state.deferredModelRestores[record.key]
      delete state.heldModels[record.key]
      delete state.restoreFollowUps[record.key]
      delete state.purgeFollowUps[record.key]
    }
    return id
  }

  canApplyDefaultModelSyncTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    id: string,
    painting: boolean,
    allowImporting = false
  ): boolean {
    const canUse = (membership: 'linked' | 'importing' | 'removed' | undefined) =>
      allowImporting ? isSyncEntityTracked(membership) : membership === 'linked'
    if (!canUse(state.models[`model/${id}`])) return false
    const match = tx
      .select({
        model: userModelTable,
        isProviderEnabled: userProviderTable.isEnabled,
        providerDeletedAt: userProviderTable.deletedAt,
        providerNeedsRebind: userProviderTable.needsRebind,
        endpointConfigs: userProviderTable.endpointConfigs
      })
      .from(userModelTable)
      .innerJoin(userProviderTable, eq(userModelTable.providerId, userProviderTable.providerId))
      .where(eq(userModelTable.id, getSyncModelLocalId(state, id)))
      .get()
    if (
      !match ||
      match.model.deletedAt != null ||
      match.model.needsRebind ||
      !match.model.isEnabled ||
      match.model.isDeprecated ||
      match.providerDeletedAt != null ||
      match.providerNeedsRebind ||
      !match.isProviderEnabled ||
      !canUse(state.providers[`provider/${parseUniqueModelId(UniqueModelIdSchema.parse(id)).providerId}`]) ||
      !Object.values(match.endpointConfigs ?? {}).some((endpoint) => endpoint?.baseUrl?.trim())
    )
      return false

    const [model] = this.enrichRowsFromRegistryTx(tx, [match.model])
    return Boolean(model && (painting ? isGenerateImageModel(model) : !isNonChatModel(model)))
  }

  getPresetDefaultModelReferenceTx(tx: DbOrTx, id: unknown): PresetDefaultModelReference | undefined {
    if (typeof id !== 'string') return
    const row = tx
      .select({ id: userModelTable.id, presetModelId: userModelTable.presetModelId })
      .from(userModelTable)
      .innerJoin(userProviderTable, eq(userProviderTable.providerId, userModelTable.providerId))
      .where(
        and(
          eq(userModelTable.id, id),
          isNull(userModelTable.deletedAt),
          isNull(userProviderTable.deletedAt),
          eq(userProviderTable.needsRebind, false),
          eq(userProviderTable.presetProviderId, userProviderTable.providerId)
        )
      )
      .get()
    const reference = presetDefaultModelReference.safeParse(row)
    if (!reference.success) return
    const { providerId, modelId } = parseUniqueModelId(reference.data.id)
    return isManagedCherryAiDefaultModel(providerId, modelId) ? undefined : reference.data
  }

  canApplyPresetDefaultModelSyncTx(tx: DbOrTx, reference: PresetDefaultModelReference, painting: boolean): boolean {
    const local = this.getPresetDefaultModelReferenceTx(tx, reference.id)
    if (local?.presetModelId !== reference.presetModelId) return false
    const configured = this.getConfiguredSyncModelTx(tx, reference.id)
    if (!configured || configured.model.isHidden) return false
    const { model, provider } = configured
    const { modelId } = parseUniqueModelId(reference.id)
    if (providerRegistryService.resolveModel(provider, modelId).presetModel?.id !== reference.presetModelId)
      return false
    // Never activate a preset on the basis of an account session from another device.
    if (
      provider.authType !== 'api-key' ||
      (!provider.authOptional && !provider.apiKeys?.some((key) => key.isEnabled))
    ) {
      return false
    }
    return painting ? isGenerateImageModel(model) : !isNonChatModel(model)
  }

  canApplyPaintingProviderSyncTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    providerId: string,
    allowImporting: boolean
  ): boolean {
    const wireId = providerId
    providerId = getSyncProviderLocalId(state, wireId)
    const provider = providerService.findByProviderIdTx(tx, providerId)
    if (
      !provider?.isEnabled ||
      provider.authType !== 'api-key' ||
      (provider.authMethods && !provider.authMethods.includes('api-key')) ||
      (!provider.authOptional && !provider.apiKeys.some((key) => key.isEnabled)) ||
      !Object.values(provider.endpointConfigs ?? {}).some((endpoint) => endpoint?.baseUrl?.trim())
    )
      return false

    if (provider.presetProviderId !== providerId) {
      const membership = state.providers[`provider/${wireId}`]
      if (provider.presetProviderId || (allowImporting ? !isSyncEntityTracked(membership) : membership !== 'linked'))
        return false
    }

    const rows = tx
      .select()
      .from(userModelTable)
      .where(
        and(
          eq(userModelTable.providerId, providerId),
          eq(userModelTable.isEnabled, true),
          isNull(userModelTable.deletedAt)
        )
      )
      .all()
    return this.enrichRowsFromRegistryTx(tx, rows).some(
      (model) => !model.isDeprecated && isAvailablePaintingModel(model)
    )
  }

  getConfiguredSyncModelTx(tx: DbOrTx, id: string, state?: PreferenceSyncState) {
    const model = this.findByIdTx(tx, state ? getSyncModelLocalId(state, id) : id)
    if (!model?.isEnabled || model.isDeprecated || model.needsRebind) return null
    if (state) {
      const providerKey = `provider/${parseUniqueModelId(UniqueModelIdSchema.parse(id)).providerId}` as const
      const modelKey = `model/${id}` as const
      if (
        (state.revisions[providerKey] && state.providers[providerKey] !== 'linked') ||
        (state.revisions[modelKey] && state.models[modelKey] !== 'linked') ||
        state.deletedProviders[providerKey] ||
        state.purgedProviders[providerKey] ||
        state.deletedModels[modelKey] ||
        state.purgedModels[modelKey]
      )
        return null
    }
    const provider = providerService.findByProviderIdTx(tx, model.providerId)
    if (
      !provider?.isEnabled ||
      provider.needsRebind ||
      !Object.values(provider.endpointConfigs ?? {}).some((endpoint) => endpoint?.baseUrl?.trim())
    )
      return null
    return { model, provider }
  }

  private getRegistryBaseline(providerContext: ReasoningProviderContext, modelId: string): Model | null {
    const { providerModel, presetModel, registryOverride, reasoningProfile, serviceTierControl } =
      providerRegistryService.resolveModel(providerContext, modelId)
    if (providerModel) return providerModel
    if (!presetModel) return null
    return mergePresetModel(
      presetModel,
      registryOverride,
      providerContext.id,
      reasoningProfile.wire,
      reasoningProfile.support,
      serviceTierControl
    )
  }

  private buildCreateValues(dto: CreateModelDto, registryData?: CreateModelRegistryData): NewUserModelInput {
    if (registryData?.providerModel) {
      return {
        ...dtoToNewUserModel({ ...registryData.providerModel, ...dto, presetModelId: undefined }),
        reasoning: mergeUserReasoning(null, dto.reasoning)
      }
    }
    const presetModel = registryData?.presetModel ?? null
    const dtoValues = dtoToNewUserModel(dto)

    if (presetModel) {
      const baseline = mergePresetModel(
        presetModel,
        registryData?.registryOverride ?? null,
        dto.providerId,
        registryData?.reasoningProfile.wire,
        registryData?.reasoningProfile.support,
        registryData?.serviceTierControl
      )
      const deltaFields = collectPresetDeltaFields(dto, baseline)
      return presetDeltaToNewUserModel(dto, presetModel.id, deltaFields)
    }

    // No preset: a custom model. Provider-declared intrinsic controls outrank id heuristics,
    // while top-level `defaultEffort` stays reserved for explicit user overrides below (#24476).
    if (dto.providerReasoning) {
      dtoValues.reasoning = {
        controls: dto.providerReasoning.controls,
        ...(dto.providerReasoning.thinkingTokenLimits
          ? { thinkingTokenLimits: dto.providerReasoning.thinkingTokenLimits }
          : {})
      }
    }
    if (dtoValues.reasoning == null) {
      const declaredReasoning = (dtoValues.capabilities ?? []).includes(MODEL_CAPABILITY.REASONING)
      const inferred =
        inferCustomModelReasoning(dto.modelId, registryData?.reasoningProfile.wire, { declaredReasoning }) ??
        (declaredReasoning && registryData?.reasoningProfile.format === 'ollama'
          ? projectRuntimeReasoning(
              {
                controls: [{ kind: 'toggle' }, { kind: 'effort', values: ['low', 'medium', 'high'] }]
              },
              registryData.reasoningProfile.wire
            )
          : undefined)
      if (inferred) dtoValues.reasoning = inferred
    }

    dtoValues.reasoning = mergeUserReasoning(dtoValues.reasoning, dto.reasoning)
    return dtoValues
  }

  private buildUpdatesTx(
    tx: Pick<DbType, 'select'>,
    existing: UserModelRow,
    dto: UpdateModelDto,
    providerContexts?: Map<string, ReasoningProviderContext>
  ): Partial<InsertUserModelRow> {
    const updates: Partial<InsertUserModelRow> = {}
    const hasPresetDeltaField = (Object.keys(dto) as (keyof UpdateModelDto)[])
      .map(dtoKeyToDbKey)
      .some(isPresetDeltaField)

    let baseline: Model | null = null
    if (existing.presetModelId && hasPresetDeltaField) {
      try {
        const context = providerContexts
          ? providerContexts.get(existing.providerId)
          : providerService.getReasoningContextsByProviderIdsTx(tx, [existing.providerId]).get(existing.providerId)
        if (context) baseline = this.getRegistryBaseline(context, existing.modelId)
      } catch (error) {
        logger.warn('Registry baseline lookup failed; preserving model fields as user overrides', {
          providerId: existing.providerId,
          modelId: existing.modelId,
          error
        })
      }
    }

    for (const entry of UPDATE_MODEL_FIELD_MAP) {
      const [dtoKey, dbKey] = Array.isArray(entry) ? entry : [entry, entry as keyof InsertUserModelRow]
      const value = dto[dtoKey]
      if (value === undefined) continue

      if (dtoKey === 'reasoning') {
        updates.reasoning = mergeUserReasoning(existing.reasoning, dto.reasoning)
        continue
      }

      if (existing.presetModelId && isPresetDeltaField(String(dbKey))) {
        const field = String(dbKey) as PresetDeltaField
        if (baseline && matchesBaseline(value, getBaselineField(baseline, field), field)) {
          ;(updates as Record<string, unknown>)[dbKey] = null
        } else {
          ;(updates as Record<string, unknown>)[dbKey] = value
        }
      } else {
        ;(updates as Record<string, unknown>)[dbKey] = value
      }
    }
    if (dto.inputModalities !== undefined) updates.inputModalitiesExplicit = true
    return updates
  }

  private filterReconcileRemovals(providerId: string, toRemove: string[], db: DbType): ReconcileRemovalFilterResult {
    if (toRemove.length === 0) {
      return { toRemove, presetBackedRemovalIds: new Set() }
    }

    const rows: { id: string; modelId: string; presetModelId: string | null; presetProviderId: string | null }[] = []
    for (let i = 0; i < toRemove.length; i += SQLITE_INARRAY_CHUNK) {
      const chunk = toRemove.slice(i, i + SQLITE_INARRAY_CHUNK)
      rows.push(
        ...db
          .select({
            id: userModelTable.id,
            modelId: userModelTable.modelId,
            presetModelId: userModelTable.presetModelId,
            presetProviderId: userProviderTable.presetProviderId
          })
          .from(userModelTable)
          .innerJoin(userProviderTable, eq(userProviderTable.providerId, userModelTable.providerId))
          .where(and(eq(userModelTable.providerId, providerId), inArray(userModelTable.id, chunk)))
          .all()
      )
    }

    const managedDefaultIds = new Set<string>()
    const presetBackedRemovalIds = new Set<string>()
    const customModelIds = new Set<string>()
    for (const row of rows) {
      if (providerId === CHERRYAI_PROVIDER_ID && row.id === CHERRYAI_DEFAULT_UNIQUE_MODEL_ID) {
        managedDefaultIds.add(row.id)
      } else if (row.presetModelId != null && row.presetModelId !== '') {
        presetBackedRemovalIds.add(row.id)
      } else if (
        isSupportedOpenRouterChatModel({ id: providerId, presetProviderId: row.presetProviderId }, row.modelId)
      ) {
        customModelIds.add(row.id)
      }
    }

    // Protect models currently set as user defaults (chat / quick-assistant / translate)
    // from being deleted during pull-reconcile. Deleting the user's chosen model while
    // the preference still points to it causes 404s on every readDefaultModel() call.
    const userDefaultIds = new Set<string>()
    const userDefaultsSet = getUserDefaultModelIds()
    for (const row of rows) {
      if (userDefaultsSet.has(row.id)) {
        userDefaultIds.add(row.id)
      }
    }
    if (userDefaultIds.size > 0) {
      logger.warn('Skipped user-default model removal during reconcile', {
        providerId,
        skippedCount: userDefaultIds.size,
        skippedIds: [...userDefaultIds]
      })
    }

    const knowledgeBaseModelIds = new Set(
      findModelsUsedByKnowledgeBasesTx(
        db,
        rows.map((row) => row.id)
      )
    )
    if (knowledgeBaseModelIds.size > 0) {
      logger.warn('Skipped knowledge-base embedding model removal during reconcile', {
        providerId,
        skippedCount: knowledgeBaseModelIds.size,
        skippedIds: [...knowledgeBaseModelIds]
      })
    }

    const removableCustomModelIds = new Set([...customModelIds].filter((id) => !userDefaultIds.has(id)))

    if (managedDefaultIds.size > 0) {
      logger.warn('Skipped managed CherryAI default model removal during reconcile', {
        providerId,
        skippedCount: managedDefaultIds.size,
        skippedIds: [...managedDefaultIds]
      })
    }

    if (removableCustomModelIds.size > 0) {
      logger.warn('Skipped custom model removal during reconcile', {
        providerId,
        skippedCount: removableCustomModelIds.size,
        skippedIds: [...removableCustomModelIds]
      })
    }

    return {
      toRemove: toRemove.filter(
        (id) =>
          !managedDefaultIds.has(id) &&
          !userDefaultIds.has(id) &&
          !removableCustomModelIds.has(id) &&
          !knowledgeBaseModelIds.has(id)
      ),
      presetBackedRemovalIds
    }
  }

  /**
   * List models with optional filters
   */
  list(query: ListModelsQuery): Model[] {
    const db = application.get('DbService').getDb()

    if (query.providerId && !providerService.isAvailableByProviderId(query.providerId)) {
      return []
    }

    const availableProviderIds = query.providerId ? undefined : providerService.listAvailableProviderIds()

    const conditions: SQL[] = [query.inTrash ? isNotNull(userModelTable.deletedAt) : isNull(userModelTable.deletedAt)]

    if (query.providerId) {
      conditions.push(eq(userModelTable.providerId, query.providerId))
    }

    if (query.enabled === true) {
      conditions.push(eq(userModelTable.isEnabled, query.enabled))
    }

    const rows = db
      .select()
      .from(userModelTable)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(userModelTable.providerId), asc(userModelTable.orderKey))
      .all()

    let models = this.enrichRowsFromRegistryTx(
      db,
      rows.filter((row) => this.isAvailable(row) && (!availableProviderIds || availableProviderIds.has(row.providerId)))
    )

    if (query.enabled !== undefined) {
      models = models.filter((model) => model.isEnabled === query.enabled)
    }

    // Post-filter by capability (JSON array column, can't filter in SQL easily)
    if (query.capability !== undefined) {
      const cap = query.capability
      models = models.filter((m) => m.capabilities.includes(cap))
    }

    return models
  }

  /**
   * Registry resolution shared by every row-serving path. Preset-backed rows
   * use the current registry as their baseline and apply every non-null sparse
   * config column. Complete custom rows keep their row-owned identity and
   * capabilities while recognized models receive narrow metadata/reasoning
   * enrichment plus missing limits and pricing. Nothing is written back.
   */
  private enrichRowsFromRegistryTx(tx: Pick<DbType, 'select'>, rows: UserModelRow[]): Model[] {
    const providerContexts = providerService.getReasoningContextsByProviderIdsTx(
      tx,
      rows.map((row) => row.providerId)
    )
    const models = rows.flatMap((row) => {
      const providerContext = providerContexts.get(row.providerId)
      if (!providerContext) return []
      if (row.presetModelId) {
        try {
          const { providerModel, presetModel, registryOverride, reasoningProfile, serviceTierControl } =
            providerRegistryService.resolveModel(providerContext, row.modelId, row.endpointTypes ?? undefined)
          if (providerModel) {
            return { ...applyStoredModelState(applyStoredPresetDeltas(providerModel, row), row), presetModelId: null }
          }
          if (!presetModel) {
            return createPresetFallback(row, reasoningProfile.wire, serviceTierControl)
          }

          const baseline = mergePresetModel(
            presetModel,
            registryOverride,
            row.providerId,
            reasoningProfile.wire,
            reasoningProfile.support,
            serviceTierControl
          )
          const resolved = applyStoredPresetDeltas(baseline, row)
          const imageGeneration = registryOverride?.imageGeneration ?? presetModel.imageGeneration
          return applyStoredModelState(imageGeneration ? { ...resolved, imageGeneration } : resolved, row)
        } catch (error) {
          logger.warn('Registry enrichment failed; serving preset-backed model with a minimal fallback', {
            providerId: row.providerId,
            modelId: row.modelId,
            error
          })
          return createPresetFallback(row)
        }
      }

      const model = customRowToRuntimeModel(row)
      const modelId = model.apiModelId
      if (!modelId) return model
      if (row.providerId === LOCAL_LLM_PROVIDER_ID) {
        if (!model.reasoning?.controls?.length) return model
        // Skip cloud registry lookups for local bundles while still materializing runtime efforts.
        const reasoning = projectRuntimeReasoning(model.reasoning, REASONING_FORMAT_PROFILES['openai-chat'].wire)
        return {
          ...model,
          reasoning: {
            ...reasoning,
            ...(row.reasoning?.defaultEffort !== undefined ? { defaultEffort: row.reasoning.defaultEffort } : {})
          }
        }
      }
      try {
        const { providerModel, presetModel, registryOverride, reasoningProfile, serviceTierControl } =
          providerRegistryService.resolveModel(providerContext, modelId, row.endpointTypes ?? undefined)
        if (providerModel) {
          return { ...applyStoredModelState(applyStoredPresetDeltas(providerModel, row), row), presetModelId: null }
        }
        const imageGeneration = registryOverride?.imageGeneration ?? presetModel?.imageGeneration
        const registryModel = presetModel
          ? mergePresetModel(
              presetModel,
              registryOverride,
              model.providerId,
              reasoningProfile.wire,
              reasoningProfile.support,
              serviceTierControl
            )
          : undefined

        const updates: Partial<Model> = {}
        if (imageGeneration) updates.imageGeneration = imageGeneration
        if (model.description === undefined && registryModel?.description !== undefined) {
          updates.description = registryModel.description
        }
        if (!hasExplicitInputModalities(row) && registryModel?.inputModalities !== undefined) {
          updates.inputModalities = registryModel.inputModalities
        }
        if (model.outputModalities === undefined && registryModel?.outputModalities !== undefined) {
          updates.outputModalities = registryModel.outputModalities
        }
        if (model.contextWindow === undefined && registryModel?.contextWindow !== undefined) {
          updates.contextWindow = registryModel.contextWindow
        }
        if (model.maxInputTokens === undefined && registryModel?.maxInputTokens !== undefined) {
          updates.maxInputTokens = registryModel.maxInputTokens
        }
        if (model.maxOutputTokens === undefined && registryModel?.maxOutputTokens !== undefined) {
          updates.maxOutputTokens = registryModel.maxOutputTokens
        }
        if (model.parameterSupport === undefined && registryModel?.parameterSupport !== undefined) {
          updates.parameterSupport = registryModel.parameterSupport
        }
        if (model.pricing === undefined && registryModel?.pricing !== undefined) {
          updates.pricing = registryModel.pricing
        }
        if (registryOverride?.supportsFastMode) updates.supportsFastMode = true
        if (serviceTierControl) {
          updates.requestControls = {
            serviceTier: {
              default: serviceTierControl.default,
              options: serviceTierControl.options,
              values: serviceTierControl.wire.values
            }
          }
        }
        const ownedBy = registryOverride?.ownedBy ?? presetModel?.ownedBy ?? inferReasoningOwnedBy(modelId)
        if (ownedBy) updates.ownedBy = ownedBy
        let reasoning: RuntimeReasoning | undefined
        if (registryModel) {
          reasoning = registryModel.reasoning
        } else if (model.reasoning?.controls?.length) {
          reasoning = projectRuntimeReasoning(model.reasoning, reasoningProfile.wire)
        } else {
          reasoning = inferCustomModelReasoning(modelId, reasoningProfile.wire, {
            declaredReasoning: model.capabilities.includes(MODEL_CAPABILITY.REASONING)
          })
        }
        if (reasoning)
          updates.reasoning = {
            ...reasoning,
            ...(row.reasoning?.defaultEffort !== undefined ? { defaultEffort: row.reasoning.defaultEffort } : {})
          }
        else if (model.reasoning) updates.reasoning = undefined
        return Object.keys(updates).length > 0 ? { ...model, ...updates } : model
      } catch (error) {
        // A registry-lookup failure must not silently strip a model's
        // imageGeneration / capabilities — log so a real registry/IO fault
        // is diagnosable rather than masquerading as "model isn't image-gen".
        logger.warn('Registry enrichment failed; serving model without registry metadata', {
          providerId: model.providerId,
          modelId,
          error
        })
        return model
      }
    })

    return models.map((model) => {
      const provider = providerContexts.get(model.providerId)
      return provider && !isSupportedOpenRouterChatModel(provider, getRawModelId(model))
        ? { ...model, isEnabled: false, supportsChat: false }
        : model
    })
  }

  /**
   * Nullable lookup by UniqueModelId (`providerId::modelId`).
   *
   * Foreign services call this inside their own transaction when they need a
   * soft fallback instead of a thrown not-found error. The caller owns the
   * domain-specific validation message. Models from retired providers are treated as missing before the row is enriched.
   */
  findByIdTx(tx: Pick<DbType, 'select'>, id: string): Model | null {
    const [row] = selectWithProviderIdentity(tx).where(eq(userModelTable.id, id)).limit(1).all()
    if (!row || !this.isAvailable(row.model) || !isProviderIdentityAvailable(row) || row.model.deletedAt != null)
      return null

    return this.enrichRowsFromRegistryTx(tx, [row.model])[0] ?? null
  }

  /** Check model existence under an available provider. */
  existsByIdTx(tx: Pick<DbType, 'select'>, id: string): boolean {
    const [row] = selectWithProviderIdentity(tx).where(eq(userModelTable.id, id)).limit(1).all()
    return row !== undefined && isProviderIdentityAvailable(row) && row.model.deletedAt == null
  }

  /**
   * Batch-resolve `Model.name` for a set of UniqueModelIds.
   *
   * Foreign services use this on read paths to embed `modelName` on their
   * entity shape (e.g. `Assistant.modelName`) without N round-trips. Returns
   * a Map keyed by UniqueModelId; missing entries are absent so callers can
   * fall back to `null` without extra null-checks. Empty runtime names are
   * intentionally omitted — a blank label is no more useful than a missing
   * one for UI display.
   *
   * Input may include `null` / `undefined` / empty strings (convenient when
   * caller passes `rows.map(r => r.modelId)` and modelId is nullable); these
   * are filtered and the unique non-empty set is queried in a single
   * `IN (...)`.
   *
   * The `Tx` suffix and tx-first argument match the service-layer convention
   * for methods that may be composed inside another service's transaction.
   */
  findByIdsTx(tx: Pick<DbType, 'select'>, uniqueIds: (string | null | undefined)[]): Map<string, Model> {
    const result = new Map<string, Model>()
    const ids = Array.from(new Set(uniqueIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
    if (ids.length === 0) return result

    const rows = selectWithProviderIdentity(tx).where(inArray(userModelTable.id, ids)).all()
    for (const model of this.enrichRowsFromRegistryTx(
      tx,
      rows.filter((row) => this.isAvailable(row.model)).map((row) => row.model)
    )) {
      result.set(model.id, model)
    }
    return result
  }

  getNamesByUniqueIdsTx(tx: Pick<DbType, 'select'>, uniqueIds: (string | null | undefined)[]): Map<string, string> {
    const result = new Map<string, string>()
    const ids = Array.from(new Set(uniqueIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
    if (ids.length === 0) return result

    const rows = selectWithProviderIdentity(tx).where(inArray(userModelTable.id, ids)).all()

    for (const model of this.enrichRowsFromRegistryTx(
      tx,
      rows
        .filter((row) => isProviderIdentityAvailable(row) && row.model.deletedAt == null && !row.model.needsRebind)
        .map((row) => row.model)
    )) {
      if (model.name) result.set(model.id, model.name)
    }
    return result
  }

  /**
   * Get a model by composite key (providerId + modelId)
   */
  getByKey(providerId: string, modelId: string): Model {
    providerService.assertAvailable(providerId)

    const db = application.get('DbService').getDb()

    const [row] = db
      .select()
      .from(userModelTable)
      .where(
        and(
          eq(userModelTable.providerId, providerId),
          eq(userModelTable.modelId, modelId),
          isNull(userModelTable.deletedAt)
        )
      )
      .limit(1)
      .all()

    if (!row || !this.isAvailable(row)) {
      throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
    }

    return this.enrichRowsFromRegistryTx(db, [row])[0]
  }

  /**
   * Create one or more models under a single collection-oriented contract.
   *
   * Automatically enriches from registry preset data when a match is found.
   * DTO values take priority over registry (user > registryOverride > preset).
   *
   * Design intent:
   * - Service exposes one `create` entrypoint instead of separate single/batch variants.
   * - Input is always an array so create semantics stay aligned with `POST /models`.
   * - Transaction atomicity remains identical for single-item and multi-item calls.
   * - Renderer and other callers can still offer single-item convenience by
   *   wrapping one DTO into a one-element array before crossing the boundary.
   *
   * This is a deliberate service-boundary choice, not an implementation shortcut.
   *
   * @param items - Create inputs with optional pre-looked-up registry data so
   * the handler can resolve registry metadata without introducing a circular
   * dependency between ModelService and ProviderRegistryService.
   */
  create(items: CreateModelInput[]): Model[] {
    if (items.length === 0) return []
    assertProvidersAvailable(items.map(({ dto }) => dto.providerId))
    for (const { dto } of items) {
      assertManagedCherryAiDefaultModelMutationAllowed(
        dto.providerId,
        dto.modelId,
        `create model ${dto.providerId}/${dto.modelId}`
      )
    }

    const db = application.get('DbService').getDb()
    const values = items.map(({ dto, registryData }) => this.buildCreateValues(dto, registryData))

    const rows = withSqliteErrors(
      () =>
        db.transaction((tx) => {
          const results: UserModelRow[] = []
          for (const providerId of new Set(values.map((value) => value.providerId))) {
            const scopedValues = values.filter((value) => value.providerId === providerId)
            const inserted = insertManyWithOrderKey(tx, userModelTable, scopedValues, {
              pkColumn: userModelTable.id,
              scope: eq(userModelTable.providerId, providerId)
            }) as UserModelRow[]
            for (const row of inserted) this.enqueueModelSyncTx(tx, row)
            results.push(...inserted)
          }
          return results
        }),
      createModelsSqliteHandlers(values)
    )

    if (items.length === 1) {
      const [{ dto, registryData }] = items
      const firstValue = values[0]

      if (registryData?.presetModel) {
        logger.info('Created model with registry enrichment', {
          providerId: dto.providerId,
          modelId: dto.modelId,
          presetModelId: firstValue?.presetModelId
        })
      } else {
        logger.info('Created custom model (no registry match)', {
          providerId: dto.providerId,
          modelId: dto.modelId
        })
      }
    } else {
      logger.info('Created models', {
        count: rows.length,
        providers: [...new Set(values.map((value) => value.providerId))]
      })
    }

    return this.enrichRowsFromRegistryTx(db, rows)
  }

  /**
   * Update an existing model
   */
  update(providerId: string, modelId: string, dto: UpdateModelDto): Model {
    providerService.assertAvailable(providerId)
    assertManagedCherryAiDefaultModelPatchAllowed(providerId, modelId, dto)

    const dbService = application.get('DbService')
    const db = dbService.getDb()

    const row = dbService.withWriteTx((tx) => {
      // Fetch existing row (also verifies existence)
      const [existing] = tx
        .select()
        .from(userModelTable)
        .where(
          and(
            eq(userModelTable.providerId, providerId),
            eq(userModelTable.modelId, modelId),
            isNull(userModelTable.deletedAt)
          )
        )
        .limit(1)
        .all()

      if (!existing) {
        throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
      }

      const updates = this.buildUpdatesTx(tx, existing, dto)
      if (existing.needsRebind && dto.isEnabled === true) updates.needsRebind = false

      if (Object.keys(updates).length === 0) {
        return existing
      }

      const [updated] = tx
        .update(userModelTable)
        .set(updates)
        .where(and(eq(userModelTable.providerId, providerId), eq(userModelTable.modelId, modelId)))
        .returning()
        .all()
      if (existing.needsRebind && dto.isEnabled === true) this.clearModelNeedsRebindTx(tx, existing.id)
      this.enqueueModelSyncTx(tx, updated, existing)
      return updated
    })

    logger.info('Updated model', { providerId, modelId, changes: Object.keys(dto) })

    return this.enrichRowsFromRegistryTx(db, [row])[0]
  }

  /**
   * Update many models atomically in a single transaction.
   *
   * Per-item semantics — field mapping via {@link UPDATE_MODEL_FIELD_MAP},
   * sparse-delta reduction, and the empty-patch short-circuit — exactly
   * mirror the row-level {@link ModelService.update} path; only the I/O shape
   * differs. Any not-found rolls the whole batch back so callers don't have
   * to reason about partial failure.
   *
   * @param items handler-parsed (providerId, modelId, patch) tuples
   */
  bulkUpdate(items: Array<{ providerId: string; modelId: string; patch: UpdateModelDto }>): Model[] {
    if (items.length === 0) return []
    assertProvidersAvailable(items.map((item) => item.providerId))

    const db = application.get('DbService').getDb()

    for (const { providerId, modelId, patch } of items) {
      assertManagedCherryAiDefaultModelPatchAllowed(providerId, modelId, patch)
    }

    const rows = db.transaction((tx) => {
      const uniqueIds = [...new Set(items.map(({ providerId, modelId }) => createUniqueModelId(providerId, modelId)))]
      const existingById = new Map<string, UserModelRow>()
      for (let i = 0; i < uniqueIds.length; i += SQLITE_INARRAY_CHUNK) {
        const chunk = uniqueIds.slice(i, i + SQLITE_INARRAY_CHUNK)
        const fetched = tx
          .select()
          .from(userModelTable)
          .where(and(inArray(userModelTable.id, chunk), isNull(userModelTable.deletedAt)))
          .all()
        for (const row of fetched) existingById.set(row.id, row)
      }

      const providerIdsNeedingContext = new Set<string>()
      for (const { providerId, modelId, patch } of items) {
        const existing = existingById.get(createUniqueModelId(providerId, modelId))
        if (
          existing?.presetModelId &&
          (Object.keys(patch) as (keyof UpdateModelDto)[]).map(dtoKeyToDbKey).some(isPresetDeltaField)
        ) {
          providerIdsNeedingContext.add(providerId)
        }
      }
      const providerContexts =
        providerIdsNeedingContext.size > 0
          ? providerService.getReasoningContextsByProviderIdsTx(tx, providerIdsNeedingContext)
          : new Map<string, ReasoningProviderContext>()

      const results: UserModelRow[] = []

      for (const { providerId, modelId, patch } of items) {
        const id = createUniqueModelId(providerId, modelId)
        const existing = existingById.get(id)

        if (!existing || existing.providerId !== providerId || existing.modelId !== modelId) {
          throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
        }

        const updates = this.buildUpdatesTx(tx, existing, patch, providerContexts)
        if (existing.needsRebind && patch.isEnabled === true) updates.needsRebind = false

        if (Object.keys(updates).length === 0) {
          results.push(existing)
          continue
        }

        const [row] = tx.update(userModelTable).set(updates).where(eq(userModelTable.id, existing.id)).returning().all()
        if (existing.needsRebind && patch.isEnabled === true) this.clearModelNeedsRebindTx(tx, existing.id)
        this.enqueueModelSyncTx(tx, row, existing)

        existingById.set(id, row)
        results.push(row)
      }

      return results
    })

    logger.info('Bulk updated models', {
      count: rows.length,
      providers: [...new Set(items.map((item) => item.providerId))]
    })

    return this.enrichRowsFromRegistryTx(db, rows)
  }

  /**
   * Apply a pull-reconcile diff atomically: remove the listed rows and insert
   * the new ones inside one transaction, then return the full model list for
   * the provider so the caller revalidates with the post-reconcile state.
   *
   * Removals are scoped by `providerId` so a caller cannot delete rows owned
   * by a different provider even if it passes a `UniqueModelId` that mentions
   * one. Pins for removed models are purged in the same transaction.
   */
  reconcileForProvider(providerId: string, payload: ProviderModelReconcilePayload): Model[] {
    providerService.assertAvailable(providerId)
    if (payload.toAdd.length === 0 && payload.toRemove.length === 0 && !payload.ollamaVisionIds?.length) {
      return this.list({ providerId })
    }

    const db = application.get('DbService').getDb()
    const removalFilter = this.filterReconcileRemovals(providerId, payload.toRemove, db)
    const toRemove = removalFilter.toRemove
    const result = this.applyProviderModelReconcile(providerId, {
      ...payload,
      toRemove
    })
    const actuallyDeleted = result.deletedIds.length

    if (actuallyDeleted < toRemove.length) {
      // Stale renderer state — caller's toRemove referenced IDs that no longer
      // exist (concurrent edit, second window, race with another sync). The
      // transaction still succeeded but the renderer's diff was based on a
      // stale snapshot. Warn so debugging can correlate; the next /models
      // refetch will reconcile what the user actually sees.
      logger.warn('Reconcile toRemove count mismatch', {
        providerId,
        requestedRemove: toRemove.length,
        actuallyDeleted
      })
    }

    const deletedPresetBackedIds = result.deletedIds.filter((id) => removalFilter.presetBackedRemovalIds.has(id))
    if (deletedPresetBackedIds.length > 0) {
      logger.info('Deleted preset-backed models during reconcile', {
        providerId,
        deletedCount: deletedPresetBackedIds.length,
        deletedIds: deletedPresetBackedIds
      })
    }

    logger.info('Reconciled provider models', {
      providerId,
      added: payload.toAdd.length,
      removed: actuallyDeleted
    })

    return result.models
  }

  private queueModelSyncDeletesTx(tx: DbOrTx, ids: readonly string[]): void {
    if (!this.syncBinding || ids.length === 0) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    let changed = false
    for (const id of ids) {
      const wireId = getSyncModelWireId(state, id)
      if (!wireId) continue
      const key = `model/${wireId}` as const
      changed = discardPendingModelReferences(state, wireId) || changed
      if (state.purgedModels[key] || state.deletedModels[key]) continue
      if (!isSyncEntityTracked(state.models[key])) continue
      const revision = state.revisions[key] ?? 0
      delete state.pending[key]
      delete state.conflicts[key]
      delete state.restoreFollowUps[key]
      delete state.purgeFollowUps[key]
      delete state.needsRebindModels[key]
      if (revision > 0 || findFrozenSyncEdit(state, key)) {
        const record = syncModelLifecycle.safeParse({ key, value: null, action: 'delete' })
        if (record.success) {
          state.pending[key] = { preference: record.data, baseRevision: revision }
          changed = true
        }
      } else {
        changed = markSyncModelRemoved(state, wireId) || changed
      }
    }
    if (changed) writePreferenceSyncState(tx, state)
  }

  private queueModelSyncPermanentTx(tx: DbOrTx, id: string): void {
    if (!this.syncBinding) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const wireId = getSyncModelWireId(state, id)
    if (!wireId) return
    const key = `model/${wireId}` as const
    if (!state.models[key]) return
    const referencesChanged = discardPendingModelReferences(state, wireId)
    if (!isSyncEntityTracked(state.models[key]) && !state.deletedModels[key] && state.pending[key] === undefined) {
      if (state.models[key] || referencesChanged) {
        if (state.models[key]) state.models[key] = 'removed'
        writePreferenceSyncState(tx, state)
      }
      return
    }
    discardModelSettingsForPurge(state, wireId)
    if (state.models[key] !== 'importing') state.models[key] = 'removed'
    delete state.pending[key]
    delete state.conflicts[key]
    delete state.restoreFollowUps[key]
    const deletedRevision = state.deletedModels[key]
    const revision = state.revisions[key] ?? 0
    const frozen = findFrozenSyncEdit(state, key)
    const purge = syncModelLifecycle.safeParse({ key, value: null, action: 'purge' })
    if (deletedRevision !== undefined && !frozen && purge.success) {
      state.pending[key] = { preference: purge.data, baseRevision: deletedRevision }
      delete state.purgeFollowUps[key]
    } else if (revision > 0 || frozen) {
      if (!frozen || !isModelLifecycleSyncRecord(frozen.preference) || frozen.preference.action === 'restore') {
        const record = syncModelLifecycle.safeParse({ key, value: null, action: 'delete' })
        if (record.success) state.pending[key] = { preference: record.data, baseRevision: revision }
      }
      state.purgeFollowUps[key] = true
    } else {
      delete state.pending[key]
      delete state.purgeFollowUps[key]
    }
    writePreferenceSyncState(tx, state)
  }

  private applyProviderModelReconcile(
    providerId: string,
    payload: ProviderModelReconcilePayload
  ): ProviderModelReconcileResult {
    const dbService = application.get('DbService')
    const values = payload.toAdd.map(({ dto, registryData }) => this.buildCreateValues(dto, registryData))
    const deletedIds: string[] = []
    const rows = withSqliteErrors(
      () =>
        dbService.withWriteTx((tx) => {
          for (let i = 0; i < payload.toRemove.length; i += SQLITE_INARRAY_CHUNK) {
            const chunk = payload.toRemove.slice(i, i + SQLITE_INARRAY_CHUNK)
            const now = Date.now()
            const deletedRows = tx
              .update(userModelTable)
              .set({ deletedAt: now, deletedRevision: null, needsRebind: false, isEnabled: false, updatedAt: now })
              .where(
                and(
                  eq(userModelTable.providerId, providerId),
                  inArray(userModelTable.id, chunk),
                  isNull(userModelTable.deletedAt)
                )
              )
              .returning({ id: userModelTable.id })
              .all()
            const deletedChunkIds = deletedRows.map((row) => row.id)
            deletedIds.push(...deletedChunkIds)
            this.queueModelSyncDeletesTx(tx, deletedChunkIds)
          }

          const existingIds = new Set<string>()
          const valueIds = values.map((value) => value.id)
          for (let i = 0; i < valueIds.length; i += SQLITE_INARRAY_CHUNK) {
            const chunk = valueIds.slice(i, i + SQLITE_INARRAY_CHUNK)
            const existing = tx
              .select({ id: userModelTable.id })
              .from(userModelTable)
              .where(inArray(userModelTable.id, chunk))
              .all()
            for (const row of existing) existingIds.add(row.id)
          }
          const state = this.syncBinding ? readPreferenceSyncState(tx, this.syncBinding) : undefined
          const pendingIds = new Set(existingIds)
          const additions = values.filter((value) => {
            const wireId = state && getSyncModelWireId(state, value.id)
            const key = `model/${wireId}` as const
            if (pendingIds.has(value.id) || (wireId && (state?.purgedModels[key] || state?.deletedModels[key])))
              return false
            pendingIds.add(value.id)
            return true
          })
          const INSERT_CHUNK_SIZE = 500
          for (let offset = 0; offset < additions.length; offset += INSERT_CHUNK_SIZE) {
            const inserted = insertManyWithOrderKey(
              tx,
              userModelTable,
              additions.slice(offset, offset + INSERT_CHUNK_SIZE),
              {
                pkColumn: userModelTable.id,
                scope: eq(userModelTable.providerId, providerId)
              }
            ) as UserModelRow[]
            for (const row of inserted) this.enqueueModelSyncTx(tx, row)
          }

          const current = tx
            .select()
            .from(userModelTable)
            .where(and(eq(userModelTable.providerId, providerId), isNull(userModelTable.deletedAt)))
            .orderBy(asc(userModelTable.orderKey))
            .all()
          if (!payload.ollamaVisionIds?.length) return current
          const provider = providerService.getReasoningContextsByProviderIdsTx(tx, [providerId]).get(providerId)
          if (!provider || !isOllamaProvider({ ...provider, presetProviderId: provider.presetProviderId ?? undefined }))
            return current

          // Merge into the transaction's snapshot. A user may have edited the row during discovery.
          const discovered = new Set(payload.ollamaVisionIds)
          for (const row of current) {
            if (!discovered.has(row.id) || row.presetModelId !== null || hasExplicitInputModalities(row)) continue
            assertCompleteCustomModelRow(row)
            if (row.capabilities.includes(MODEL_CAPABILITY.IMAGE_RECOGNITION)) continue
            row.capabilities = [...row.capabilities, MODEL_CAPABILITY.IMAGE_RECOGNITION]
            tx.update(userModelTable).set({ capabilities: row.capabilities }).where(eq(userModelTable.id, row.id)).run()
          }
          return current
        }),
      createModelsSqliteHandlers(values)
    )

    notifyModelsDeleted(deletedIds, [], createModelDeletionReferenceChanges())
    notifyDataApiDataChange([{ endpoint: '/model-sync-conflicts/:uniqueModelId*', entityIds: deletedIds }])
    return { models: this.enrichRowsFromRegistryTx(dbService.getDb(), rows), deletedIds }
  }

  /**
   * Move a custom model to the local Recycle Bin, or permanently delete a
   * model that is already there. Ordinary deletion preserves pins, sessions,
   * plugin state, and configuration for restore.
   */
  delete(providerId: string, modelId: string, query: DeleteModelQuery = {}): void {
    providerService.assertAvailable(providerId)
    assertManagedCherryAiDefaultModelMutationAllowed(providerId, modelId, `delete model ${providerId}/${modelId}`)

    const uniqueModelId = createUniqueModelId(providerId, modelId)
    assertModelNotUsedAsDefaultModel(uniqueModelId, `delete model ${uniqueModelId}`)
    const permanent = query.permanent === true

    let affectedSessionIds: string[] = []
    const referenceChanges = createModelDeletionReferenceChanges()
    withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          const row = tx
            .select()
            .from(userModelTable)
            .where(and(eq(userModelTable.providerId, providerId), eq(userModelTable.modelId, modelId)))
            .get()
          if (!row) throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
          assertModelsNotUsedByKnowledgeBasesTx(tx, [row.id], `delete model ${uniqueModelId}`)
          if (permanent) {
            if (row.deletedAt == null) {
              throw DataApiErrorFactory.invalidOperation(
                `permanently delete model ${uniqueModelId}`,
                'model must be moved to the Recycle Bin before permanent deletion'
              )
            }
            if (query.archivedAt !== undefined && row.deletedAt !== query.archivedAt)
              throw DataApiErrorFactory.conflict('Model archive entry changed', 'Model')
            affectedSessionIds = selectSessionsUsingModelsTx(tx, [uniqueModelId])
            const rows = tx
              .delete(userModelTable)
              .where(and(eq(userModelTable.providerId, providerId), eq(userModelTable.modelId, modelId)))
              .returning({ id: userModelTable.id })
              .all()
            if (rows.length === 0) {
              throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
            }
            affectedSessionIds.push(
              ...clearDeletedLocalAgentModelsTx(
                tx,
                rows.map(({ id }) => id)
              )
            )
            clearDeletedModelReferencesTx(tx, [rows[0].id], referenceChanges)
            pinService.purgeForEntityTx(tx, 'model', rows[0].id)
            pluginStorageService.purgeForEntityTx(tx, 'model', rows[0].id)
            this.queueModelSyncPermanentTx(tx, rows[0].id)
            return
          }
          if (row.deletedAt != null) {
            throw DataApiErrorFactory.conflict('Model is already in the Recycle Bin', 'Model')
          }
          const now = Math.max(Date.now(), row.updatedAt + 1)
          tx.update(userModelTable)
            .set({
              deletedAt: now,
              deletedRevision: null,
              needsRebind: false,
              isEnabled: false,
              updatedAt: now
            })
            .where(eq(userModelTable.id, row.id))
            .run()
          this.queueModelSyncDeletesTx(tx, [row.id])
        }),
      deleteModelsSqliteHandlers(`${providerId}/${modelId}`)
    )
    if (permanent) {
      pinService.notifyPurged()
      notifyModelsDeleted([uniqueModelId], affectedSessionIds, referenceChanges)
    } else {
      notifyModelsDeleted([uniqueModelId], [], referenceChanges)
    }
    notifyDataApiDataChange([
      { endpoint: '/models', kind: 'membership', entityIds: [uniqueModelId] },
      { endpoint: '/model-sync-conflicts/:uniqueModelId*', entityIds: [uniqueModelId] },
      { endpoint: '/models/:uniqueModelId*', entityIds: [uniqueModelId] }
    ])

    logger.info(permanent ? 'Permanently deleted model' : 'Moved model to Recycle Bin', { providerId, modelId })
  }

  restore(providerId: string, modelId: string, dto: RestoreModelDto = {}): Model {
    providerService.assertAvailable(providerId)
    assertManagedCherryAiDefaultModelMutationAllowed(providerId, modelId, `restore model ${providerId}/${modelId}`)
    const uniqueModelId = createUniqueModelId(providerId, modelId)
    const dbService = application.get('DbService')
    const row = dbService.withWriteTx((tx) => {
      const existing = tx.select().from(userModelTable).where(eq(userModelTable.id, uniqueModelId)).get()
      if (!existing) throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
      if (existing.deletedAt == null) {
        throw DataApiErrorFactory.conflict('Model is not in the Recycle Bin', 'Model')
      }
      if (dto.archivedAt !== undefined && existing.deletedAt !== dto.archivedAt)
        throw DataApiErrorFactory.conflict('Model archive entry changed', 'Model')
      if (this.syncBinding) {
        const state = readPreferenceSyncState(tx, this.syncBinding)
        const wireId = getSyncModelWireId(state, uniqueModelId)
        const key = `model/${wireId}` as const
        if (wireId && state.models[key]) {
          if (state.purgedModels[key]) {
            throw DataApiErrorFactory.invalidOperation(
              `restore model ${uniqueModelId}`,
              'model was permanently deleted'
            )
          }
          const deletedRevision = state.deletedModels[key]
          if (deletedRevision !== undefined) {
            if (dto.deletedRevision !== undefined && dto.deletedRevision !== deletedRevision) {
              throw DataApiErrorFactory.conflict('Model deletion revision changed', 'Model')
            }
            const frozen = findFrozenSyncEdit(state, key)
            if (frozen) {
              throw DataApiErrorFactory.conflict('Model deletion is still being synchronized', 'Model')
            }
            const conflictLocal = state.conflicts[key]?.local
            if (conflictLocal && conflictLocal.key === key && !isModelLifecycleSyncRecord(conflictLocal)) {
              state.restoreFollowUps[key] = conflictLocal
            }
            delete state.conflicts[key]
            delete state.pending[key]
            delete state.purgeFollowUps[key]
            delete state.needsRebindModels[key]
            const record = syncModelLifecycle.safeParse({
              key,
              value: null,
              action: 'restore',
              restoreRevision: deletedRevision
            })
            if (!record.success) throw new Error('Preference sync could not build a model restore')
            state.pending[key] = { preference: record.data, baseRevision: deletedRevision }
          } else {
            if (findFrozenSyncEdit(state, key)) {
              throw DataApiErrorFactory.conflict('Model deletion is still being synchronized', 'Model')
            }
            delete state.pending[key]
            delete state.purgeFollowUps[key]
            delete state.needsRebindModels[key]
            if (state.models[key] === 'removed') state.models[key] = 'linked'
          }
          writePreferenceSyncState(tx, state)
        }
      }
      const updatedAt = Math.max(Date.now(), existing.updatedAt + 1)
      const [updated] = tx
        .update(userModelTable)
        .set({
          deletedAt: null,
          deletedRevision: null,
          needsRebind: false,
          isEnabled: false,
          updatedAt
        })
        .where(eq(userModelTable.id, uniqueModelId))
        .returning()
        .all()
      if (!updated) throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
      return updated
    })
    notifyModelsDeleted([uniqueModelId], [], createModelDeletionReferenceChanges())
    notifyDataApiDataChange([
      { endpoint: '/models', kind: 'membership', entityIds: [uniqueModelId] },
      { endpoint: '/model-sync-conflicts/:uniqueModelId*', entityIds: [uniqueModelId] },
      { endpoint: '/models/:uniqueModelId*', entityIds: [uniqueModelId] }
    ])
    logger.info('Restored model from Recycle Bin', { providerId, modelId })
    return this.enrichRowsFromRegistryTx(dbService.getDb(), [row])[0]
  }

  /**
   * Delete multiple models atomically.
   */
  bulkDelete(items: { providerId: string; modelId: string }[], query: Pick<DeleteModelQuery, 'permanent'> = {}): void {
    if (items.length === 0) return
    assertProvidersAvailable(items.map((item) => item.providerId))
    const permanent = query.permanent === true

    const uniqueItems = new Map<string, { providerId: string; modelId: string }>()

    for (const item of items) {
      assertManagedCherryAiDefaultModelMutationAllowed(
        item.providerId,
        item.modelId,
        `delete model ${item.providerId}/${item.modelId}`
      )
      uniqueItems.set(createUniqueModelId(item.providerId, item.modelId), item)
    }

    for (const [id, item] of uniqueItems) {
      assertModelNotUsedAsDefaultModel(id, `delete model ${item.providerId}/${item.modelId}`)
    }

    const ids = [...uniqueItems.keys()]
    let affectedSessionIds: string[] = []
    const referenceChanges = createModelDeletionReferenceChanges()

    withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          const rowsById = new Map<string, UserModelRow>()
          for (let i = 0; i < ids.length; i += SQLITE_INARRAY_CHUNK) {
            const chunk = ids.slice(i, i + SQLITE_INARRAY_CHUNK)
            const existingRows = tx.select().from(userModelTable).where(inArray(userModelTable.id, chunk)).all()
            for (const row of existingRows) rowsById.set(row.id, row)
          }

          const missingId = ids.find((id) => !rowsById.has(id))
          if (missingId) throw DataApiErrorFactory.notFound('Model', missingId)
          const rows = ids.map((id) => rowsById.get(id)!)
          assertModelsNotUsedByKnowledgeBasesTx(
            tx,
            ids,
            ids.length === 1 ? `delete model ${ids[0]}` : `delete batch(${ids.length} items)`
          )

          if (permanent) {
            const activeId = rows.find((row) => row.deletedAt == null)?.id
            if (activeId) {
              throw DataApiErrorFactory.invalidOperation(
                `permanently delete model ${activeId}`,
                'model must be moved to the Recycle Bin before permanent deletion'
              )
            }
            affectedSessionIds = selectSessionsUsingModelsTx(tx, ids)
            for (let i = 0; i < ids.length; i += SQLITE_INARRAY_CHUNK) {
              const chunk = ids.slice(i, i + SQLITE_INARRAY_CHUNK)
              const deletedRows = tx
                .delete(userModelTable)
                .where(inArray(userModelTable.id, chunk))
                .returning({ id: userModelTable.id })
                .all()
              if (deletedRows.length > 0) {
                const deletedChunkIds = deletedRows.map((row) => row.id)
                affectedSessionIds.push(...clearDeletedLocalAgentModelsTx(tx, deletedChunkIds))
                clearDeletedModelReferencesTx(tx, deletedChunkIds, referenceChanges)
                pinService.purgeForEntitiesTx(tx, 'model', deletedChunkIds)
                pluginStorageService.purgeForEntitiesTx(tx, 'model', deletedChunkIds)
                for (const id of deletedChunkIds) this.queueModelSyncPermanentTx(tx, id)
              }
            }
            return
          }

          const trashedId = rows.find((row) => row.deletedAt != null)?.id
          if (trashedId) {
            throw DataApiErrorFactory.conflict(`Model ${trashedId} is already in the Recycle Bin`, 'Model')
          }
          const now = Date.now()
          for (let i = 0; i < ids.length; i += SQLITE_INARRAY_CHUNK) {
            const chunk = ids.slice(i, i + SQLITE_INARRAY_CHUNK)
            tx.update(userModelTable)
              .set({ deletedAt: now, deletedRevision: null, needsRebind: false, isEnabled: false, updatedAt: now })
              .where(inArray(userModelTable.id, chunk))
              .run()
          }
          this.queueModelSyncDeletesTx(tx, ids)
        }),
      deleteModelsSqliteHandlers(ids.length === 1 ? ids[0] : `batch(${ids.length} items)`)
    )
    if (permanent) pinService.notifyPurged()
    notifyModelsDeleted(ids, permanent ? affectedSessionIds : [], referenceChanges)
    notifyDataApiDataChange([
      { endpoint: '/models', kind: 'membership', entityIds: ids },
      { endpoint: '/model-sync-conflicts/:uniqueModelId*', entityIds: ids },
      ...ids.map((id) => ({ endpoint: '/models/:uniqueModelId*' as const, entityIds: [id] }))
    ])

    logger.info(permanent ? 'Permanently deleted models' : 'Moved models to Recycle Bin', {
      count: ids.length,
      providers: [...new Set([...uniqueItems.values()].map((item) => item.providerId))]
    })
  }
}

export const modelService = new ModelService()
registerDataService('ModelService', modelService)
