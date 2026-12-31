/**
 * Anthropic Prompt Caching Middleware
 *
 * Adds `providerOptions.anthropic.cacheControl` markers
 * on qualifying system / tool / trailing-message breakpoints so Anthropic-compatible
 * providers re-use stable prompt prefixes.
 *
 * @see https://ai-sdk.dev/providers/ai-sdk-providers/anthropic#cache-control
 */

import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'

import {
  type AnthropicCacheOptions,
  createAnthropicCacheMiddleware,
  transformAnthropicCacheParams as transformPortableAnthropicCacheParams
} from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { resolveAnthropicCacheSettings } from '@shared/ai/anthropicCache'
import { VOLATILE_PROMPT_VARIABLES } from '@shared/ai/promptVariables'
import type { Assistant } from '@shared/data/types/assistant'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { RequestFeature } from '../feature'

function hasVolatilePromptVariables(assistant: Assistant | undefined): boolean {
  const prompt = assistant?.prompt
  return Boolean(prompt && VOLATILE_PROMPT_VARIABLES.some((variable) => prompt.includes(variable)))
}

function toAnthropicCacheOptions(
  provider: Provider,
  assistant: Assistant | undefined,
  callerOwned: boolean
): AnthropicCacheOptions {
  const settings = resolveAnthropicCacheSettings(provider)
  return {
    ...settings,
    volatileSystemPrompt: hasVolatilePromptVariables(assistant),
    callerOwned
  }
}

export async function transformAnthropicCacheParams(
  params: LanguageModelV3CallOptions,
  provider: Provider,
  assistant: Assistant | undefined,
  callerOwned = false
): Promise<LanguageModelV3CallOptions> {
  return transformPortableAnthropicCacheParams(params, toAnthropicCacheOptions(provider, assistant, callerOwned))
}

function createAnthropicCachePlugin(provider: Provider, assistant: Assistant | undefined, callerOwned: boolean) {
  return definePlugin({
    name: 'anthropic-cache',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(
        createAnthropicCacheMiddleware(toAnthropicCacheOptions(provider, assistant, callerOwned))
      )
    }
  })
}

export const anthropicCacheFeature: RequestFeature = {
  name: 'anthropic-cache',
  applies: (scope) =>
    scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES && resolveAnthropicCacheSettings(scope.provider).enabled,
  contributeModelAdapters: (scope) => [
    createAnthropicCachePlugin(scope.provider, scope.assistant, scope.request.contextOwner === 'caller')
  ]
}
