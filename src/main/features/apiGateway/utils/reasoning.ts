import * as z from 'zod'

import type { CallOverrides } from '@main/ai/types'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'

import type { InputFormat } from '../adapters'

const input = z.object({
  reasoning_effort: ReasoningEffortOptionSchema.nullable().optional(),
  reasoning: z.object({ effort: ReasoningEffortOptionSchema.nullable().optional() }).optional(),
  output_config: z.object({ effort: ReasoningEffortOptionSchema.nullable().optional() }).optional(),
  thinking: z
    .object({
      type: z.enum(['disabled', 'enabled', 'adaptive', 'between_tools']),
      budget_tokens: z.number().int().nonnegative().optional()
    })
    .optional(),
  generationConfig: z
    .object({
      thinkingConfig: z
        .object({
          thinkingLevel: ReasoningEffortOptionSchema.optional(),
          thinkingBudget: z.number().int().min(-1).optional(),
          includeThoughts: z.boolean().optional()
        })
        .optional()
    })
    .optional()
})

/** Preserve numeric budgets until the destination's final token limit is known. */
export function normalizeGatewayReasoning(format: InputFormat, params: unknown): CallOverrides['reasoning'] {
  const value = input.parse(params)
  const selection = (effort: z.infer<typeof ReasoningEffortOptionSchema>): CallOverrides['reasoning'] => ({
    kind: 'selection',
    value: effort
  })
  if (format === 'anthropic') {
    if (value.thinking?.type === 'disabled') return selection('none')
    if (value.thinking?.type === 'enabled' && value.thinking.budget_tokens !== undefined) {
      return { kind: 'budget', tokens: value.thinking.budget_tokens }
    }
    if (value.output_config?.effort) return selection(value.output_config.effort)
    return value.thinking ? selection('auto') : undefined
  }
  if (format === 'gemini') {
    const thinking = value.generationConfig?.thinkingConfig
    if (thinking?.thinkingLevel) return selection(thinking.thinkingLevel)
    const budget = thinking?.thinkingBudget
    if (budget !== undefined)
      return budget === -1 ? selection('auto') : budget === 0 ? selection('none') : { kind: 'budget', tokens: budget }
    return thinking?.includeThoughts === undefined ? undefined : selection(thinking.includeThoughts ? 'auto' : 'none')
  }
  const effort = value.reasoning_effort ?? value.reasoning?.effort
  return effort == null ? undefined : selection(effort)
}
