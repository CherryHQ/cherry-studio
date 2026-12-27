import * as z from 'zod'

import { REASONING_EFFORT, REASONING_FORMAT_PROFILES } from '@cherrystudio/provider-registry'
import { projectRuntimeReasoning } from '@main/data/services/ProviderRegistryService'
import { MODEL_CAPABILITY, MODALITY, type Model, type ModelCapability } from '@shared/data/types/model'

// Parse each optional field independently. A new vocabulary or malformed price must not
// remove a usable model from the SDK's catalog.
const tokenLimit = z.number().int().positive().optional().catch(undefined)
const modalities = z
  .array(z.string())
  .catch([])
  .transform((items) => Object.values(MODALITY).filter((item) => items.includes(item)))
const rate = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/)
  .transform((s) => Number(`${s}e6`))
  .pipe(z.number().nonnegative())
const languageModel = z.object({
  id: z.string(),
  type: z.literal('language'),
  context_window: tokenLimit,
  max_tokens: tokenLimit,
  tags: z.array(z.string()).catch([]),
  modalities: z.object({ input: modalities, output: modalities }).optional().catch(undefined),
  reasoning_options: z.array(z.object({ type: z.string(), values: z.array(z.string()).catch([]) })).catch([]),
  pricing: z
    .object({
      // Flat price fields cannot represent tiered or provider-dependent costs.
      input_tiers: z.never().optional(),
      output_tiers: z.never().optional(),
      varies_by_provider: z.literal(false).optional(),
      input: rate,
      output: rate,
      input_cache_read: rate.optional().catch(undefined),
      input_cache_write: rate.optional().catch(undefined)
    })
    .optional()
    .catch(undefined)
})
const tags: ReadonlyMap<string, ModelCapability> = new Map([
  ['reasoning', MODEL_CAPABILITY.REASONING],
  ['vision', MODEL_CAPABILITY.IMAGE_RECOGNITION],
  ['tool-use', MODEL_CAPABILITY.FUNCTION_CALL],
  ['file-input', MODEL_CAPABILITY.FILE_INPUT],
  ['structured-output', MODEL_CAPABILITY.STRUCTURED_OUTPUT]
])

/** The public catalog includes models unavailable on the SDK protocol. Callers join by exact ID. */
export function vercelLanguageMetadata(rows: unknown[]): Map<string, Partial<Model>> {
  const result = new Map<string, Partial<Model>>()
  for (const row of rows) {
    const parsed = languageModel.safeParse(row)
    if (!parsed.success) continue
    const m = parsed.data
    const capabilities = new Set(m.tags.flatMap((tag) => tags.get(tag) ?? []))
    const declared = m.reasoning_options.find((option) => option.type === 'effort')?.values
    const values = Object.values(REASONING_EFFORT).filter((value) => declared?.includes(value))
    if (values.length) capabilities.add(MODEL_CAPABILITY.REASONING)
    const pricing = m.pricing
    result.set(m.id, {
      ...(m.context_window && { contextWindow: m.context_window }),
      ...(m.max_tokens && { maxOutputTokens: m.max_tokens }),
      ...(m.modalities?.input.length && { inputModalities: m.modalities.input }),
      ...(m.modalities?.output.length && { outputModalities: m.modalities.output }),
      ...(capabilities.size && { capabilities: [...capabilities] }),
      ...(values.length && {
        reasoning: projectRuntimeReasoning(
          { controls: [{ kind: 'effort', values }] },
          REASONING_FORMAT_PROFILES['openai-chat'].wire
        )
      }),
      ...(pricing && {
        pricing: {
          input: { perMillionTokens: pricing.input },
          output: { perMillionTokens: pricing.output },
          ...(pricing.input_cache_read !== undefined && { cacheRead: { perMillionTokens: pricing.input_cache_read } }),
          ...(pricing.input_cache_write !== undefined && {
            cacheWrite: { perMillionTokens: pricing.input_cache_write }
          })
        }
      })
    })
  }
  return result
}
