import { loggerService } from '@logger'
import { providerToAiSdkConfig } from '@main/ai/provider/config'
import { resolveEffectiveEndpoint, type ResolvedEndpoint, resolveWireModelId } from '@main/ai/provider/endpoint'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { resolveEndpointTokenDialect, type TokenDialect } from './dialect'
import { tryRemoteAnthropicCount } from './remoteAnthropicCount'
import { loadGptO200kTokenizer, type TextTokenizer, tokenxTokenizer } from './textTokenizer'

const logger = loggerService.withContext('RemoteTextCount')

const REMOTE_COUNT_TIMEOUT_MS = 5_000
/** Conservative multiplier when local o200k BPE approximates non-OpenAI tokenizers (e.g. Claude/Gemini CJK). */
const CROSS_DIALECT_FALLBACK_SCALE = 1.25

export interface TextTokenCounter {
  readonly dialect?: TokenDialect
  /** Synchronous local BPE (o200k_base) count, falling back to tokenx when unavailable. */
  localCount(text: string): number
  /** Multiplier applied to `localCount` only when remote counting is unavailable or fails. */
  readonly fallbackScale: number
  /** Best-effort authoritative remote token count when supported by the target endpoint. */
  remoteCount?: (text: string, signal?: AbortSignal) => Promise<number | undefined>
}

async function tryRemoteGeminiCount(
  text: string,
  provider: Provider,
  model: Model,
  apiModelId: string,
  signal?: AbortSignal,
  resolvedEndpoint?: ResolvedEndpoint
): Promise<number | undefined> {
  try {
    const cfg = await providerToAiSdkConfig(provider, model, resolvedEndpoint ? { resolvedEndpoint } : undefined)
    const settings = cfg.providerSettings as {
      baseURL?: string
      apiKey?: string
      headers?: Record<string, string>
      fetch?: typeof globalThis.fetch
    }
    const apiKey = settings.apiKey
    const baseURL = settings.baseURL?.replace(/\/$/, '')
    if (!apiKey || !baseURL) return undefined

    const fetchFn = settings.fetch ?? globalThis.fetch
    const timeoutSignal = AbortSignal.timeout(REMOTE_COUNT_TIMEOUT_MS)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const url = `${baseURL}/models/${encodeURIComponent(apiModelId)}:countTokens`
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
        ...settings.headers
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text }] }]
      }),
      signal: combinedSignal
    })
    if (!response.ok) return undefined
    const payload = (await response.json()) as { totalTokens?: unknown }
    return typeof payload.totalTokens === 'number' && Number.isFinite(payload.totalTokens) && payload.totalTokens >= 0
      ? payload.totalTokens
      : undefined
  } catch (error) {
    logger.warn('remote Gemini countTokens failed, falling back to local estimate', error as Error)
    return undefined
  }
}

async function tryRemoteOpenAiResponsesCount(
  text: string,
  provider: Provider,
  model: Model,
  apiModelId: string,
  signal?: AbortSignal,
  resolvedEndpoint?: ResolvedEndpoint
): Promise<number | undefined> {
  try {
    const cfg = await providerToAiSdkConfig(provider, model, resolvedEndpoint ? { resolvedEndpoint } : undefined)
    const settings = cfg.providerSettings as {
      baseURL?: string
      apiKey?: string
      headers?: Record<string, string>
      fetch?: typeof globalThis.fetch
    }
    const apiKey = settings.apiKey
    const baseURL = settings.baseURL?.replace(/\/$/, '')
    if (!apiKey || !baseURL) return undefined

    const fetchFn = settings.fetch ?? globalThis.fetch
    const timeoutSignal = AbortSignal.timeout(REMOTE_COUNT_TIMEOUT_MS)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const url = `${baseURL}/responses/input_tokens`
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...settings.headers
      },
      body: JSON.stringify({
        model: apiModelId,
        input: text
      }),
      signal: combinedSignal
    })
    if (!response.ok) return undefined
    const payload = (await response.json()) as { input_tokens?: unknown }
    return typeof payload.input_tokens === 'number' &&
      Number.isFinite(payload.input_tokens) &&
      payload.input_tokens >= 0
      ? payload.input_tokens
      : undefined
  } catch (error) {
    logger.warn('remote OpenAI responses/input_tokens failed, falling back to local estimate', error as Error)
    return undefined
  }
}

