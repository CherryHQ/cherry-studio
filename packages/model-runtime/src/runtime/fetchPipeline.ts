import type { FetchFunction } from '@ai-sdk/provider-utils'

import { ENDPOINT_TYPE, type EndpointType } from '@cherrystudio/provider-registry'

import { noopLogger, type RuntimeLogger } from '../host'
import { resolveAihubmixChatRoute } from '../route/gatewayChatRouting'
import type { ResolvedModelRoute } from '../route/resolveRoute'
import { normalizeArkResponsesResponse, stripArkUnsupportedIncludes } from '../wire/ark'
import { normalizeDashScopeResponsesCallIds } from '../wire/dashscopeResponsesCallIds'
import { appendDashScopeWebExtractor } from '../wire/dashscopeWebExtractor'
import { withReasoningParamFallback } from '../wire/reasoningParamFallback'
import { withRequestBodyLimitGuard } from '../wire/requestBodyLimitGuard'
import { withSseKeepaliveFilter } from '../wire/sseKeepaliveFilter'

export interface AuthStrategy {
  /** Set true when signing inspects the serialized body (e.g., HMAC or AWS SigV4). */
  readonly needsBody?: boolean
  apply(input: {
    readonly method: string
    readonly url: string
    readonly body?: string
    readonly headers: Headers
  }): Promise<Headers> | Headers
}

export function bearerAuth(apiKey: string): AuthStrategy {
  return {
    needsBody: false,
    apply({ headers }) {
      const next = new Headers(headers)
      if (apiKey) next.set('Authorization', `Bearer ${apiKey}`)
      return next
    }
  }
}

export function headerAuth(name: string, value: string): AuthStrategy {
  return {
    needsBody: false,
    apply({ headers }) {
      const next = new Headers(headers)
      if (value) next.set(name, value)
      return next
    }
  }
}

export function composeAuth(...strategies: readonly AuthStrategy[]): AuthStrategy {
  return {
    needsBody: strategies.some((s) => s.needsBody === true),
    async apply(input) {
      let headers = new Headers(input.headers)
      for (const strategy of strategies) {
        headers = await strategy.apply({ ...input, headers })
      }
      return headers
    }
  }
}

export interface RequestMeta {
  readonly route: ResolvedModelRoute
  readonly longRunning?: boolean
  readonly attemptIndex: number
  readonly traceContext?: unknown
}

export type RuntimeFetchInit = RequestInit & {
  readonly runtimeMeta?: RequestMeta
}

export type RuntimeFetchFunction = (input: RequestInfo | URL, init?: RuntimeFetchInit) => Promise<Response>

export type FetchMiddleware = (next: RuntimeFetchFunction) => RuntimeFetchFunction

export function composeFetchMiddlewares(
  baseFetch: RuntimeFetchFunction,
  middlewares: readonly FetchMiddleware[]
): RuntimeFetchFunction {
  return middlewares.reduceRight<RuntimeFetchFunction>((next, mw) => mw(next), baseFetch)
}

export const RUNTIME_CALL_CONTEXT_HEADER = 'x-cherry-rt-ctx'

/**
 * Concurrency-safe, portable fetch pool that gives each distinct route key a
 * single stable `FetchFunction` identity (preventing `ProviderExtension` LRU
 * cache busting) while dispatching per-call `wireFetch` pipelines via a
 * stripped ephemeral header.
 */
export interface RouteFetchPool {
  getStableFetch(routeKey: string, fallbackFetch: FetchFunction): FetchFunction
  registerCall(callId: string, targetFetch: FetchFunction): () => void
  readonly size: number
}

function readAndStripContextHeader(
  input: RequestInfo | URL,
  init?: RequestInit
): { callId?: string; nextInput: RequestInfo | URL; nextInit?: RequestInit } {
  if (init?.headers) {
    const headers = new Headers(init.headers)
    const callId = headers.get(RUNTIME_CALL_CONTEXT_HEADER) ?? undefined
    if (callId !== undefined) {
      headers.delete(RUNTIME_CALL_CONTEXT_HEADER)
      return { callId, nextInput: input, nextInit: { ...init, headers } }
    }
  }

  if (typeof Request !== 'undefined' && input instanceof Request) {
    const callId = input.headers.get(RUNTIME_CALL_CONTEXT_HEADER) ?? undefined
    if (callId !== undefined) {
      const headers = new Headers(input.headers)
      headers.delete(RUNTIME_CALL_CONTEXT_HEADER)
      return { callId, nextInput: new Request(input, { headers }), nextInit: init }
    }
  }

  return { nextInput: input, nextInit: init }
}

export function createRouteFetchPool(maxRoutes = 64): RouteFetchPool {
  const stableEntries = new Map<string, { stableFetch: FetchFunction; fallback: FetchFunction }>()
  const activeCalls = new Map<string, FetchFunction>()

  return {
    getStableFetch(routeKey, fallbackFetch) {
      const existing = stableEntries.get(routeKey)
      if (existing) {
        existing.fallback = fallbackFetch
        stableEntries.delete(routeKey)
        stableEntries.set(routeKey, existing)
        return existing.stableFetch
      }

      if (stableEntries.size >= maxRoutes) {
        const oldestKey = stableEntries.keys().next().value
        if (oldestKey !== undefined) stableEntries.delete(oldestKey)
      }

      const entry: { fallback: FetchFunction; stableFetch: FetchFunction } = {
        fallback: fallbackFetch,
        stableFetch: (input, init) => {
          const { callId, nextInput, nextInit } = readAndStripContextHeader(input, init)
          const target: FetchFunction = (callId ? activeCalls.get(callId) : undefined) ?? entry.fallback
          return target(nextInput, nextInit)
        }
      }
      stableEntries.set(routeKey, entry)
      return entry.stableFetch
    },

    registerCall(callId, targetFetch) {
      activeCalls.set(callId, targetFetch)
      return () => {
        activeCalls.delete(callId)
      }
    },

    get size() {
      return stableEntries.size
    }
  }
}

