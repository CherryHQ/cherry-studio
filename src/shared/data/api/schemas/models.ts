/**
 * Model API Schema definitions
 *
 * Contains all model-related endpoints for CRUD operations.
 * DTO types are derived from Zod schemas in ../../types/model
 */

import * as z from 'zod'

import {
  ENDPOINT_TYPE,
  type ImageGenerationSupport,
  MODALITY,
  type Model,
  MODEL_CAPABILITY,
  objectValues,
  CustomParametersSchema,
  ParameterSupportDbSchema,
  ReasoningConfigSchema,
  RuntimeModelPricingSchema,
  ThinkingTokenLimitsSchema,
  type UniqueModelId,
  UniqueModelIdSchema
} from '../../types/model'

/** Query parameters for listing models */
export const ListModelsQuerySchema = z.object({
  /** Filter by provider ID */
  providerId: z.string().optional(),
  /** Filter by capability (ModelCapability string value) */
  capability: z.enum(objectValues(MODEL_CAPABILITY)).optional(),
  /** Filter by enabled status */
  enabled: z.boolean().optional(),
  /** List models in the Recycle Bin instead of active models */
  inTrash: z.boolean().optional()
})
export type ListModelsQuery = z.infer<typeof ListModelsQuerySchema>

/** Intrinsic provider-declared reasoning controls only; excludes user-owned defaultEffort overrides. */
export const ProviderReasoningSchema = z.strictObject({
  controls: ReasoningConfigSchema.shape.controls.unwrap().min(1),
  thinkingTokenLimits: ThinkingTokenLimitsSchema.optional()
})
export type ProviderReasoningDto = z.infer<typeof ProviderReasoningSchema>

/** DTO for creating a new model */
const PositiveModelTokenLimitSchema = z.number().int().positive()

export const CreateModelSchema = z.strictObject({
  /** Provider ID */
  providerId: z.string().min(1),
  /** Model ID (used in API calls) */
  modelId: z.string().min(1),
  /** Associated preset model ID */
  presetModelId: z.string().optional(),
  /** Display name */
  name: z.string().optional(),
  /** Description */
  description: z.string().optional(),
  /** UI grouping */
  group: z.string().optional(),
  /** Capabilities */
  capabilities: z.array(z.enum(objectValues(MODEL_CAPABILITY))).optional(),
  /** Input modalities */
  inputModalities: z.array(z.enum(objectValues(MODALITY))).optional(),
  /** Output modalities */
  outputModalities: z.array(z.enum(objectValues(MODALITY))).optional(),
  /** Endpoint types */
  endpointTypes: z.array(z.enum(objectValues(ENDPOINT_TYPE))).optional(),
  /** Context window size */
  contextWindow: PositiveModelTokenLimitSchema.optional(),
  /** Maximum input tokens */
  maxInputTokens: PositiveModelTokenLimitSchema.optional(),
  /** Maximum output tokens */
  maxOutputTokens: PositiveModelTokenLimitSchema.optional(),
  /** Streaming support */
  supportsStreaming: z.boolean().optional(),
  /** Parameter support (DB form) */
  parameterSupport: ParameterSupportDbSchema.optional(),
  /** User default only; intrinsic controls remain catalog-owned. */
  reasoning: z
    .strictObject({ defaultEffort: ReasoningConfigSchema.shape.defaultEffort.unwrap().nullable().optional() })
    .optional(),
  /** Provider-declared intrinsic controls used only when the registry has no match. */
  providerReasoning: ProviderReasoningSchema.optional(),
  /** Pricing configuration */
  pricing: RuntimeModelPricingSchema.optional(),
  customParameters: CustomParametersSchema.optional()
})
export type CreateModelDto = z.infer<typeof CreateModelSchema>

export const MODELS_BATCH_MAX_ITEMS = 500
export const MODELS_BULK_UPDATE_MAX_ITEMS = 1000
export const MODELS_DELETE_MAX_IDS = 1000
export const MODELS_RECONCILE_MAX_ITEMS = 5000

/**
 * `POST /models` intentionally accepts arrays only.
 *
 * This keeps the transport contract and response shape stable: callers always
 * send `CreateModelDto[]` and always receive `Model[]`, while single-item
 * convenience is handled by higher layers such as renderer hooks.
 */
export const CreateModelsSchema = z.array(CreateModelSchema).min(1).max(MODELS_BATCH_MAX_ITEMS)
export type CreateModelsDto = z.infer<typeof CreateModelsSchema>

/** DTO for updating an existing model — CreateModelDto minus identity fields, all optional, plus status fields */
export const UpdateModelSchema = CreateModelSchema.omit({
  providerId: true,
  modelId: true,
  presetModelId: true,
  // Create-time provider metadata; a PATCH must not accept and drop it.
  providerReasoning: true
})
  .partial()
  .extend({
    /** `null` explicitly clears a stored limit; `undefined` or an absent key leaves it unchanged. */
    contextWindow: PositiveModelTokenLimitSchema.nullable().optional(),
    maxInputTokens: PositiveModelTokenLimitSchema.nullable().optional(),
    maxOutputTokens: PositiveModelTokenLimitSchema.nullable().optional(),
    isEnabled: z.boolean().optional(),
    isHidden: z.boolean().optional(),
    isDeprecated: z.boolean().optional(),
    notes: z.string().optional()
  })