function supportsRemoteTextCount(endpointType: EndpointType | undefined): boolean {
  return (
    endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES ||
    endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT ||
    endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES
  )
}

/**
 * Best-effort authoritative token count for plain text against endpoints that support native
 * counting (Anthropic `/v1/messages/count_tokens`, Gemini `:countTokens`, OpenAI Responses
 * `/v1/responses/input_tokens`). Returns `undefined` on unsupported endpoints or any failure so
 * callers fall back to local BPE counting.
 */
export async function tryRemoteTextTokenCount(
  text: string,
  provider: Provider,
  model: Model,
  signal?: AbortSignal,
  preferredEndpoint?: EndpointType
): Promise<number | undefined> {
  if (!text) return 0
  const resolvedEndpoint = resolveEffectiveEndpoint(provider, model, preferredEndpoint)
  const { endpointType } = resolvedEndpoint
  const apiModelId = resolveWireModelId(model, endpointType)
  if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    return tryRemoteAnthropicCount(
      { messages: [{ role: 'user', content: text }] },
      provider,
      model,
      apiModelId,
      signal,
      resolvedEndpoint
    )
  }
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    return tryRemoteGeminiCount(text, provider, model, apiModelId, signal, resolvedEndpoint)
  }
  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    return tryRemoteOpenAiResponsesCount(text, provider, model, apiModelId, signal, resolvedEndpoint)
  }
  return undefined
}

async function resolveLocalBpeTokenizer(): Promise<TextTokenizer> {
  try {
    return await loadGptO200kTokenizer()
  } catch (error) {
    logger.warn('o200k tokenizer unavailable, falling back to tokenx', error as Error)
    return tokenxTokenizer
  }
}

export interface CreateTextTokenCounterOptions {
  readonly provider?: Provider
  readonly model?: Model
  /** Runtime-selected serving endpoint so counting and fallback dialect match generation. */
  readonly endpointType?: EndpointType
  readonly dialect?: TokenDialect
  /** Set false to disable network remote counting (e.g. local commands / passive offline seeding). */
  readonly allowRemoteCount?: boolean
  readonly remoteCountTokens?: (text: string, signal?: AbortSignal) => Promise<number | undefined>
}

export async function createTextTokenCounter(options?: CreateTextTokenCounterOptions): Promise<TextTokenCounter> {
  const tokenizer = await resolveLocalBpeTokenizer()
  const resolvedEndpoint =
    options?.provider && options?.model
      ? resolveEffectiveEndpoint(options.provider, options.model, options.endpointType)
      : undefined
  const endpointType = resolvedEndpoint?.endpointType ?? options?.endpointType
  const dialect = options?.dialect ?? (endpointType ? resolveEndpointTokenDialect(endpointType) : undefined)
  const fallbackScale = dialect === 'anthropic' || dialect === 'google' ? CROSS_DIALECT_FALLBACK_SCALE : 1
  const allowRemote = options?.allowRemoteCount !== false
  const remoteCount =
    options?.remoteCountTokens ??
    (allowRemote && options?.provider && options?.model && supportsRemoteTextCount(endpointType)
      ? (text: string, signal?: AbortSignal) =>
          tryRemoteTextTokenCount(text, options.provider!, options.model!, signal, endpointType)
      : undefined)

  return {
    dialect,
    localCount: (text: string) => (text ? tokenizer.count(text) : 0),
    fallbackScale,
    ...(remoteCount && { remoteCount })
  }
}
