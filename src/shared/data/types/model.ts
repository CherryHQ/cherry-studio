/**
 * Model - Merged runtime model type
 *
 * Extends the canonical `@cherrystudio/model-runtime/types` contract with
 * Desktop catalog/DB/UI presentation fields.
 */

import * as z from 'zod'

import {
  CANONICAL_PARAM_KEY,
  createUniqueModelId,
  CURRENCY,
  ENDPOINT_TYPE,
  endpointImpliedCapability,
  ImageGenerationModeSchema,
  InputTokenPricingTierSchema,
  isUniqueModelId,
  MODALITY,
  MODEL_CAPABILITY,
  objectValues,
  ParameterSupportDbSchema,
  parseUniqueModelId,
  PricePerTokenSchema,
  PricingTierSchema,
  REASONING_EFFORT,
  ReasoningConfigSchema,
  ReasoningSummarySchema,
  RuntimeModelPricingSchema,
  RuntimeModelSchema,
  RuntimeParameterSupportSchema,
  RuntimeReasoningSchema,
  SERVER_TOOL,
  ServiceTierSelectionSchema,
  ThinkingTokenLimitsSchema,
  UNIQUE_MODEL_ID_SEPARATOR,
  UniqueModelIdSchema,
  type CanonicalParamKey,
  type Currency,
  type CustomParameter,
  CustomParametersSchema,
  type EndpointType,
  type ImageGenerationMode,
  type ImageGenerationSupport,
  type ImageModeDef,
  type InputTokenPricingTier,
  type Modality,
  type ModelCapability,
  type ParameterSupport,
  type PricingTier,
  type ReasoningConfig,
  type ReasoningEffort,
  type ReasoningSummary,
  type RuntimeModelPricing,
  type RuntimeParameterSupport,
  type RuntimeReasoning,
  type ServerTool,
  type ServiceTierSelection,
  type SupportSpec,
  type ThinkingTokenLimits,
  type UniqueModelId
} from '@cherrystudio/model-runtime/types'

export {
  CANONICAL_PARAM_KEY,
  createUniqueModelId,
  CURRENCY,
  CustomParametersSchema,
  ENDPOINT_TYPE,
  endpointImpliedCapability,
  ImageGenerationModeSchema,
  InputTokenPricingTierSchema,
  isUniqueModelId,
  MODALITY,
  MODEL_CAPABILITY,
  objectValues,
  ParameterSupportDbSchema,
  parseUniqueModelId,
  PricePerTokenSchema,
  PricingTierSchema,
  REASONING_EFFORT,
  ReasoningConfigSchema,
  ReasoningSummarySchema,
  RuntimeModelPricingSchema,
  RuntimeParameterSupportSchema,
  RuntimeReasoningSchema,
  SERVER_TOOL,
  ServiceTierSelectionSchema,
  ThinkingTokenLimitsSchema,
  UNIQUE_MODEL_ID_SEPARATOR,
  UniqueModelIdSchema
}

export type {
  CanonicalParamKey,
  Currency,
  CustomParameter,
  EndpointType,
  ImageGenerationMode,
  ImageGenerationSupport,
  ImageModeDef,
  InputTokenPricingTier,
  Modality,
  ModelCapability,
  ParameterSupport,
  PricingTier,
  ReasoningConfig,
  ReasoningEffort,
  ReasoningSummary,
  RuntimeModelPricing,
  RuntimeParameterSupport,
  RuntimeReasoning,
  ServerTool,
  ServiceTierSelection,
  SupportSpec,
  ThinkingTokenLimits,
  UniqueModelId
}

/** Capabilities surfaced as filter tags in the UI */
export const UI_CAPABILITY_TAGS = [
  MODEL_CAPABILITY.IMAGE_RECOGNITION,
  MODEL_CAPABILITY.IMAGE_GENERATION,
  MODEL_CAPABILITY.AUDIO_RECOGNITION,
  MODEL_CAPABILITY.AUDIO_GENERATION,
  MODEL_CAPABILITY.VIDEO_RECOGNITION,
  MODEL_CAPABILITY.VIDEO_GENERATION,
  MODEL_CAPABILITY.EMBEDDING,
  MODEL_CAPABILITY.REASONING,
  MODEL_CAPABILITY.FUNCTION_CALL,
  MODEL_CAPABILITY.RERANK
] as const

/** Provider-native tools surfaced alongside model capability tags. */
export const UI_SERVER_TOOL_TAGS = [SERVER_TOOL.WEB_SEARCH] as const

/** A capability that is shown as a UI tag */
export type ModelCapabilityTag = (typeof UI_CAPABILITY_TAGS)[number]

/** All UI-visible model tags: capability-derived + business tags */
export type ModelTag = ModelCapabilityTag | (typeof UI_SERVER_TOOL_TAGS)[number] | 'free'

/** All possible ModelTag values (for iteration) */
export const ALL_MODEL_TAGS: readonly ModelTag[] = [...UI_CAPABILITY_TAGS, ...UI_SERVER_TOOL_TAGS, 'free'] as const

export const ModelSchema = RuntimeModelSchema.extend({
  /** Display name */
  name: z.string(),
  /** Description */
  description: z.string().optional(),
  /** UI grouping */
  group: z.string().optional(),
  /** Model family */
  family: z.string().optional(),
  /** Organization that owns the model */
  ownedBy: z.string().optional(),

  /** Endpoint-projected request controls safe to expose to the renderer. */
  requestControls: z
    .object({
      serviceTier: z
        .object({
          default: ServiceTierSelectionSchema,
          options: z.array(ServiceTierSelectionSchema).min(1),
          /** Registry provider term per tier, for the UI's secondary detail line only — never a wire value. */
          values: z.partialRecord(ServiceTierSelectionSchema, z.string().min(1)).optional()
        })
        .refine((control) => control.options.includes(control.default), {
          message: 'service tier default must be one of its options',
          path: ['default']
        })
        .optional()
    })
    .optional(),

  /** Runtime provenance; never inferred by comparing prices with the catalog. */
  hasCustomPricing: z.boolean().optional(),

  // Status
  /** Whether this model is available for use */
  isEnabled: z.boolean(),
  /** Whether this model is hidden from lists */
  isHidden: z.boolean(),
  /** Whether this model has been deprecated by provider sync */
  isDeprecated: z.boolean().optional(),
  /** Replacement model if this one is deprecated */
  replaceWith: UniqueModelIdSchema.optional(),

  // UI metadata
  /** User notes about this model */
  notes: z.string().optional()
})

export type Model = z.infer<typeof ModelSchema>

export interface ListedModels<M = Partial<Model>> {
  models: M[]
  /** Names the provider lists but that are dropped from the model list. */
  skippedModels?: string[]
}
