/**
 * Model - Merged runtime model type
 *
 * This is the "final state" after merging from all data sources.
 * Consumers don't need to know the source - they just use the merged config.
 *
 * Data source priority:
 * 1. user_model (user customization)
 * 2. provider-models.json (catalog provider-level override)
 * 3. models.json (catalog base definition)
 */

import * as z from 'zod'

import type {
  CanonicalParamKey,
  Currency,
  EndpointType,
  ImageGenerationMode,
  ImageGenerationSupport,
  ImageModeDef,
  Modality,
  ModelCapability,
  ReasoningEffort,
  ServerTool,
  SupportSpec
} from '@cherrystudio/provider-registry'
import {
  CANONICAL_PARAM_KEY,
  CURRENCY,
  ENDPOINT_TYPE,
  endpointImpliedCapability,
  ImageGenerationModeSchema,
  ImageGenerationSupportSchema,
  MODALITY,
  MODEL_CAPABILITY,
  objectValues,
  REASONING_EFFORT,
  ReasoningControlSchema,
  SERVER_TOOL
} from '@cherrystudio/provider-registry'

// Re-export const objects for consumers
export {
  CANONICAL_PARAM_KEY,
  CURRENCY,
  ENDPOINT_TYPE,
  endpointImpliedCapability,
  ImageGenerationModeSchema,
  MODALITY,
  MODEL_CAPABILITY,
  objectValues,
  REASONING_EFFORT,
  SERVER_TOOL
}

// Re-export types for consumers
export type {
  CanonicalParamKey,
  Currency,
  EndpointType,
  ImageGenerationMode,
  ImageGenerationSupport,
  ImageModeDef,
  Modality,
  ModelCapability,
  ReasoningEffort,
  ServerTool,
  SupportSpec
}

/** Price per token schema */
export const PricePerTokenSchema = z.object({
  perMillionTokens: z.number().nonnegative().nullable(),
  currency: z.enum(objectValues(CURRENCY)).default(CURRENCY.USD).optional()
})

/** Thinking token limits */
export const ThinkingTokenLimitsSchema = z
  .object({
    min: z.number().nonnegative().optional(),
    max: z.number().positive().optional(),
    default: z.number().nonnegative().optional()
  })
  .refine((limits) => limits.min === undefined || limits.max === undefined || limits.min <= limits.max, {
    message: 'min must be less than or equal to max',
    path: ['min']
  })

/** Reasoning effort levels */
const ReasoningEffortSchema = z.enum(objectValues(REASONING_EFFORT))

/** Verbosity of the reasoning summary an endpoint returns (OpenAI `reasoning.summary`). */
export const ReasoningSummarySchema = z.enum(['auto', 'concise', 'detailed'])
export type ReasoningSummary = z.infer<typeof ReasoningSummarySchema>

export const ServiceTierSelectionSchema = z.enum(['standard', 'auto', 'fast', 'flex'])
export type ServiceTierSelection = z.infer<typeof ServiceTierSelectionSchema>

/** Common reasoning fields shared across all reasoning type variants */
const CommonReasoningFieldsSchema = {
  /** Source declaration of the model's reasoning knobs (effort/budget/toggle). */
  controls: z.array(ReasoningControlSchema).optional(),
  thinkingTokenLimits: ThinkingTokenLimitsSchema.optional(),
  /** Endpoint-projected choices exposed to the renderer. */
  selectableEfforts: z.array(ReasoningEffortSchema).optional(),
  /** Endpoint-projected: present only where the wire carries a summary verbosity knob. */
  summaryOptions: z.array(ReasoningSummarySchema).optional(),
  /** What the API does when no reasoning param is sent. */
  defaultEffort: ReasoningEffortSchema.optional(),
  interleaved: z.boolean().optional()
}

/** Parameter support (DB form) */
const NumericRangeSchema = z.object({
  min: z.number(),
  max: z.number()
})

export const ParameterSupportDbSchema = z.object({
  temperature: z.object({ supported: z.boolean(), range: NumericRangeSchema.optional() }).optional(),
  topP: z.object({ supported: z.boolean(), range: NumericRangeSchema.optional() }).optional(),
  topK: z.object({ supported: z.boolean(), range: NumericRangeSchema.optional() }).optional(),
  frequencyPenalty: z.boolean().optional(),
  presencePenalty: z.boolean().optional(),
  maxTokens: z.boolean().optional(),
  stopSequences: z.boolean().optional(),
  systemMessage: z.boolean().optional()
})

