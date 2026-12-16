import { isDeepStrictEqual } from 'node:util'

import { REASONING_WIRE_TARGETS } from '@cherrystudio/provider-registry'

import type { ResolvedReasoningInvocation } from './reasoningSerializers'
import { encodeReasoningInvocation } from './reasoningSerializers'

const ROOTS = new Set([
  'reasoningEffort',
  'reasoning_effort',
  'reasoning',
  'thinking',
  'thinkingConfig',
  'reasoningConfig',
  'think',
  'effort',
  'sendReasoning',
  'enable_thinking',
  'thinking_budget',
  'disable_reasoning',
  'reasoning_budget',
  'chat_template_kwargs',
  'extra_body',
  'generationConfig',
  'output_config'
])
const ALIASES: Record<string, string> = {
  reasoning_effort: 'effort',
  reasoningEffort: 'effort',
  'reasoning.effort': 'effort',
  'output_config.effort': 'effort',
  'thinking.budget_tokens': 'budget',
  'thinking.budgetTokens': 'budget',
  'thinkingConfig.thinkingBudget': 'budget',
  'reasoning.max_tokens': 'budget',
  'reasoningConfig.budgetTokens': 'budget',
  thinking_budget: 'budget',
  reasoning_budget: 'budget'
}
function leaves(value: unknown, namespaces: readonly string[] = []): [string, unknown][] {
  const found: [string, unknown][] = []
  const walk = (input: unknown, path: string) => {
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      for (const [key, child] of Object.entries(input)) {
        if (!path && !ROOTS.has(key) && !namespaces.includes(key)) continue
        const next = !path && namespaces.includes(key) ? '' : path ? `${path}.${key}` : key
        walk(child, next)
      }
    } else {
      const normalized = path.replace(/^extra_body\./, '').replace(/^generationConfig\./, '')
      if (normalized === 'reasoning.summary' || normalized === 'reasoningSummary') return
      if (
        !ROOTS.has(normalized) &&
        !Object.hasOwn(ALIASES, normalized) &&
        !REASONING_WIRE_TARGETS.some((target) => target === normalized)
      )
        return
      found.push([ALIASES[normalized] ?? normalized, input])
    }
  }
  walk(value, '')
  return found
}

/** A configured invocation owns reasoning fields even when it deliberately emits nothing. */
export function assertReasoningParameters(
  parameters: unknown,
  invocation: ResolvedReasoningInvocation,
  source: string,
  namespaces: readonly string[] = []
): void {
  const expected = new Map(leaves(encodeReasoningInvocation(invocation)))
  for (const [field, value] of leaves(parameters, namespaces)) {
    if (!expected.has(field) || !isDeepStrictEqual(expected.get(field), value)) {
      throw new Error(`Reasoning configuration conflicts with ${source}: ${field}`)
    }
  }
}

/** Remove validated duplicate aliases so only the resolved format supplies reasoning. */
export function removeReasoningParameters(
  parameters: Record<string, unknown>,
  namespaces: readonly string[] = []
): Record<string, unknown> {
  const remove = (input: Record<string, unknown>, path: string): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(input).flatMap(([key, value]) => {
        if (!path && !ROOTS.has(key) && !namespaces.includes(key)) return [[key, value]]
        const next = !path && namespaces.includes(key) ? '' : path ? `${path}.${key}` : key
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          const cleaned = remove(Object.fromEntries(Object.entries(value)), next)
          return Object.keys(cleaned).length ? [[key, cleaned]] : []
        }
        const normalized = next.replace(/^extra_body\./, '').replace(/^generationConfig\./, '')
        const owned =
          normalized !== 'reasoning.summary' &&
          normalized !== 'reasoningSummary' &&
          (ROOTS.has(normalized) ||
            Object.hasOwn(ALIASES, normalized) ||
            REASONING_WIRE_TARGETS.some((target) => target === normalized))
        return owned ? [] : [[key, value]]
      })
    )
  return remove(parameters, '')
}
