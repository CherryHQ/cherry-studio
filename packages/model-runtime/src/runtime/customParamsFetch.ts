import { ENDPOINT_TYPE, type EndpointType } from '../types/model'
import { applyReasoningModelMaxTokensConversion } from '../wire/reasoningModelTransform'
import { isCustomProviderNamespace } from './options'

export type ChatBodyHook = (body: Record<string, unknown>) => void

export interface CustomParamsFetchOptions {
  readonly chatCompletions?: boolean
  readonly endpointType?: EndpointType
  readonly onChatBody?: ChatBodyHook
  readonly adaptiveThinkingBudgetErrorMessage?: string
}

const CUSTOM_PARAMS_FETCH_CACHE_SIZE = 10
const NO_HOOK_KEY = {}
const customParamsFetchCacheByHook = new WeakMap<
  object,
  WeakMap<typeof globalThis.fetch, Map<string, typeof globalThis.fetch>>
>()

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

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

export function selectCustomBodyParameters(
  providerParams: Record<string, unknown>,
  providerOptions: Record<string, Record<string, unknown>>,
  rawProviderId: string
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(providerParams).filter(([key]) => !isCustomProviderNamespace(key, providerOptions, rawProviderId))
  )
}

export function createCustomParamsFetch(
  innerFetch: typeof globalThis.fetch,
  customParams: Record<string, unknown>,
  optionsOrChatCompletions: boolean | CustomParamsFetchOptions = false
): typeof globalThis.fetch {
  const chatCompletions =
    typeof optionsOrChatCompletions === 'boolean'
      ? optionsOrChatCompletions
      : Boolean(optionsOrChatCompletions.chatCompletions)
  const endpointType = typeof optionsOrChatCompletions === 'boolean' ? undefined : optionsOrChatCompletions.endpointType
  const onChatBody = typeof optionsOrChatCompletions === 'boolean' ? undefined : optionsOrChatCompletions.onChatBody
  const adaptiveThinkingBudgetErrorMessage =
    typeof optionsOrChatCompletions === 'boolean'
      ? undefined
      : optionsOrChatCompletions.adaptiveThinkingBudgetErrorMessage
  const hasCustomParams = Object.keys(customParams).length > 0
  if (!chatCompletions && !hasCustomParams) return innerFetch

  const hookKey = onChatBody ?? NO_HOOK_KEY
  let customParamsFetchCache = customParamsFetchCacheByHook.get(hookKey)
  if (!customParamsFetchCache) {
    customParamsFetchCache = new WeakMap()
    customParamsFetchCacheByHook.set(hookKey, customParamsFetchCache)
  }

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
          onChatBody?.(merged)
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
          const error = new Error(
            adaptiveThinkingBudgetErrorMessage ?? 'Adaptive thinking cannot be combined with budget_tokens.'
          )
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
