/**
 * Model Service - handles model CRUD operations
 *
 * Provides business logic for:
 * - Model CRUD operations
 * - Row to Model conversion
 * - Registry import support
 */

import { and, asc, eq, inArray, type SQL } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import type { ModelLookupResult } from '@cherrystudio/provider-registry'
import { inferReasoningOwnedBy, REASONING_FORMAT_PROFILES } from '@cherrystudio/provider-registry'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import type { InsertUserModelRow, UserModelRow } from '@data/db/schemas/userModel'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { defaultHandlersFor, type SqliteErrorHandlers, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbType } from '@data/db/types'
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
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CreateModelDto, ListModelsQuery, UpdateModelDto } from '@shared/data/api/schemas/models'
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
import { createUniqueModelId, MODEL_CAPABILITY, ReasoningConfigSchema } from '@shared/data/types/model'
import {
  MODEL_METADATA_FIELDS,
  type ModelMetadataField,
  type ProviderModelMetadata
} from '@shared/data/types/modelMetadata'
import { getRawModelId, projectModelParameterSupport } from '@shared/utils/model'
import { isOllamaProvider, isSupportedOpenRouterChatModel } from '@shared/utils/provider'

import { getModelMetadataSources, providerMetadataPatch } from './modelMetadata'

const logger = loggerService.withContext('DataApi:ModelService')
const SQLITE_INARRAY_CHUNK = 500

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
    isEnabled: row.isEnabled,
    isHidden: row.isHidden,
    isDeprecated: row.isDeprecated,
    notes: row.notes ?? undefined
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
    isEnabled: row.isEnabled,
    isHidden: row.isHidden,
    isDeprecated: row.isDeprecated,
    notes: row.notes ?? undefined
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
    const values = this.buildCreateBaseValues(dto, registryData)
    const sources = getModelMetadataSources({ ...values, metadataSources: null } as UserModelRow)
    if (dto.capabilities === undefined) sources.capabilities = values.presetModelId ? 'registry' : 'unknown'
    for (const field of MODEL_METADATA_FIELDS) {
      const value = dto.providerMetadata?.[field]
      if (value === undefined) continue
      if (dto[field] !== undefined && !isEqual(dto[field], value)) continue
      ;(values as Record<string, unknown>)[field] = value
      sources[field] = 'provider'
    }
    values.providerMetadata = dto.providerMetadata
    values.metadataSources = sources
    return values
  }

  private buildCreateBaseValues(dto: CreateModelDto, registryData?: CreateModelRegistryData): NewUserModelInput {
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
    const editedMetadata = MODEL_METADATA_FIELDS.filter((field) => dto[field] !== undefined)
    if (editedMetadata.length) {
      const sources = getModelMetadataSources(existing, this.enrichRowsFromRegistryTx(tx, [existing])[0])
      const effective = this.enrichRowsFromRegistryTx(tx, [existing])[0]
      for (const field of editedMetadata) {
        // null and undefined both represent an absent limit: tabbing through an
        // already blank field submits null while the effective value is
        // undefined, and marking that as 'user' would freeze refresh. A real
        // clear of a populated field (null vs a number) still counts as 'user'.
        const submitted = dto[field] === null ? undefined : dto[field]
        const current = effective[field] === null ? undefined : effective[field]
        if (JSON.stringify(submitted) !== JSON.stringify(current)) sources[field] = 'user'
      }
      updates.metadataSources = sources
    }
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
        (id) => !managedDefaultIds.has(id) && !userDefaultIds.has(id) && !removableCustomModelIds.has(id)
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

    const conditions: SQL[] = []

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
    // Pair each resolved model with its source row: registry resolution can
    // rewrite the model id (logical -> wire via gateway routing), so an
    // id-keyed remap loses rows. Nothing is written back.
    return this.resolveRowsFromRegistryTx(tx, rows).map(({ row, model }) => ({
      ...model,
      providerMetadata: row.providerMetadata ?? undefined,
      metadataSources: getModelMetadataSources(row, model)
    }))
  }

  private resolveRowsFromRegistryTx(
    tx: Pick<DbType, 'select'>,
    rows: UserModelRow[]
  ): Array<{ row: UserModelRow; model: Model }> {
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
            return {
              row,
              model: { ...applyStoredModelState(applyStoredPresetDeltas(providerModel, row), row), presetModelId: null }
            }
          }
          if (!presetModel) {
            return { row, model: createPresetFallback(row, reasoningProfile.wire, serviceTierControl) }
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
          return {
            row,
            model: applyStoredModelState(imageGeneration ? { ...resolved, imageGeneration } : resolved, row)
          }
        } catch (error) {
          logger.warn('Registry enrichment failed; serving preset-backed model with a minimal fallback', {
            providerId: row.providerId,
            modelId: row.modelId,
            error
          })
          return { row, model: createPresetFallback(row) }
        }
      }

      const model = customRowToRuntimeModel(row)
      const modelId = model.apiModelId
      if (!modelId) return { row, model }
      if (row.providerId === LOCAL_LLM_PROVIDER_ID) {
        if (!model.reasoning?.controls?.length) return { row, model }
        // Skip cloud registry lookups for local bundles while still materializing runtime efforts.
        const reasoning = projectRuntimeReasoning(model.reasoning, REASONING_FORMAT_PROFILES['openai-chat'].wire)
        return {
          row,
          model: {
            ...model,
            reasoning: {
              ...reasoning,
              ...(row.reasoning?.defaultEffort !== undefined ? { defaultEffort: row.reasoning.defaultEffort } : {})
            }
          }
        }
      }
      try {
        const { providerModel, presetModel, registryOverride, reasoningProfile, serviceTierControl } =
          providerRegistryService.resolveModel(providerContext, modelId, row.endpointTypes ?? undefined)
        if (providerModel) {
          return {
            row,
            model: { ...applyStoredModelState(applyStoredPresetDeltas(providerModel, row), row), presetModelId: null }
          }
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
        return { row, model: Object.keys(updates).length > 0 ? { ...model, ...updates } : model }
      } catch (error) {
        // A registry-lookup failure must not silently strip a model's
        // imageGeneration / capabilities — log so a real registry/IO fault
        // is diagnosable rather than masquerading as "model isn't image-gen".
        logger.warn('Registry enrichment failed; serving model without registry metadata', {
          providerId: model.providerId,
          modelId,
          error
        })
        return { row, model }
      }
    })

    return models.map(({ row, model }) => {
      const provider = providerContexts.get(model.providerId)
      return {
        row,
        model:
          provider && !isSupportedOpenRouterChatModel(provider, getRawModelId(model))
            ? { ...model, isEnabled: false, supportsChat: false }
            : model
      }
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
    if (!row || !this.isAvailable(row.model)) return null

    return this.enrichRowsFromRegistryTx(tx, [row.model])[0] ?? null
  }

  /** Check model existence under an available provider. */
  existsByIdTx(tx: Pick<DbType, 'select'>, id: string): boolean {
    const [row] = selectWithProviderIdentity(tx).where(eq(userModelTable.id, id)).limit(1).all()
    return row !== undefined && isProviderIdentityAvailable(row)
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
      rows.map((row) => row.model)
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
      .where(and(eq(userModelTable.providerId, providerId), eq(userModelTable.modelId, modelId)))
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

  /** Explicit opt-in refresh or single-field reset. Listing never calls this. */
  applyProviderMetadata(
    providerId: string,
    modelId: string,
    incoming: ProviderModelMetadata,
    resetField?: ModelMetadataField
  ): Model {
    providerService.assertAvailable(providerId)
    assertManagedCherryAiDefaultModelMutationAllowed(providerId, modelId, 'refresh model metadata')
    const db = application.get('DbService').getDb()
    const result = db.transaction((tx) => {
      const [existing] = tx
        .select()
        .from(userModelTable)
        .where(and(eq(userModelTable.providerId, providerId), eq(userModelTable.modelId, modelId)))
        .limit(1)
        .all()
      if (!existing) throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
      if (resetField && existing.providerMetadata?.[resetField] === undefined) {
        throw DataApiErrorFactory.invalidOperation(
          'reset provider metadata',
          'No provider value is available for this field'
        )
      }
      const resolved = this.enrichRowsFromRegistryTx(tx, [existing])[0]
      const updates = providerMetadataPatch(existing, resetField ? {} : incoming, resolved, resetField)
      const [row] = tx.update(userModelTable).set(updates).where(eq(userModelTable.id, existing.id)).returning().all()
      return this.enrichRowsFromRegistryTx(tx, [row])[0]
    })
    notifyDataApiDataChange([
      { endpoint: '/models', kind: 'projection' },
      { endpoint: '/models/:uniqueModelId*', routeParams: { uniqueModelId: result.id } }
    ])
    return result
  }

  /**
   * Update an existing model
   */
  update(providerId: string, modelId: string, dto: UpdateModelDto): Model {
    providerService.assertAvailable(providerId)
    assertManagedCherryAiDefaultModelPatchAllowed(providerId, modelId, dto)

    const db = application.get('DbService').getDb()

    // Fetch existing row (also verifies existence)
    const [existing] = db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, providerId), eq(userModelTable.modelId, modelId)))
      .limit(1)
      .all()

    if (!existing) {
      throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
    }

    const updates = this.buildUpdatesTx(db, existing, dto)

    if (Object.keys(updates).length === 0) {
      return this.enrichRowsFromRegistryTx(db, [existing])[0]
    }

    const [row] = db
      .update(userModelTable)
      .set(updates)
      .where(and(eq(userModelTable.providerId, providerId), eq(userModelTable.modelId, modelId)))
      .returning()
      .all()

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
        const fetched = tx.select().from(userModelTable).where(inArray(userModelTable.id, chunk)).all()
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

        if (Object.keys(updates).length === 0) {
          results.push(existing)
          continue
        }

        const [row] = tx.update(userModelTable).set(updates).where(eq(userModelTable.id, existing.id)).returning().all()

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

  private applyProviderModelReconcile(
    providerId: string,
    payload: ProviderModelReconcilePayload
  ): ProviderModelReconcileResult {
    const dbService = application.get('DbService')
    const values = payload.toAdd.map(({ dto, registryData }) => this.buildCreateValues(dto, registryData))
    const deletedIds: string[] = []
    const affectedSessionIds: string[] = []
    const referenceChanges = createModelDeletionReferenceChanges()
    const rows = withSqliteErrors(
      () =>
        dbService.withWriteTx((tx) => {
          for (let i = 0; i < payload.toRemove.length; i += SQLITE_INARRAY_CHUNK) {
            const chunk = payload.toRemove.slice(i, i + SQLITE_INARRAY_CHUNK)
            // Read affected session overrides before the rows go: the FK clears
            // agent_session.model on delete and only these ids know which sessions re-fetched.
            affectedSessionIds.push(...selectSessionsUsingModelsTx(tx, chunk))
            const deletedRows = tx
              .delete(userModelTable)
              .where(and(eq(userModelTable.providerId, providerId), inArray(userModelTable.id, chunk)))
              .returning({ id: userModelTable.id })
              .all()
            deletedIds.push(...deletedRows.map((row) => row.id))
            if (deletedRows.length > 0) {
              const deletedChunkIds = deletedRows.map((row) => row.id)
              affectedSessionIds.push(...clearDeletedLocalAgentModelsTx(tx, deletedChunkIds))
              clearDeletedModelReferencesTx(tx, deletedChunkIds, referenceChanges)
              pinService.purgeForEntitiesTx(tx, 'model', deletedChunkIds)
              pluginStorageService.purgeForEntitiesTx(tx, 'model', deletedChunkIds)
            }
          }

          // Chunk per-INSERT to stay under SQLite's compound-statement parameter limit.
          const INSERT_CHUNK_SIZE = 500
          for (let offset = 0; offset < values.length; offset += INSERT_CHUNK_SIZE) {
            insertManyWithOrderKey(tx, userModelTable, values.slice(offset, offset + INSERT_CHUNK_SIZE), {
              pkColumn: userModelTable.id,
              scope: eq(userModelTable.providerId, providerId)
            })
          }

          const current = tx
            .select()
            .from(userModelTable)
            .where(eq(userModelTable.providerId, providerId))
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

    if (deletedIds.length > 0) pinService.notifyPurged()
    notifyModelsDeleted(deletedIds, affectedSessionIds, referenceChanges)
    return { models: this.enrichRowsFromRegistryTx(dbService.getDb(), rows), deletedIds }
  }

  /**
   * Delete a model
   */
  delete(providerId: string, modelId: string): void {
    providerService.assertAvailable(providerId)
    assertManagedCherryAiDefaultModelMutationAllowed(providerId, modelId, `delete model ${providerId}/${modelId}`)

    const uniqueModelId = createUniqueModelId(providerId, modelId)
    assertModelNotUsedAsDefaultModel(uniqueModelId, `delete model ${uniqueModelId}`)

    let affectedSessionIds: string[] = []
    const referenceChanges = createModelDeletionReferenceChanges()
    withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          affectedSessionIds = selectSessionsUsingModelsTx(tx, [uniqueModelId])
          const rows = tx
            .delete(userModelTable)
            .where(and(eq(userModelTable.providerId, providerId), eq(userModelTable.modelId, modelId)))
            .returning({ id: userModelTable.id })
            .all()

          if (rows.length === 0) {
            throw DataApiErrorFactory.notFound('Model', `${providerId}/${modelId}`)
          }

          affectedSessionIds.push(...clearDeletedLocalAgentModelsTx(tx, [rows[0].id]))
          clearDeletedModelReferencesTx(tx, [rows[0].id], referenceChanges)
          pinService.purgeForEntityTx(tx, 'model', rows[0].id)
          pluginStorageService.purgeForEntityTx(tx, 'model', rows[0].id)
        }),
      deleteModelsSqliteHandlers(`${providerId}/${modelId}`)
    )
    pinService.notifyPurged()
    notifyModelsDeleted([uniqueModelId], affectedSessionIds, referenceChanges)

    logger.info('Deleted model', { providerId, modelId })
  }

  /**
   * Delete multiple models atomically.
   */
  bulkDelete(items: { providerId: string; modelId: string }[]): void {
    if (items.length === 0) return
    assertProvidersAvailable(items.map((item) => item.providerId))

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
          const existingIds = new Set<string>()
          for (let i = 0; i < ids.length; i += SQLITE_INARRAY_CHUNK) {
            const chunk = ids.slice(i, i + SQLITE_INARRAY_CHUNK)
            const existingRows = tx
              .select({ id: userModelTable.id })
              .from(userModelTable)
              .where(inArray(userModelTable.id, chunk))
              .all()
            for (const row of existingRows) existingIds.add(row.id)
          }

          const missingId = ids.find((id) => !existingIds.has(id))
          if (missingId) {
            throw DataApiErrorFactory.notFound('Model', missingId)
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
            }
          }
        }),
      deleteModelsSqliteHandlers(ids.length === 1 ? ids[0] : `batch(${ids.length} items)`)
    )
    pinService.notifyPurged()
    notifyModelsDeleted(ids, affectedSessionIds, referenceChanges)

    logger.info('Bulk deleted models', {
      count: ids.length,
      providers: [...new Set([...uniqueItems.values()].map((item) => item.providerId))]
    })
  }
}

export const modelService = new ModelService()
