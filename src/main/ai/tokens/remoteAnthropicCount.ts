import Anthropic from '@anthropic-ai/sdk'
import type { MessageCountTokensParams } from '@anthropic-ai/sdk/resources'

import { loggerService } from '@logger'
import { providerToAiSdkConfig } from '@main/ai/provider/config'
import type { ResolvedEndpoint } from '@main/ai/provider/endpoint'
import { redactionService } from '@main/ai/redaction/RedactionService'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

const logger = loggerService.withContext('RemoteAnthropicCount')

/**
 * count_tokens is a hot, blocking path for CLI clients and handoffs — fail fast to the local
 * estimator instead of the SDK defaults (10-minute timeout × 3 attempts) stalling on a hung relay.
 */
const REMOTE_COUNT_TIMEOUT_MS = 5_000

/**
 * Authoritative token count from the provider's own `/v1/messages/count_tokens`.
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
    // ai-core baseURL ends in `/v1`; the official SDK re-appends `/v1/messages/count_tokens`,
    // so strip the trailing `/v1` to avoid `…/v1/v1/…`. Relay-shaped configs put the URL/key
    // in other fields → undefined here → local fallback.
    const baseURL = settings.baseURL?.replace(/\/v1\/?$/, '')
    if (!apiKey || !baseURL) return undefined

    // This SDK call bypasses generation middleware and would send the unredacted prompt.
    const redaction = redactionService.getSettings()
    if (
      redaction.enabled &&
      !redactionService.shouldExempt(
        {
          providerId: provider.id,
          providerType: provider.presetProviderId,
          modelId: model.id,
          baseUrl: settings.baseURL
        },
        redaction
      )
    ) {
      return undefined
    }

    const client = new Anthropic({
      apiKey,
      baseURL,
      defaultHeaders: settings.headers,
      fetch: settings.fetch,
      timeout: REMOTE_COUNT_TIMEOUT_MS,
      maxRetries: 0
    })
    const params: MessageCountTokensParams = { model: apiModelId, ...request }
    const { input_tokens } = await client.messages.countTokens(params, { signal })
    return typeof input_tokens === 'number' && Number.isFinite(input_tokens) && input_tokens >= 0
      ? input_tokens
      : undefined
  } catch (error) {
    logger.warn('remote count_tokens failed, falling back to local estimate', error as Error)
    return undefined
  }
}
