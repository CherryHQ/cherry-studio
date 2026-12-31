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

export {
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
  SERVER_TOOL
}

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
export const ReasoningEffortSchema = z.enum(objectValues(REASONING_EFFORT))

/** Verbosity of the reasoning summary an endpoint returns (OpenAI `reasoning.summary`). */
export const ReasoningSummarySchema = z.enum(['auto', 'concise', 'detailed'])
export type ReasoningSummary = z.infer<typeof ReasoningSummarySchema>

export const ServiceTierSelectionSchema = z.enum(['standard', 'auto', 'fast', 'flex'])
export type ServiceTierSelection = z.infer<typeof ServiceTierSelectionSchema>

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

function hasReservedRouteChar(value: string): boolean {
  return RESERVED_UNIQUE_MODEL_ID_ROUTE_CHARS.some((char) => value.includes(char))
}

/** Syntactic check for "looks like an encoded UniqueModelId". */
export function isUniqueModelId(value: unknown): value is UniqueModelId {
  return typeof value === 'string' && value.includes(UNIQUE_MODEL_ID_SEPARATOR)
}

/** Strict Zod schema matching `createUniqueModelId`'s round-trip contract. */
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

/** Create a UniqueModelId from provider and model IDs. */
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

/** Parse a UniqueModelId into its components — splits on the FIRST separator. */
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

/** Canonical runtime model domain schema shared across Desktop and Mobile. */
export const RuntimeModelSchema = z.object({
  id: UniqueModelIdSchema,
  providerId: z.string(),
  apiModelId: z.string().optional(),
  presetModelId: z.string().nullable().optional(),
  name: z.string().optional(),
  capabilities: z.array(z.enum(objectValues(MODEL_CAPABILITY))),
  inputModalities: z.array(z.enum(objectValues(MODALITY))).optional(),
  outputModalities: z.array(z.enum(objectValues(MODALITY))).optional(),
  contextWindow: z.number().optional(),
  maxOutputTokens: z.number().optional(),
  maxInputTokens: z.number().optional(),
  endpointTypes: z.array(z.enum(objectValues(ENDPOINT_TYPE))).optional(),
  supportsStreaming: z.boolean(),
  supportsChat: z.boolean().optional(),
  reasoning: RuntimeReasoningSchema.optional(),
  userDefaultReasoningEffort: ReasoningEffortSchema.optional(),
  supportsFastMode: z.boolean().optional(),
  parameterSupport: RuntimeParameterSupportSchema.optional(),
  customParameters: CustomParametersSchema.optional(),
  pricing: RuntimeModelPricingSchema.optional(),
  imageGeneration: ImageGenerationSupportSchema.optional()
})

export type RuntimeModel = z.infer<typeof RuntimeModelSchema>
