import * as z from 'zod'

import { ENDPOINT_TYPE, objectValues, REASONING_EFFORT } from '@cherrystudio/provider-registry'

export const ConcreteReasoningEffortSchema = z.enum(objectValues(REASONING_EFFORT)).exclude(['none', 'auto'])
export type ConcreteReasoningEffort = z.infer<typeof ConcreteReasoningEffortSchema>
const profileAuto = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('disabled'), effort: z.never().optional() }),
  z.strictObject({ mode: z.literal('profile'), effort: z.never().optional() })
])
export const ReasoningAutoOverrideSchema = z.discriminatedUnion('mode', [
  ...profileAuto.options,
  z.strictObject({ mode: z.literal('effort'), effort: ConcreteReasoningEffortSchema })
])
const tokens = z.number().int().nonnegative()
export const ReasoningBudgetOverrideSchema = z
  .strictObject({
    min: tokens,
    max: tokens,
    default: tokens.optional(),
    byLevel: z.partialRecord(ConcreteReasoningEffortSchema, tokens).optional()
  })
  .superRefine((value, ctx) => {
    if (value.min > value.max)
      ctx.addIssue({ code: 'custom', message: 'Budget minimum exceeds maximum', path: ['min'] })
    if (value.default !== undefined && (value.default < value.min || value.default > value.max)) {
      ctx.addIssue({ code: 'custom', message: 'Default budget is outside limits', path: ['default'] })
    }
    for (const [level, count] of Object.entries(value.byLevel ?? {})) {
      if (count < value.min || count > value.max) {
        ctx.addIssue({ code: 'custom', message: 'Tier budget is outside limits', path: ['byLevel', level] })
      }
    }
  })
const effortMap = z
  .partialRecord(ConcreteReasoningEffortSchema, ConcreteReasoningEffortSchema)
  .superRefine((value, ctx) => {
    for (const [source, target] of Object.entries(value)) {
      if (value[target] !== undefined)
        ctx.addIssue({ code: 'custom', message: 'Tier mappings must be one step', path: [source] })
    }
  })
