import type { JSONObject, JSONValue } from '@ai-sdk/provider'
import type { ProviderOptions } from '@ai-sdk/provider-utils'

import { applyReasoningModelMaxTokensConversion } from '@cherrystudio/ai-sdk-provider'

import { isCustomProviderNamespace } from '../../../utils/options'
import { applyChatTokenFieldRetry } from '../retry/chatTokenFieldRetry'

const CUSTOM_PARAMS_FETCH_CACHE_SIZE = 10
const customParamsFetchCache = new WeakMap<typeof globalThis.fetch, Map<string, typeof globalThis.fetch>>()

function isRecord(value: JSONValue): value is JSONObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Keep flat custom parameters for HTTP-body passthrough while excluding
 * provider-scoped option bags that only belong inside `providerOptions`.
 */
export function selectCustomBodyParameters<T>(
  providerParams: Record<string, T>,
  providerOptions: ProviderOptions,
  rawProviderId: string
): Record<string, T> {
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
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- JSON.stringify owns omission, toJSON conversion and errors for raw user-defined values.
  customParams: Record<string, unknown>,
  chatCompletions = false
): typeof globalThis.fetch {
  const hasCustomParams = Object.keys(customParams).length > 0
  if (!chatCompletions && !hasCustomParams) return innerFetch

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

  // SAFETY: Parsed JSON is consumed only as an object-spread source, which also accepts scalar roots.
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A top-level toJSON may return scalar JSON; preserve the existing spread semantics.
  const customParamsSnapshot = JSON.parse(serializedCustomParams) as Record<string, unknown>

  const wrappedFetch: typeof globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method?.toUpperCase() === 'POST' && typeof init.body === 'string') {
      if (!hasCustomParams && !init.body.includes('"max_tokens"')) return innerFetch(input, init)
      let body: JSONValue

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
          applyChatTokenFieldRetry(merged)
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
