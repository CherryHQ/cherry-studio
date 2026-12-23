import type { FetchFunction } from '@ai-sdk/provider-utils'

import { loggerService } from '@logger'
import { mergeHeaders } from '@main/utils/http'

import { customFetch } from '../../utils/customFetch'
import { LMStudioModelsResponseSchema } from '../listModelsSchemas'
import {
  matchLmStudioContextWindow,
  parseLmStudioAnthropicRequestWithoutMaxTokens,
  resolveLmStudioAnthropicMaxTokens,
  resolveLmStudioServerRoot
} from './protocol'

const logger = loggerService.withContext('lmstudio:client')

const METADATA_TIMEOUT_MS = 3_000

export interface FetchLmStudioContextWindowOptions {
  readonly baseUrl: string
  readonly wireModelId: string
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
  /** Defaults to Electron's proxy-aware `customFetch`. */
  readonly fetch?: FetchFunction
}

export interface LmStudioAnthropicFetchOptions {
  readonly baseUrl: string
  readonly apiKey?: string
  readonly extraHeaders?: Record<string, string>
  readonly fallbackContextWindow?: number
  /** Defaults to Electron's proxy-aware `customFetch`. */
  readonly fetch?: FetchFunction
}

/** Query LM Studio `/api/v1/models` without caching and return the matched context window. */
export async function fetchLmStudioContextWindow(
  options: FetchLmStudioContextWindowOptions
): Promise<number | undefined> {
  const { baseUrl, wireModelId, headers, signal, fetch: fetchOverride } = options
  const send: FetchFunction = (input, init) => (fetchOverride ?? customFetch)(input, init)
  const root = resolveLmStudioServerRoot(baseUrl)

  try {
    const response = await send(`${root}/api/v1/models`, {
      headers,
      cache: 'no-store',
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(METADATA_TIMEOUT_MS)])
    })
    if (!response.ok) throw new Error(`LM Studio model metadata returned HTTP ${response.status}`)
    const { models } = LMStudioModelsResponseSchema.parse(await response.json())
    return matchLmStudioContextWindow(models, wireModelId)
  } catch (error) {
    signal?.throwIfAborted()
    logger.warn('Could not resolve LM Studio context window; using fallback limits', { wireModelId, error })
    return undefined
  }
}

/**
 * Wrap Anthropic Messages requests to LM Studio so requests omitting `max_tokens`
 * receive an 80% output budget derived from `/api/v1/models` (or fallback limits).
 * Explicit `max_tokens` requests pass straight through with zero metadata lookups.
 */
export function createLmStudioAnthropicFetch(options: LmStudioAnthropicFetchOptions): FetchFunction {
  const { baseUrl, apiKey, extraHeaders, fallbackContextWindow, fetch: fetchOverride } = options
  const metadataHeaders = mergeHeaders(apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined, extraHeaders)
  // Scope the lookup cache strictly to this request's wrapper so tool-loop steps
  // avoid duplicate metadata requests without retaining stale limits across turns.
  const resolvedWindows = new Map<string, number | undefined>()

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const send: FetchFunction = (target, requestInit) => (fetchOverride ?? customFetch)(target, requestInit)
    const pending = parseLmStudioAnthropicRequestWithoutMaxTokens(input, init)
    if (!pending) return send(input, init)

    let apiWindow: number | undefined
    if (pending.wireModelId) {
      if (resolvedWindows.has(pending.wireModelId)) {
        apiWindow = resolvedWindows.get(pending.wireModelId)
      } else {
        apiWindow = await fetchLmStudioContextWindow({
          baseUrl,
          wireModelId: pending.wireModelId,
          headers: metadataHeaders,
          signal: init?.signal ?? undefined,
          fetch: fetchOverride
        })
        resolvedWindows.set(pending.wireModelId, apiWindow)
      }
    }

    const maxTokens = resolveLmStudioAnthropicMaxTokens(
      apiWindow ?? fallbackContextWindow,
      pending.thinkingBudgetTokens
    )
    return send(input, {
      ...init,
      body: JSON.stringify({ ...pending.body, max_tokens: maxTokens })
    })
  }
}
