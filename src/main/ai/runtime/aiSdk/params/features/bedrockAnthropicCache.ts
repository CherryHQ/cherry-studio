/**
 * Bedrock prompt caching for Claude.
 *
 * `@ai-sdk/amazon-bedrock` ignores the `anthropic` cache markers that `anthropicCacheFeature` writes
 * and only reads `providerOptions.bedrock.cachePoint` on whole messages, so each marker is moved
 * onto the message that holds it.
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
 */

import type { LanguageModelV3CallOptions, LanguageModelV3Message } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { stripBedrockDottedVendorPrefix, VENDOR_PATTERNS } from '@cherrystudio/provider-registry'
import { resolveAnthropicCacheSettings } from '@shared/ai/anthropicCache'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import { getLowerBaseModelName, getRawModelId } from '@shared/utils/model'

import type { RequestFeature } from '../feature'

type CacheMarker = { ttl?: string }

function getAnthropicMarker(holder: unknown): CacheMarker | undefined {
  const anthropic = (holder as { providerOptions?: { anthropic?: Record<string, unknown> } } | undefined)
    ?.providerOptions?.anthropic
  return (anthropic?.cacheControl ?? anthropic?.cache_control) as CacheMarker | undefined
}

// Reads the same holders `clampCacheMarkers` counts, so its four-breakpoint budget carries over.
function collectMessageMarkers(message: LanguageModelV3Message): CacheMarker[] {
  const markers: CacheMarker[] = []
  const add = (holder: unknown): boolean => {
    const marker = getAnthropicMarker(holder)
    if (marker) markers.push(marker)
    return marker !== undefined
  }
  if (typeof message.content === 'string') {
    add(message)
    return markers
  }
  message.content.forEach((part, j) => {
    if (part.type === 'tool-approval-response' || add(part)) return
    if (message.role === 'tool' && part.type === 'tool-result') {
      if ('providerOptions' in part.output) {
        if (add(part.output)) return
      } else if (part.output.type === 'content') {
        const item = part.output.value.find((value) => value.providerOptions != null)
        if (item && add(item)) return
      }
    }
    if (j === message.content.length - 1) add(message)
  })
  return markers
}

/**
 * @quirk bedrock-converse-cache-point: Translate anthropic.cacheControl markers to message-level bedrock.cachePoint and cap Claude Opus 4.1 at 5m TTL
 * @why @ai-sdk/amazon-bedrock Converse ignores providerOptions.anthropic.cacheControl, and AWS Bedrock only supports 5m cache TTL for Claude Opus 4.1
 * @revisit Remove translation if @ai-sdk/amazon-bedrock natively maps anthropic cacheControl or AWS adds 1h TTL for Opus 4.1
 */
export function transformBedrockCacheParams(
  params: LanguageModelV3CallOptions,
  supportsOneHourTtl = true
): LanguageModelV3CallOptions {
  if (!Array.isArray(params.prompt)) return params
  let changed = false
  const prompt = params.prompt.map((message) => {
    const markers = collectMessageMarkers(message)
    if (markers.length === 0) return message
    changed = true
    // Longer lifetimes must precede shorter ones, so a message holding both keeps the 5m lifetime.
    const cachePoint =
      supportsOneHourTtl && markers.every((marker) => marker.ttl === '1h')
        ? { type: 'default', ttl: '1h' }
        : { type: 'default' }
    return {
      ...message,
      providerOptions: {
        ...message.providerOptions,
        bedrock: { ...message.providerOptions?.bedrock, cachePoint }
      }
    }
  })
  return changed ? { ...params, prompt } : params
}

function getBedrockModelName(model: Model): string {
  return stripBedrockDottedVendorPrefix(getLowerBaseModelName(getRawModelId(model)))
}

/** Claude only: Bedrock rejects cache checkpoints on models without prompt caching (e.g. Llama, Mistral). */
export function isBedrockClaudeModel(model: Model): boolean {
  return VENDOR_PATTERNS.anthropic.test(getBedrockModelName(model))
}

/** Bedrock lists only the five-minute lifetime for Claude Opus 4.1; a `ttl` there can be rejected. */
export function supportsBedrockOneHourCache(model: Model): boolean {
  return !/^claude-opus-4-1(?:[-@:]|$)/.test(getBedrockModelName(model))
}

function bedrockAnthropicCacheMiddleware(supportsOneHourTtl: boolean): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => transformBedrockCacheParams(params, supportsOneHourTtl)
  }
}

function createBedrockAnthropicCachePlugin(supportsOneHourTtl: boolean) {
  return definePlugin({
    name: 'bedrock-anthropic-cache',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(bedrockAnthropicCacheMiddleware(supportsOneHourTtl))
    }
  })
}

export const bedrockAnthropicCacheFeature: RequestFeature = {
  name: 'bedrock-anthropic-cache',
  applies: (scope) =>
    scope.aiSdkProviderId === 'bedrock' &&
    scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    resolveAnthropicCacheSettings(scope.provider).enabled &&
    isBedrockClaudeModel(scope.model),
  contributeModelAdapters: (scope) => [createBedrockAnthropicCachePlugin(supportsBedrockOneHourCache(scope.model))]
}
