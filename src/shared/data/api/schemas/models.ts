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
  type UniqueModelId,
  UniqueModelIdSchema
} from '../../types/model'
import type { OrderEndpoints } from './_endpointHelpers'

/** Query parameters for listing models */
export const ListModelsQuerySchema = z.object({
  /** Filter by provider ID */
  providerId: z.string().optional(),
  /** Filter by capability (ModelCapability string value) */
  capability: z.enum(objectValues(MODEL_CAPABILITY)).optional(),
  /** Filter by enabled status */
  enabled: z.boolean().optional()
})
export type ListModelsQuery = z.infer<typeof ListModelsQuerySchema>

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
  presetModelId: true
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
  ids: DeleteModelsIdsQueryValueSchema
})
export type DeleteModelsQuery = z.input<typeof DeleteModelsQuerySchema>

/**
 * `POST /providers/:providerId/models:reconcile` body.
 *
 * Pull-reconcile produces a (toAdd, toRemove) diff from the upstream provider
 * model list relative to the local snapshot; both sides must be applied as
 * one atomic step so the user never observes a half-applied diff. The cap is
 * `MODELS_RECONCILE_MAX_ITEMS` — the service
 * chunks per-INSERT inside the transaction to stay under SQLite's
 * compound-statement parameter limit.
 */
export const ReconcileProviderModelsSchema = z.strictObject({
  toAdd: z.array(CreateModelSchema).max(MODELS_RECONCILE_MAX_ITEMS),
  toRemove: z.array(UniqueModelIdSchema).max(MODELS_RECONCILE_MAX_ITEMS)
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
    /** Delete a model */
    DELETE: {
      params: { uniqueModelId: UniqueModelId }
      response: void
    }
  }

  /**
   * Apply a provider's pull-reconcile diff atomically: removals + additions in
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
  /**
   * Reorder a model inside its provider.
   *
   * `user_model.order_key` is scoped by `provider_id`, so moves never cross a
   * provider partition — a batch spanning two providers is rejected. The
   * greedy `:uniqueModelId*` token is required: a `UniqueModelId` is
   * `providerId::modelId` and `modelId` may contain `/`, which a single-segment
   * `:id` param cannot carry. The batch endpoint keeps ids in the request
   * body, so it needs no greedy token.
   *
   * Model groups are not a persisted resource: the group a row appears under
   * comes from its own `group` value. Group order is therefore derived from
   * `order_key` — reordering a group is a block move of its members through
   * the batch endpoint — rather than stored separately.
   *
   * @see docs/references/data/data-ordering-guide.md
   * @example PATCH /models:reorder/qwen::qwen/qwen3-vl { "position": "first" }
   * @example PATCH /models/order:batch { "moves": [{ "id": "openai::gpt-5", "anchor": { "after": "openai::o3" } }] }
   */
} & OrderEndpoints<'/models', 'uniqueModelId*', '/models:reorder/:uniqueModelId*'>