export function withAuthStrategy(baseFetch: FetchFunction, auth: AuthStrategy): FetchFunction {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'POST')
    const headers = new Headers(
      init?.headers ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
    )
    let body: string | undefined
    if (auth.needsBody && typeof init?.body === 'string') {
      body = init.body
    }
    const nextHeaders = await auth.apply({ method, url, body, headers })
    return baseFetch(input, { ...init, headers: nextHeaders })
  }
}

export function withRequestMeta(baseFetch: RuntimeFetchFunction, meta: RequestMeta): FetchFunction {
  return (input, init) => baseFetch(input, { ...init, runtimeMeta: meta })
}

export interface WireFetchPipelineOptions {
  readonly route: ResolvedModelRoute
  readonly baseFetch: RuntimeFetchFunction
  readonly meta: RequestMeta
  readonly auth?: AuthStrategy
  readonly bodyLimitBytes?: number
  readonly logger?: RuntimeLogger
  readonly fetchMiddlewares?: readonly FetchMiddleware[]
  readonly wrapResponsesSse?: (fetchFn: FetchFunction) => FetchFunction
  readonly wrapPromptProgress?: (fetchFn: FetchFunction) => FetchFunction
}

export interface WrapWireFetchPipelineOptions {
  readonly providerId: string
  readonly modelId: string
  readonly endpointType?: EndpointType
  readonly baseFetch: FetchFunction
  readonly bodyLimitBytes?: number
  readonly logger?: RuntimeLogger
  readonly wrapPromptProgress?: (fetchFn: FetchFunction) => FetchFunction
  readonly wrapResponsesSse?: (fetchFn: FetchFunction) => FetchFunction
}

/**
 * Wraps a provider fetch with the shared wire resilience stack:
 * promptProgress -> reasoningParamFallback -> SSE keepalive/responses normalizer -> bodyLimitGuard.
 */
export function wrapWireFetchPipeline(options: WrapWireFetchPipelineOptions): FetchFunction {
  const isOpenAICompatibleChat =
    options.providerId === 'openai-compatible' &&
    (options.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || options.endpointType === undefined)

  let fetchFn = options.baseFetch

  if (isOpenAICompatibleChat && options.wrapPromptProgress) {
    fetchFn = options.wrapPromptProgress(fetchFn)
  }

  fetchFn = withReasoningParamFallback(fetchFn, options.logger ?? noopLogger)

  const isResponsesEndpoint =
    options.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ||
    (options.providerId === 'aihubmix' &&
      resolveAihubmixChatRoute(options.modelId).endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES)

  if (isOpenAICompatibleChat) {
    fetchFn = withSseKeepaliveFilter(fetchFn)
  } else if (isResponsesEndpoint && options.wrapResponsesSse) {
    fetchFn = options.wrapResponsesSse(fetchFn)
  }

  if (options.bodyLimitBytes !== undefined) {
    fetchFn = withRequestBodyLimitGuard(fetchFn, options.bodyLimitBytes)
  }

  return fetchFn
}

/**
 * Assembles the deterministic wire fetch pipeline for a `ResolvedModelRoute`:
 * host middlewares -> RequestMeta -> AuthStrategy -> vendor transforms -> promptProgress
 * -> reasoningParamFallback -> SSE keepalive/responses normalizer -> bodyLimitGuard.
 */
export function buildWireFetchPipeline(options: WireFetchPipelineOptions): FetchFunction {
  const { route, meta } = options
  const layeredHost = options.fetchMiddlewares?.length
    ? composeFetchMiddlewares(options.baseFetch, options.fetchMiddlewares)
    : options.baseFetch

  let fetchFn: FetchFunction = withRequestMeta(layeredHost, meta)

  if (options.auth) {
    fetchFn = withAuthStrategy(fetchFn, options.auth)
  }

  // Vendor-specific wire body/response transforms keyed by route.
  if (route.adapterId === 'openai' && route.providerId === 'doubao') {
    const inner = fetchFn
    fetchFn = async (input, init) => {
      const response = await inner(input, { ...init, body: stripArkUnsupportedIncludes(init?.body) })
      return normalizeArkResponsesResponse(input, response)
    }
  } else if (route.adapterId === 'openai' && route.providerId === 'dashscope') {
    const inner = fetchFn
    fetchFn = (input, init) => {
      const body = appendDashScopeWebExtractor(init?.body)
      return inner(input, {
        ...init,
        body: route.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ? normalizeDashScopeResponsesCallIds(body) : body
      })
    }
  }

  return wrapWireFetchPipeline({
    providerId: route.adapterId,
    modelId: route.wireModelId,
    endpointType: route.endpointType,
    baseFetch: fetchFn,
    bodyLimitBytes: options.bodyLimitBytes,
    logger: options.logger,
    wrapPromptProgress: options.wrapPromptProgress,
    wrapResponsesSse: options.wrapResponsesSse
  })
}