export type UpdateModelDto = z.infer<typeof UpdateModelSchema>

/**
 * `PATCH /models` body item: a single (uniqueModelId, patch) pair.
 *
 * Mirrors the row-level `PATCH /models/:uniqueModelId*` contract so callers can
 * lift one-off updates into a batch without changing field semantics.
 */
export const BulkUpdateModelItemSchema = z.object({
  uniqueModelId: UniqueModelIdSchema,
  patch: UpdateModelSchema
})
export type BulkUpdateModelItem = z.infer<typeof BulkUpdateModelItemSchema>

/**
 * `PATCH /models` accepts arrays only, applied atomically in one transaction.
 *
 * Matches the `POST /models` array-only convention: callers always send an
 * array and always receive `Model[]`, while single-item convenience stays at
 * the row-level `PATCH /models/:uniqueModelId*` endpoint.
 */
export const BulkUpdateModelsSchema = z.array(BulkUpdateModelItemSchema).min(1).max(MODELS_BULK_UPDATE_MAX_ITEMS)
export type BulkUpdateModelsDto = z.infer<typeof BulkUpdateModelsSchema>

const DeleteModelsIdsQueryValueSchema = z.union([
  UniqueModelIdSchema.transform((id) => [id]),
  z.array(UniqueModelIdSchema).min(1).max(MODELS_DELETE_MAX_IDS)
])

/** Query params for `DELETE /models`: one or more model IDs, deleted atomically.
 * A string value is one UniqueModelId; arrays represent repeated/structured query values. */
export const DeleteModelsQuerySchema = z.strictObject({
  ids: DeleteModelsIdsQueryValueSchema,
  /** Permanently remove trashed models and their dependent data */
  permanent: z.literal(true).optional()
})
export type DeleteModelsQuery = z.input<typeof DeleteModelsQuerySchema>

/** Query parameters for DELETE /models/:uniqueModelId* */
export const DeleteModelQuerySchema = z.strictObject({
  permanent: z.literal(true).optional(),
  archivedAt: z.number().int().nonnegative().optional()
})
export type DeleteModelQuery = z.infer<typeof DeleteModelQuerySchema>

/** Body for POST /models/:uniqueModelId*\/restore */
export const RestoreModelSchema = z.strictObject({
  deletedRevision: z.number().int().positive().optional(),
  archivedAt: z.number().int().nonnegative().optional()
})
export type RestoreModelDto = z.infer<typeof RestoreModelSchema>

/**
 * `POST /providers/:providerId/models:reconcile` body.
 *
 * Pull-reconcile applies additions, removals and optional Ollama vision
 * discoveries from the upstream list. Apply them as
 * one atomic step so the user never observes a half-applied diff. The cap is
 * `MODELS_RECONCILE_MAX_ITEMS` — the service
 * chunks per-INSERT inside the transaction to stay under SQLite's
 * compound-statement parameter limit.
 */
export const ReconcileProviderModelsSchema = z.strictObject({
  toAdd: z.array(CreateModelSchema).max(MODELS_RECONCILE_MAX_ITEMS),
  toRemove: z.array(UniqueModelIdSchema).max(MODELS_RECONCILE_MAX_ITEMS),
  // Positive discoveries only. An incomplete Ollama listing must never clear a saved capability.
  ollamaVisionIds: z.array(UniqueModelIdSchema).max(MODELS_RECONCILE_MAX_ITEMS).optional()
})
export type ReconcileProviderModelsDto = z.infer<typeof ReconcileProviderModelsSchema>

/** Query parameters for resolving raw SDK model IDs against registry presets */
export const ResolveProviderModelsQuerySchema = z.strictObject({
  /**
   * Raw model IDs from SDK listModels(), repeated as ?ids=a&ids=b or provided as an array by IPC callers.
   */
  ids: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)])
})
export type ResolveProviderModelsQuery = z.infer<typeof ResolveProviderModelsQuerySchema>

/**
 * Model API Schema definitions
 */
export type ModelSyncConflictField =
  | 'name'
  | 'capabilities'
  | 'supportsStreaming'
  | 'contextWindow'
  | 'maxInputTokens'
  | 'maxOutputTokens'
  | 'description'
  | 'group'
  | 'input'
  | 'outputModalities'
  | 'parameters'
  | 'isHidden'
  | 'lifecycle'
  | 'endpointTypes'
  | 'isEnabled'

export interface ModelSyncConflict {
  version: string
  canResolve: boolean
  canUseRemote?: boolean
  identityConflict?: true
  savedConfiguration?: true
  changes: Array<{ field: ModelSyncConflictField; local: string | null; remote: string | null }>
}

