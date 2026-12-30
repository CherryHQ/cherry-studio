import { applyReasoningModelMaxTokensConversion } from '@cherrystudio/ai-sdk-provider'
import { t } from '@main/i18n'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import { clampOutputBudget, clampWireOutputBudget, resolveOutputBudgetCeiling } from '@shared/utils/outputBudget'

import { isCustomProviderNamespace } from '../../../utils/options'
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
 * Last-resort wire guard: clamp raw `max_*` body fields to the `u32` range
 * providers deserialize into. When the model ceiling is known, clamp to it as
 * well so a raw custom parameter cannot exceed the catalog limit (#26372);
 * otherwise only the wire maximum applies. Invalid values are dropped so the
 * provider default wins.
 */
function sanitizeWireOutputBudgets(body: Record<string, unknown>, modelMaxOutputTokens?: unknown): void {
  const hasCeiling = modelMaxOutputTokens !== undefined
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens'] as const) {
    if (!(key in body)) continue
    const clamped = hasCeiling ? clampOutputBudget(body[key], modelMaxOutputTokens) : clampWireOutputBudget(body[key])
    if (clamped === undefined) delete body[key]
    else if (clamped !== body[key]) body[key] = clamped
  }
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
  endpointType?: EndpointType,
  modelMaxOutputTokens?: unknown
): typeof globalThis.fetch {
  const hasCustomParams = Object.keys(customParams).length > 0
  if (!chatCompletions && !hasCustomParams) return innerFetch

  const serializedCustomParams = JSON.stringify(customParams) ?? '{}'
  const endpointScope = endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES ? 'anthropic:' : ''
  const ceilingSuffix =
    modelMaxOutputTokens === undefined ? '' : `|ceiling:${String(resolveOutputBudgetCeiling(modelMaxOutputTokens))}`
  const cacheKey = chatCompletions
    ? `chat:${endpointScope}${serializedCustomParams}${ceilingSuffix}`
    : `${endpointScope}${serializedCustomParams}${ceilingSuffix}`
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
  if (isRecord(customParamsSnapshot)) sanitizeWireOutputBudgets(customParamsSnapshot, modelMaxOutputTokens)
  const wrappedFetch: typeof globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method?.toUpperCase() === 'POST' && typeof init.body === 'string') {
      if (
        !hasCustomParams &&
        !init.body.includes('"max_tokens"') &&
        !init.body.includes('"max_completion_tokens"') &&
        !init.body.includes('"max_output_tokens"') &&
        !init.body.includes('"reasoning_effort"')
      )
        return innerFetch(input, init)
      let body: unknown
      try {
        body = JSON.parse(init.body)
      } catch {
        return innerFetch(input, init)
      }

      if (isRecord(body)) {
        let merged = { ...customParamsSnapshot, ...body }
        if (
          endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
          isRecord(customParamsSnapshot.output_config) &&
          isRecord(body.output_config)
        ) {
          merged.output_config = {
            ...customParamsSnapshot.output_config,
            ...body.output_config
          }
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
          isRecord(thinking) &&
          thinking.type === 'adaptive' &&
          Object.hasOwn(thinking, 'budget_tokens')
        ) {
          const error = new Error(t('error.adaptive_thinking_budget'))
          error.name = 'InvalidAdaptiveThinkingBudgetError'
          throw error
        }
        sanitizeWireOutputBudgets(merged, modelMaxOutputTokens)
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
