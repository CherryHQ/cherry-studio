import { applyReasoningModelMaxTokensConversion } from '@cherrystudio/ai-sdk-provider'
import { t } from '@main/i18n'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'

import { isCustomProviderNamespace } from '../../../utils/options'
import {
  DEFER_TOOL_REASONING_CONFLICT_FALLBACK,
  SKIP_REASONING_PARAM_FALLBACK
} from '../../../utils/reasoningParamFallback'
import { applyChatBodyRetry } from '../retry/chatBodyRetry'

const CUSTOM_PARAMS_FETCH_CACHE_SIZE = 10
const customParamsFetchCache = new WeakMap<typeof globalThis.fetch, Map<string, typeof globalThis.fetch>>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
  const endpointScope = endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES ? 'anthropic:' : ''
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
      if (
        !hasCustomParams &&
        (!chatCompletions ||
          (!init.body.includes('"max_tokens"') &&
            !init.body.includes('"reasoning_effort"') &&
            !init.body.includes('"tools"')))
      ) {
        return innerFetch(input, init)
      }
      let body: unknown
      try {
        body = JSON.parse(init.body)
      } catch {
        return innerFetch(input, init)
      }

      if (isRecord(body)) {
        let merged = { ...customParamsSnapshot, ...body }
        let bodyModified = hasCustomParams
        let skipReasoningFallback = false
        let deferToolReasoningConflict = false
        if (chatCompletions) {
          if (merged.max_tokens != null) {
            const converted = applyReasoningModelMaxTokensConversion(merged)
            if (converted !== merged) {
              merged = converted
              bodyModified = true
            }
          }
          const retryResult = applyChatBodyRetry(merged)
          if (retryResult.modified) bodyModified = true
          if (retryResult.disabledReasoning) skipReasoningFallback = true
          if (retryResult.deferToolReasoningConflict) deferToolReasoningConflict = true
          // vLLM can reject a custom tool_choice even after the user disables tools.
          if (
            body.tool_choice === undefined &&
            customParamsSnapshot.tool_choice !== undefined &&
            !hasRequestTools(merged)
          ) {
            delete merged.tool_choice
            bodyModified = true
          }
        }
        const thinking = merged.thinking
        if (
          endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
          Object.hasOwn(merged, 'thinking') &&
          isRecord(thinking) &&
          thinking.type === 'adaptive' &&
          Object.hasOwn(thinking, 'budget_tokens')
        ) {
          const error = new Error(t('error.adaptive_thinking_budget'))
          error.name = 'InvalidAdaptiveThinkingBudgetError'
          throw error
        }
        if (!bodyModified && !skipReasoningFallback && !deferToolReasoningConflict) {
          return innerFetch(input, init)
        }
        return innerFetch(input, {
          ...init,
          ...(bodyModified ? { body: JSON.stringify(merged) } : {}),
          ...(skipReasoningFallback ? { [SKIP_REASONING_PARAM_FALLBACK]: true } : {}),
          ...(deferToolReasoningConflict ? { [DEFER_TOOL_REASONING_CONFLICT_FALLBACK]: true } : {})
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