export const ReasoningParameterOverridesSchema = z.strictObject({
  sendParameters: z.boolean().optional(),
  levels: z
    .array(ConcreteReasoningEffortSchema)
    .refine((values) => new Set(values).size === values.length, 'Duplicate tiers')
    .optional(),
  effortMap: effortMap.optional(),
  offEnabled: z.boolean().optional(),
  auto: ReasoningAutoOverrideSchema.optional(),
  budget: ReasoningBudgetOverrideSchema.optional()
})
export type ReasoningParameterOverrides = z.infer<typeof ReasoningParameterOverridesSchema>
const parameters = ReasoningParameterOverridesSchema.shape
const inherited = z.strictObject({ ...parameters, shape: z.never().optional() })
const effortShape = z.strictObject({ type: z.enum(['flat-effort', 'nested-effort']), flag: z.never().optional() })
const toggleShape = z.strictObject({ type: z.literal('chat-template'), flag: z.enum(['enable_thinking', 'thinking']) })
const budgetShape = z.strictObject({ type: z.literal('budget'), flag: z.never().optional() })
const adaptiveShape = z.strictObject({ type: z.literal('adaptive'), flag: z.never().optional() })
const levelShape = z.strictObject({ type: z.literal('level'), flag: z.never().optional() })
const chat = z.union([
  inherited,
  z.strictObject({ ...parameters, shape: effortShape, budget: z.never().optional() }),
  z.strictObject({
    sendParameters: parameters.sendParameters,
    offEnabled: parameters.offEnabled,
    shape: toggleShape,
    auto: profileAuto.optional(),
    levels: z.tuple([]).optional(),
    effortMap: z.partialRecord(ConcreteReasoningEffortSchema, z.never()).optional(),
    budget: z.never().optional()
  })
])
const nativeParameters = { ...parameters, auto: profileAuto.optional() }
const nativeBudget = z.strictObject({ ...nativeParameters, shape: budgetShape })
const anthropic = z.union([
  inherited,
  nativeBudget,
  z.strictObject({ ...nativeParameters, shape: adaptiveShape, budget: z.never().optional() })
])
const gemini = z.union([
  inherited,
  nativeBudget,
  z.strictObject({ ...nativeParameters, shape: levelShape, budget: z.never().optional() })
])
export const ReasoningEndpointOverridesSchema = z.strictObject({
  [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: chat.optional(),
  [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: anthropic.optional(),
  [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: gemini.optional(),
  [ENDPOINT_TYPE.OPENAI_RESPONSES]: inherited.optional(),
  [ENDPOINT_TYPE.OLLAMA_CHAT]: inherited.optional()
})
export const ReasoningOverridesSchema = z.strictObject({
  model: inherited.optional(),
  endpoints: ReasoningEndpointOverridesSchema.optional()
})
export type ReasoningOverrides = z.infer<typeof ReasoningOverridesSchema>
export type ReasoningEndpoint = keyof NonNullable<ReasoningOverrides['endpoints']>
export type ReasoningEndpointOverride = NonNullable<NonNullable<ReasoningOverrides['endpoints']>[ReasoningEndpoint]>
export type ReasoningShape = NonNullable<ReasoningEndpointOverride['shape']>
export const REASONING_ENDPOINTS = ReasoningEndpointOverridesSchema.keyof().options

const patchFields = {
  sendParameters: z.boolean().nullable().optional(),
  levels: parameters.levels.unwrap().nullable().optional(),
  effortMap: effortMap.nullable().optional(),
  offEnabled: z.boolean().nullable().optional(),
  auto: ReasoningAutoOverrideSchema.nullable().optional(),
  budget: ReasoningBudgetOverrideSchema.nullable().optional()
}
const inheritedPatch = z.strictObject({ ...patchFields, shape: z.never().optional() })
const resetShapePatch = z.strictObject({ ...patchFields, shape: z.null().optional() })
const budgetPatch = z.strictObject({ ...patchFields, shape: budgetShape, auto: profileAuto.nullable().optional() })
const chatPatch = z.union([
  resetShapePatch,
  z.strictObject({ ...patchFields, shape: effortShape, budget: z.null().optional() }),
  z.strictObject({
    ...patchFields,
    shape: toggleShape,
    auto: profileAuto.nullable().optional(),
    levels: z.tuple([]).nullable().optional(),
    effortMap: z.partialRecord(ConcreteReasoningEffortSchema, z.never()).nullable().optional(),
    budget: z.null().optional()
  })
])
const anthropicPatch = z.union([
  resetShapePatch,
  budgetPatch,
  z.strictObject({
    ...patchFields,
    shape: adaptiveShape,
    auto: profileAuto.nullable().optional(),
    budget: z.null().optional()
  })
])
const geminiPatch = z.union([
  resetShapePatch,
  budgetPatch,
  z.strictObject({
    ...patchFields,
    shape: levelShape,
    auto: profileAuto.nullable().optional(),
    budget: z.null().optional()
  })
])
export const ReasoningOverridesPatchSchema = z.strictObject({
  model: inheritedPatch.nullable().optional(),
  endpoints: z
    .strictObject({
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: chatPatch.nullable().optional(),
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: anthropicPatch.nullable().optional(),
      [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: geminiPatch.nullable().optional(),
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: inheritedPatch.nullable().optional(),
      [ENDPOINT_TYPE.OLLAMA_CHAT]: inheritedPatch.nullable().optional()
    })
    .nullable()
    .optional()
})
export type ReasoningOverridesPatch = z.infer<typeof ReasoningOverridesPatchSchema>

/** Apply only explicit edits; atomic field values never merge with stale nested values. */
export function patchReasoningOverrides(
  current: ReasoningOverrides | null | undefined,
  patch: ReasoningOverridesPatch | null
): ReasoningOverrides | null {
  if (patch === null) return null
  const result: Record<string, unknown> = { ...current }
  const patchScope = (before: object | undefined, changes: object) => {
    const scope: Record<string, unknown> = { ...before }
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete scope[key]
      else if (value !== undefined) scope[key] = value
    }
    return scope
  }
  if (patch.model === null) delete result.model
  else if (patch.model !== undefined) result.model = patchScope(current?.model, patch.model)
  if (patch.endpoints === null) delete result.endpoints
  else if (patch.endpoints !== undefined) {
    const endpoints: Record<string, unknown> = { ...current?.endpoints }
    for (const endpoint of REASONING_ENDPOINTS) {
      const changes = patch.endpoints[endpoint]
      if (changes === null) delete endpoints[endpoint]
      else if (changes !== undefined) endpoints[endpoint] = patchScope(current?.endpoints?.[endpoint], changes)
    }
    result.endpoints = endpoints
  }
  return ReasoningOverridesSchema.parse(result)
}