export const ResolveModelSyncConflictSchema = z.strictObject({
  version: z.string().regex(/^[0-9a-f]{64}$/),
  choice: z.enum(['local', 'remote', 'recover'])
})
export type ResolveModelSyncConflictDto = z.infer<typeof ResolveModelSyncConflictSchema>

export type ModelSchemas = {
  /**
   * Models collection endpoint
   *
   * Design note: create is array-only on purpose. We do not support a parallel
   * single-object body because the uniform array contract keeps DataApi typing,
   * handler logic, and renderer wrappers aligned.
   *
   * @example GET /models?providerId=openai&capability=REASONING
   * @example POST /models [{ "providerId": "openai", "modelId": "gpt-5" }]
   */
  '/models': {
    /** List models with optional filters */
    GET: {
      query: ListModelsQuery
      response: Model[]
    }
    /** Create one or more models in a single request */
    POST: {
      body: CreateModelsDto
      response: Model[]
    }
    /**
     * Update one or more models in a single transaction.
     *
     * Each item carries its own `uniqueModelId` + `patch`, with the same
     * per-field semantics as `PATCH /models/:uniqueModelId*`. The whole batch
     * is atomic: a single not-found rolls everything back.
     */
    PATCH: {
      body: BulkUpdateModelsDto
      response: Model[]
    }
    /** Delete one or more models in a single transaction. */
    DELETE: {
      query: DeleteModelsQuery
      response: void
    }
  }

  /**
   * Restore a trashed model. Registered before the greedy model endpoint so
   * the trailing `/restore` is not captured as part of the model id.
   */
  '/models/:uniqueModelId*/restore': {
    POST: {
      params: { uniqueModelId: UniqueModelId }
      body: RestoreModelDto
      response: Model
    }
  }

  /**
   * Individual model endpoint (keyed by UniqueModelId "providerId::modelId").
   * Uses a greedy tail param so modelIds containing `/` are captured verbatim.
   * @example GET /models/openai::gpt-5
   * @example PATCH /models/openai::gpt-5 { "isEnabled": false }
   * @example DELETE /models/qwen::qwen/qwen3-vl
   */
  '/models/:uniqueModelId*': {
    /** Get a model by UniqueModelId */
    GET: {
      params: { uniqueModelId: UniqueModelId }
      response: Model
    }
    /** Update a model */
    PATCH: {
      params: { uniqueModelId: UniqueModelId }
      body: UpdateModelDto
      response: Model
    }
    /** Delete a model (or permanently remove a trashed model) */
    DELETE: {
      params: { uniqueModelId: UniqueModelId }
      query: DeleteModelQuery
      response: void
    }
  }

  /**
   * Apply removals, additions and optional Ollama vision discoveries in
   * one transaction, response is the resulting full model list for the
   * provider. Returns 200 OK (not 201) because the response represents the
   * resulting collection state, not a newly-created single resource.
   * @example POST /providers/openai/models:reconcile { toAdd: [...], toRemove: ["openai::gpt-3.5-turbo"] }
   */
  '/providers/:providerId/models:reconcile': {
    POST: {
      params: { providerId: string }
      body: ReconcileProviderModelsDto
      response: Model[]
    }
  }

  '/model-sync-conflicts/:uniqueModelId*': {
    GET: {
      params: { uniqueModelId: UniqueModelId }
      response: ModelSyncConflict | null
    }
    POST: {
      params: { uniqueModelId: UniqueModelId }
      body: ResolveModelSyncConflictDto
      response: void
    }
  }

  /**
   * Statelessly resolve raw SDK model IDs against registry presets.
   * @example GET /providers/openai/models:resolve?ids=gpt-4o&ids=o3
   */
  '/providers/:providerId/models:resolve': {
    /** Resolve raw model IDs against registry presets */
    GET: {
      params: { providerId: string }
      query: ResolveProviderModelsQuery
      response: Model[]
    }
  }

  /**
   * Read the painting-page metadata block (`ImageGenerationSupport`) the
   * registry exposes for a (provider, model) pair. Drives the generic
   * painting form so providers opting into `useRegistryForm` can render
   * sizes/batch/seed/etc. fields without hand-rolled per-vendor `fields.ts`.
   *
   * Returns `null` when the model is not in the registry or carries no
   * `imageGeneration` block — the renderer treats `null` as "no derived
   * fields" and falls back to the provider's own `fields.byTab`.
   *
   * Greedy `:modelId*` preserves HuggingFace-style ids that contain `/`
   * (e.g. `Kwai-Kolors/Kolors`). Trailing static anchor follows the
   * documented middle-greedy pattern from
   * docs/dev/references/data/api-design-guidelines.md.
   *
   * @example GET /providers/silicon/models/Kwai-Kolors/Kolors/image-generation-support
   */
  '/providers/:providerId/models/:modelId*/image-generation-support': {
    GET: {
      params: { providerId: string; modelId: string }
      response: ImageGenerationSupport | null
    }
  }
}