/** Separator used in UniqueModelId */
export const UNIQUE_MODEL_ID_SEPARATOR = '::'
const RESERVED_UNIQUE_MODEL_ID_ROUTE_CHARS = ['?', '#'] as const

/** UniqueModelId type: "providerId::modelId" */
export type UniqueModelId = `${string}${typeof UNIQUE_MODEL_ID_SEPARATOR}${string}`

/**
 * The reserved route characters of a modelId (`#`, `?`) — a value carrying one
 * cannot be part of an id that round-trips through a URL. Callers ask this
 * question by going through `UniqueModelIdSchema` or `createUniqueModelId`.
 */
function hasReservedRouteChar(value: string): boolean {
  return RESERVED_UNIQUE_MODEL_ID_ROUTE_CHARS.some((char) => value.includes(char))
}

/**
 * Syntactic check for "looks like an encoded UniqueModelId" — value is a
 * string and contains the separator. Permissive on purpose: empty providerId
 * or modelId parts are accepted here so handler boundaries that legitimately
 * forward partial ids (e.g. delete-by-prefix probes) can use this as a cheap
 * upfront guard. For round-trip-strict validation (matches the contract of
 * `createUniqueModelId`), use `UniqueModelIdSchema`.
 */
export function isUniqueModelId(value: unknown): value is UniqueModelId {
  return typeof value === 'string' && value.includes(UNIQUE_MODEL_ID_SEPARATOR)
}

/**
 * Zod schema for UniqueModelId — the strict form that mirrors
 * `createUniqueModelId`'s contract: separator at a real position, both parts
 * non-empty, and no reserved route characters in the modelId. Used at API
 * boundaries that accept fully-formed ids in DTO bodies.
 */
export const UniqueModelIdSchema = z.custom<UniqueModelId>(
  (value) => {
    if (typeof value !== 'string') return false
    const idx = value.indexOf(UNIQUE_MODEL_ID_SEPARATOR)
    if (idx <= 0) return false
    const modelId = value.slice(idx + UNIQUE_MODEL_ID_SEPARATOR.length)
    if (modelId.length === 0) return false
    return !hasReservedRouteChar(modelId)
  },
  { message: `Must be a valid UniqueModelId (providerId${UNIQUE_MODEL_ID_SEPARATOR}modelId)` }
)

/**
 * Create a UniqueModelId from provider and model IDs.
 * @throws Error with a per-field reason when either id is empty, providerId
 * contains the separator, or modelId contains a reserved route character.
 */
export function createUniqueModelId(providerId: string, modelId: string): UniqueModelId {
  if (providerId.length === 0) {
    throw new Error('providerId cannot be empty')
  }
  if (providerId.includes(UNIQUE_MODEL_ID_SEPARATOR)) {
    throw new Error(`providerId cannot contain "${UNIQUE_MODEL_ID_SEPARATOR}": ${providerId}`)
  }
  if (modelId.length === 0) {
    throw new Error('modelId cannot be empty')
  }
  const reservedChar = RESERVED_UNIQUE_MODEL_ID_ROUTE_CHARS.find((char) => modelId.includes(char))
  if (reservedChar) {
    throw new Error(`modelId cannot contain reserved route character "${reservedChar}": ${modelId}`)
  }
  return `${providerId}${UNIQUE_MODEL_ID_SEPARATOR}${modelId}`
}

/**
 * Parse a UniqueModelId into its components — splits on the FIRST separator.
 * Same permissive semantics as `isUniqueModelId`: empty `providerId` or
 * `modelId` parts pass through, callers decide whether to reject them. For
 * strict, fully-formed validation use `UniqueModelIdSchema`.
 *
 * @throws Error if the value does not contain `${UNIQUE_MODEL_ID_SEPARATOR}`.
 */
