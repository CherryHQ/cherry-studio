import { applyReasoningModelMaxTokensConversion } from '@cherrystudio/ai-sdk-provider'
import { t } from '@main/i18n'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'

import { isCustomProviderNamespace } from '../../../utils/options'
import { applyChatBodyRetry } from '../retry/chatBodyRetry'

const CUSTOM_PARAMS_FETCH_CACHE_SIZE = 10
const customParamsFetchCache = new WeakMap<typeof globalThis.fetch, Map<string, typeof globalThis.fetch>>()

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Recursively merge two plain objects without mutating either input.
 * Override leaf keys take precedence; non-plain values replace wholesale.
 */
function mergePlainObjects(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, baseValue] of Object.entries(base)) {
    if (FORBIDDEN_MERGE_KEYS.has(key)) continue
    result[key] = isPlainObject(baseValue) ? mergePlainObjects(baseValue, {}) : baseValue
  }
  for (const [key, overrideValue] of Object.entries(override)) {
    if (FORBIDDEN_MERGE_KEYS.has(key)) continue
    const existing = result[key]
    if (isPlainObject(existing) && isPlainObject(overrideValue)) {
      result[key] = mergePlainObjects(existing, overrideValue)
    } else if (isPlainObject(overrideValue)) {
      result[key] = mergePlainObjects({}, overrideValue)
    } else {
      result[key] = overrideValue
    }
  }
  return result
}

function hasRequestTools(body: Record<string, unknown>): boolean {
  return (
    (Array.isArray(body.tools) && body.tools.length > 0) || (Array.isArray(body.functions) && body.functions.length > 0)
  )
}

/**
 * Keep flat custom parameters for HTTP-body passthrough while excluding
 * provider-scoped option bags that only belong inside `providerOptions`.
 */
export function selectCustomBodyParameters(
  providerParams: Record<string, unknown>,
  providerOptions: Record<string, Record<string, unknown>>,
  rawProviderId: string
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(providerParams).filter(([key]) => !isCustomProviderNamespace(key, providerOptions, rawProviderId))
  )
}

/**
 * Re-inject raw custom parameters after an AI SDK provider has serialized its
 * schema-filtered request body. SDK-produced fields keep higher precedence.
 */
export function createCustomParamsFetch(
  innerFetch: typeof globalThis.fetch,
  customParams: Record<string, unknown>,
  chatCompletions = false,
  endpointType?: EndpointType
): typeof globalThis.fetch {
  const hasCustomParams = Object.keys(customParams).length > 0
  if (!chatCompletions && !hasCustomParams) return innerFetch

  const serializedCustomParams = JSON.stringify(customParams) ?? '{}'
  const endpointScope = endpointType ? `${endpointType}:` : ''
  const cacheKey = chatCompletions
    ? `chat:${endpointScope}${serializedCustomParams}`
    : `${endpointScope}${serializedCustomParams}`
  let cachedByParams = customParamsFetchCache.get(innerFetch)
  if (!cachedByParams) {
    cachedByParams = new Map()
    customParamsFetchCache.set(innerFetch, cachedByParams)
  }

  const cachedFetch = cachedByParams.get(cacheKey)
  if (cachedFetch) {
    cachedByParams.delete(cacheKey)
    cachedByParams.set(cacheKey, cachedFetch)
    return cachedFetch
  }

  const customParamsSnapshot = JSON.parse(serializedCustomParams) as Record<string, unknown>
  const wrappedFetch: typeof globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method?.toUpperCase() === 'POST' && typeof init.body === 'string') {
      if (!hasCustomParams && !init.body.includes('"max_tokens"') && !init.body.includes('"reasoning_effort"'))
        return innerFetch(input, init)
      let body: unknown
      try {
        body = JSON.parse(init.body)
      } catch {
        return innerFetch(input, init)
      }

      if (isPlainObject(body)) {
        let merged = { ...customParamsSnapshot, ...body }
        if (
          endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
          isPlainObject(customParamsSnapshot.output_config) &&
          isPlainObject(body.output_config)
        ) {
          merged.output_config = {
            ...customParamsSnapshot.output_config,
            ...body.output_config
          }
        }
        // Only allowlisted sibling bags merge; Anthropic `thinking` stays whole-object replaced.
        if (
          endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES &&
          isPlainObject(customParamsSnapshot.reasoning) &&
          isPlainObject(body.reasoning)
        ) {
          merged.reasoning = mergePlainObjects(customParamsSnapshot.reasoning, body.reasoning)
        }
        if (chatCompletions) {
          if (merged.max_tokens != null) {
            merged = applyReasoningModelMaxTokensConversion(merged)
          }
          applyChatBodyRetry(merged)
          // vLLM can reject a custom tool_choice even after the user disables tools.
          if (
            body.tool_choice === undefined &&
            customParamsSnapshot.tool_choice !== undefined &&
            !hasRequestTools(merged)
          ) {
            delete merged.tool_choice
          }
        }
        const thinking = merged.thinking
        if (
          endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
          Object.hasOwn(merged, 'thinking') &&
          isPlainObject(thinking) &&
          thinking.type === 'adaptive' &&
          Object.hasOwn(thinking, 'budget_tokens')
        ) {
          const error = new Error(t('error.adaptive_thinking_budget'))
          error.name = 'InvalidAdaptiveThinkingBudgetError'
          throw error
        }
        return innerFetch(input, {
          ...init,
          body: JSON.stringify(merged)
        })
      }
    }

    return innerFetch(input, init)
  }

  if (cachedByParams.size >= CUSTOM_PARAMS_FETCH_CACHE_SIZE) {
    const oldestKey = cachedByParams.keys().next().value
    if (oldestKey !== undefined) cachedByParams.delete(oldestKey)
  }
  cachedByParams.set(cacheKey, wrappedFetch)
  return wrappedFetch
}
