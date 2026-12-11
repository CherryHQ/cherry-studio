import { applyReasoningModelMaxTokensConversion } from '@cherrystudio/ai-sdk-provider'

import { isCustomProviderNamespace } from './options'

export type ChatBodyHook = (body: Record<string, unknown>) => void

export interface CustomParamsFetchOptions {
  readonly chatCompletions?: boolean
  readonly onChatBody?: ChatBodyHook
}

const CUSTOM_PARAMS_FETCH_CACHE_SIZE = 10
const NO_HOOK_KEY = {}
const customParamsFetchCacheByHook = new WeakMap<
  object,
  WeakMap<typeof globalThis.fetch, Map<string, typeof globalThis.fetch>>
>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
  const onChatBody = typeof optionsOrChatCompletions === 'boolean' ? undefined : optionsOrChatCompletions.onChatBody
  const hasCustomParams = Object.keys(customParams).length > 0
  if (!chatCompletions && !hasCustomParams) return innerFetch

  const hookKey = onChatBody ?? NO_HOOK_KEY
  let customParamsFetchCache = customParamsFetchCacheByHook.get(hookKey)
  if (!customParamsFetchCache) {
    customParamsFetchCache = new WeakMap()
    customParamsFetchCacheByHook.set(hookKey, customParamsFetchCache)
  }

  const serializedCustomParams = JSON.stringify(customParams) ?? '{}'
  const cacheKey = chatCompletions ? `chat:${serializedCustomParams}` : serializedCustomParams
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
      if (!hasCustomParams && !init.body.includes('"max_tokens"')) return innerFetch(input, init)
      let body: unknown
      try {
        body = JSON.parse(init.body)
      } catch {
        return innerFetch(input, init)
      }

      if (isRecord(body)) {
        let merged = { ...customParamsSnapshot, ...body }
        if (chatCompletions) {
          if (merged.max_completion_tokens != null || customParamsSnapshot.max_tokens != null) {
            merged = applyReasoningModelMaxTokensConversion(merged)
          }
          onChatBody?.(merged)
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