export function parseUniqueModelId(uniqueId: UniqueModelId): {
  providerId: string
  modelId: string
} {
  const idx = uniqueId.indexOf(UNIQUE_MODEL_ID_SEPARATOR)
  if (idx === -1) {
    throw new Error(`Invalid UniqueModelId format: ${uniqueId}`)
  }
  return {
    providerId: uniqueId.slice(0, idx),
    modelId: uniqueId.slice(idx + UNIQUE_MODEL_ID_SEPARATOR.length)
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// UI Tag Constants
// ═══════════════════════════════════════════════════════════════════════════════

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

export type ThinkingTokenLimits = z.infer<typeof ThinkingTokenLimitsSchema>

/** Persistable intrinsic reasoning metadata. Provider wire details are excluded. */
export const ReasoningConfigSchema = z.object({
  ...CommonReasoningFieldsSchema
})
export type ReasoningConfig = z.infer<typeof ReasoningConfigSchema>

/** Runtime form: renderer choices are always materialized, even when empty. */
export const RuntimeReasoningSchema = ReasoningConfigSchema.required({ selectableEfforts: true })

export type RuntimeReasoning = z.infer<typeof RuntimeReasoningSchema>

export type ParameterSupport = z.infer<typeof ParameterSupportDbSchema>

/** Runtime support retains catalog ranges and accepts legacy flat bounds. */
export const RuntimeParameterSupportSchema = z.object({
  temperature: z
    .object({
      supported: z.boolean(),
      range: NumericRangeSchema.optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      default: z.number().optional()
    })
    .optional(),
  topP: z
    .object({
      supported: z.boolean(),
      range: NumericRangeSchema.optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      default: z.number().optional()
    })
    .optional(),
  topK: z
    .object({
      supported: z.boolean(),
      range: NumericRangeSchema.optional(),
      min: z.number().optional(),
      max: z.number().optional()
    })
    .optional(),
  frequencyPenalty: z.boolean().optional(),
  presencePenalty: z.boolean().optional(),
  maxTokens: z.boolean(),
  stopSequences: z.boolean(),
  systemMessage: z.boolean()
})
export type RuntimeParameterSupport = z.infer<typeof RuntimeParameterSupportSchema>

/** Pricing tier imported from catalog (source of truth) */
export const PricingTierSchema = PricePerTokenSchema
export type PricingTier = z.infer<typeof PricingTierSchema>

export const InputTokenPricingTierSchema = z.object({
  minInputTokens: z.number().int().positive().refine(Number.isSafeInteger),
  input: PricePerTokenSchema,
  output: PricePerTokenSchema,
  cacheRead: PricePerTokenSchema.optional(),
  cacheWrite: PricePerTokenSchema.optional()
})
export type InputTokenPricingTier = z.infer<typeof InputTokenPricingTierSchema>

export const RuntimeModelPricingSchema = z
  .object({
    input: PricePerTokenSchema,
    output: PricePerTokenSchema,
    cacheRead: PricePerTokenSchema.optional(),
    cacheWrite: PricePerTokenSchema.optional(),
    inputTokenTiers: z.array(InputTokenPricingTierSchema).optional(),
    perImage: z
      .object({
        price: z.number(),
        unit: z.enum(['image', 'pixel']).optional()
      })
      .optional(),
    perMinute: z
      .object({
        price: z.number()
      })
      .optional()
  })
  .superRefine((pricing, ctx) => {
    for (let index = 1; index < (pricing.inputTokenTiers?.length ?? 0); index++) {
      const previous = pricing.inputTokenTiers![index - 1]
      const current = pricing.inputTokenTiers![index]
      if (current.minInputTokens <= previous.minInputTokens) {
        ctx.addIssue({
          code: 'custom',
          path: ['inputTokenTiers', index, 'minInputTokens'],
          message: 'minInputTokens must be strictly increasing'
        })
      }
    }

    if (!pricing.inputTokenTiers?.length) return

    const rates = [
      { rate: pricing.input, path: ['input'] },
      { rate: pricing.output, path: ['output'] },
      ...(pricing.cacheRead ? [{ rate: pricing.cacheRead, path: ['cacheRead'] }] : []),
      ...(pricing.cacheWrite ? [{ rate: pricing.cacheWrite, path: ['cacheWrite'] }] : []),
      ...(pricing.inputTokenTiers ?? []).flatMap((tier, index) => [
        { rate: tier.input, path: ['inputTokenTiers', index, 'input'] },
        { rate: tier.output, path: ['inputTokenTiers', index, 'output'] },
        ...(tier.cacheRead ? [{ rate: tier.cacheRead, path: ['inputTokenTiers', index, 'cacheRead'] }] : []),
        ...(tier.cacheWrite ? [{ rate: tier.cacheWrite, path: ['inputTokenTiers', index, 'cacheWrite'] }] : [])
      ])
    ]
    const currency = pricing.input.currency ?? CURRENCY.USD
    for (const { rate, path } of rates) {
      if ((rate.currency ?? CURRENCY.USD) !== currency) {
        ctx.addIssue({ code: 'custom', path: [...path, 'currency'], message: 'pricing currencies must match' })
      }
    }
  })
export type RuntimeModelPricing = z.infer<typeof RuntimeModelPricingSchema>

export const CustomParametersSchema = z.array(
  z.discriminatedUnion('type', [
    z.object({ name: z.string(), type: z.literal('string'), value: z.string() }),
    z.object({ name: z.string(), type: z.literal('number'), value: z.number() }),
    z.object({ name: z.string(), type: z.literal('boolean'), value: z.boolean() }),
    z.object({ name: z.string(), type: z.literal('json'), value: z.unknown() })
  ])
)
export type CustomParameter = z.infer<typeof CustomParametersSchema>[number]

export const ModelSchema = z.object({
  /** Unique identifier: "providerId::modelId" */
  id: UniqueModelIdSchema,
  /** Provider ID */
  providerId: z.string(),
  /** API Model ID - The actual ID used when calling the provider's API */
  apiModelId: z.string().optional(),
  /** Preset catalog model ID this row was created from, if any */
  presetModelId: z.string().nullable().optional(),

  // Display Information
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

  // Capabilities
  /** Final capability list after all merges */
  capabilities: z.array(z.enum(objectValues(MODEL_CAPABILITY))),
  /** Supported input modalities */
  inputModalities: z.array(z.enum(objectValues(MODALITY))).optional(),
  /** Supported output modalities */
  outputModalities: z.array(z.enum(objectValues(MODALITY))).optional(),

  // Configuration
  /** Context window size */
  contextWindow: z.number().optional(),
  /** Maximum output tokens */
  maxOutputTokens: z.number().optional(),
  /** Maximum input tokens */
  maxInputTokens: z.number().optional(),
  /** Supported endpoint types */
  endpointTypes: z.array(z.enum(objectValues(ENDPOINT_TYPE))).optional(),
  /** Whether streaming is supported */
  supportsStreaming: z.boolean(),
  /** Runtime chat eligibility for this provider and model. */
  supportsChat: z.boolean().optional(),
  /** Reasoning configuration */
  reasoning: RuntimeReasoningSchema.optional(),
  /** User-row provenance for request defaults; never persisted as model metadata. */
  userDefaultReasoningEffort: ReasoningEffortSchema.optional(),
  /** Whether this exact provider-model pair supports the provider's Fast transport. */
  supportsFastMode: z.boolean().optional(),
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
  /** Parameter support */
  parameterSupport: RuntimeParameterSupportSchema.optional(),
  customParameters: CustomParametersSchema.optional(),

  pricing: RuntimeModelPricingSchema.optional(),
  /** Runtime provenance; never inferred by comparing prices with the catalog. */
  hasCustomPricing: z.boolean().optional(),

  /**
   * Painting-page metadata (per-mode `supports.*` widget specs).
   * Sourced from the registry preset at read time — not persisted in
   * user_model. Lets the painting page render the model's form
   * (per-vendor sizes, custom-size range) without a side-channel
   * catalog fetch.
   */
  imageGeneration: ImageGenerationSupportSchema.optional(),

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

export const ModelListingSourceSchema = z.object({
  providerId: z.string(),
  endpoint: z.enum(objectValues(ENDPOINT_TYPE)),
  baseUrl: z.string()
})
export type ModelListingSource = z.infer<typeof ModelListingSourceSchema>

/**
 * The result of listing a provider's models. A provider may list entries that
 * cannot be offered as models — it drops them, and a caller that only received
 * the models would not know they were held back, so the listing carries their
 * names too and the fetcher that dropped them says why.
 *
 * A provider with nothing to hold back returns the same envelope with `models`
 * alone, so every fetcher and `ai.provider.model.list` share one shape.
 */
export interface ListedModels<M = Partial<Model>> {
  models: M[]
  /** Names the provider lists but that are dropped from the model list. */
  skippedModels?: string[]
  /** Raw ids whose declared endpoints cannot be used, for explicit stale-model cleanup. */
  unsupportedModelIds?: string[]
  /** Actual catalog base URL after any provider-specific fallback. */
  unsupportedModelSource?: ModelListingSource
}
