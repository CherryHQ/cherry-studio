import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { isFlatV3Usage, normalizeFlatV3Usage } from '../usage/usageNormalize'
import type { AnthropicCacheTtl } from './anthropicCache'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

export interface GatewayAnthropicCacheOptions {
  readonly ttl?: AnthropicCacheTtl
}

/**
 * Recovers grounded raw cache dialects that adapters may leave unmapped, using
 * canonical counts before aliases so explicit zero counts keep their precedence.
 */
export function withRawCacheUsage(usage: LanguageModelV3Usage): LanguageModelV3Usage {
  if (!isPlainRecord(usage) || !isPlainRecord(usage.raw)) return usage

  const { raw } = usage
  const toCount = (value: unknown) => (typeof value === 'number' ? value : undefined)
  const tokenDetails = (value: unknown) => (isPlainRecord(value) ? value : undefined)
  const promptDetails = tokenDetails(raw.prompt_tokens_details)
  const inputDetails = tokenDetails(raw.input_tokens_details)
  const rawRead =
    toCount(raw.cache_read_input_tokens) ??
    toCount(promptDetails?.cached_tokens) ??
    toCount(inputDetails?.cached_tokens) ??
    toCount(promptDetails?.cache_read_tokens) ??
    toCount(inputDetails?.cache_read_tokens)
  // Gateway responses can carry several aliases for the same cache-write bucket.
  const writeCounts = [promptDetails, inputDetails]
    .flatMap((details) => [
      details?.cache_write_tokens,
      details?.cached_creation_tokens,
      details?.cache_creation_input_tokens,
      details?.cache_creation_tokens
    ])
    .map(toCount)
    .filter((count) => count !== undefined)
  const rawWrite =
    toCount(raw.cache_creation_input_tokens) ?? (writeCounts.length ? Math.max(0, ...writeCounts) : undefined)
  if (rawRead === undefined && rawWrite === undefined) return usage

  const inputTokens = isFlatV3Usage(usage) ? normalizeFlatV3Usage(usage).inputTokens : usage.inputTokens
  // Raw buckets win when present; the flat-derived bucket is the fallback so a partial raw
  // payload (e.g. a write without a read) never erases what the flat shape already knew.
  const cacheRead = rawRead ?? inputTokens?.cacheRead
  const cacheWrite = rawWrite ?? inputTokens?.cacheWrite
  const total = inputTokens?.total

  if (typeof total !== 'number') {
    // Without a prompt total there is no sum invariant to reconcile: surface the buckets
    // and keep the reported noCache.
    return { ...usage, inputTokens: { ...inputTokens, cacheRead, cacheWrite } }
  }
  if ((cacheRead ?? 0) + (cacheWrite ?? 0) > total) {
    // The raw buckets contradict the prompt total; trusting them would overstate usage.
    // Drop the raw augmentation and keep the provider-reported split.
    return usage
  }
  // Cache buckets displace uncached input so local estimates do not price them twice.
  const noCache = Math.max(0, total - (cacheRead ?? 0) - (cacheWrite ?? 0))
  return { ...usage, inputTokens: { ...inputTokens, noCache, cacheRead, cacheWrite } }
}

export const gatewayUsageNormalizeMiddleware: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  wrapGenerate: async ({ doGenerate }) => {
    const result = await doGenerate()
    const usage = isFlatV3Usage(result.usage) ? normalizeFlatV3Usage(result.usage) : result.usage
    return { ...result, usage: withRawCacheUsage(usage) }
  },
  wrapStream: async ({ doStream }) => {
    const { stream, ...rest } = await doStream()
    const normalized = stream.pipeThrough(
      new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
        transform(chunk, controller) {
          if (chunk.type === 'finish') {
            const usage = isFlatV3Usage(chunk.usage) ? normalizeFlatV3Usage(chunk.usage) : chunk.usage
            controller.enqueue({ ...chunk, usage: withRawCacheUsage(usage) })
            return
          }
          controller.enqueue(chunk)
        }
      })
    )
    return { stream: normalized, ...rest }
  }
}

/**
 * Vercel AI Gateway on Anthropic: `caching: 'auto'` lets the gateway place `cache_control` breakpoints.
 */
export function createGatewayAnthropicCacheMiddleware(options?: GatewayAnthropicCacheOptions): LanguageModelMiddleware {
  const ttl = options?.ttl

  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      const { providerOptions } = params
      const gateway = isPlainRecord(providerOptions?.gateway) ? providerOptions.gateway : {}

      return {
        ...params,
        providerOptions: {
          ...providerOptions,
          gateway: {
            ...gateway,
            caching: 'auto',
            ...(ttl === '1h' && !gateway.cache_ttl ? { cache_ttl: ttl } : {})
          }
        }
      }
    }
  }
}
