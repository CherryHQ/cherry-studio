import type { MessageCountTokensParams } from '@anthropic-ai/sdk/resources'

import { loggerService } from '@logger'
import { providerToAiSdkConfig } from '@main/ai/provider/config'
import type { ResolvedEndpoint } from '@main/ai/provider/endpoint'
import { mergeHeaders } from '@main/utils/http'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

const logger = loggerService.withContext('RemoteAnthropicCount')

const ANTHROPIC_VERSION = '2023-06-01'

/**
 * count_tokens is a hot, blocking path for CLI clients and handoffs — fail fast to the local
 * estimator instead of stalling on a hung relay.
 */
const REMOTE_COUNT_TIMEOUT_MS = 5_000
const MAX_ERROR_BODY_LENGTH = 512

/**
 * Authoritative token count from the provider's own `messages/count_tokens` endpoint under its
 * resolved `baseURL` (preserving any API version segment or trailing-`#` opt-out).
 *
 * **Best-effort:** returns `undefined` (→ caller falls back to the local estimator) when
 * credentials can't be extracted, the endpoint is missing, or the call fails — the count
 * must never throw.
 */
export async function tryRemoteAnthropicCount(
  request: Pick<MessageCountTokensParams, 'messages' | 'system' | 'tools'>,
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
      // The proxy-aware `customFetch` (+ any provider signing wrapper) `providerToAiSdkConfig`
      // installs — reused so count traffic honours the app proxy / relay auth, not bypasses it.
      fetch?: typeof globalThis.fetch
    }
    const apiKey = settings.apiKey
    // providerToAiSdkConfig already applies API version and trailing-# opt-out,
    // so append /messages/count_tokens directly to match generation (${baseURL}/messages).
    const baseURL = settings.baseURL?.trim().replace(/\/+$/, '')
    if (!apiKey || !baseURL) return undefined

    const fetchFn = settings.fetch ?? globalThis.fetch
    const timeoutSignal = AbortSignal.timeout(REMOTE_COUNT_TIMEOUT_MS)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const params: MessageCountTokensParams = { model: apiModelId, ...request }
    const response = await fetchFn(`${baseURL}/messages/count_tokens`, {
      method: 'POST',
      headers: mergeHeaders(
        {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION
        },
        settings.headers
      ),
      body: JSON.stringify(params),
      signal: combinedSignal
    })
    if (!response.ok) {
      const rawBody = await response.text().catch(() => '')
      const body = rawBody.length > MAX_ERROR_BODY_LENGTH ? `${rawBody.slice(0, MAX_ERROR_BODY_LENGTH)}…` : rawBody
      const detail = body ? `${response.status} ${body}` : `${response.status} ${response.statusText}`.trim()
      throw new Error(detail)
    }
    const payload = (await response.json()) as { input_tokens?: unknown }
    const { input_tokens } = payload
    return typeof input_tokens === 'number' && Number.isFinite(input_tokens) && input_tokens >= 0
      ? input_tokens
      : undefined
  } catch (error) {
    logger.warn('remote count_tokens failed, falling back to local estimate', error as Error)
    return undefined
  }
}
