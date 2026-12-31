/**
 * Bedrock prompt caching for Claude.
 *
 * `@ai-sdk/amazon-bedrock` ignores the `anthropic` cache markers that `anthropicCacheFeature` writes
 * and only reads `providerOptions.bedrock.cachePoint` on whole messages, so each marker is moved
 * onto the message that holds it.
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
 */

import {
  createBedrockAnthropicCacheMiddleware,
  transformBedrockCacheParams
} from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { stripBedrockDottedVendorPrefix, VENDOR_PATTERNS } from '@cherrystudio/provider-registry'
import { resolveAnthropicCacheSettings } from '@shared/ai/anthropicCache'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import { getLowerBaseModelName, getRawModelId } from '@shared/utils/model'

import type { RequestFeature } from '../feature'

export { transformBedrockCacheParams }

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

function createBedrockAnthropicCachePlugin(supportsOneHourTtl: boolean) {
  return definePlugin({
    name: 'bedrock-anthropic-cache',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createBedrockAnthropicCacheMiddleware(supportsOneHourTtl))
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
