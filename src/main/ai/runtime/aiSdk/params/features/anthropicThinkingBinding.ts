import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { hasAnthropicThinkingCredential, omitCompactedAnthropicThinking } from '@main/ai/messages/anthropicThinking'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import type { RequestFeature } from '../feature'

const preservedThinkingModel = /^claude-(?:(?:opus|sonnet|haiku)-5-5|(?:fable|mythos)-5-[12])(?:-\d{8})?$/

function createMiddleware(useBindingControls: boolean): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      const anthropic = params.providerOptions?.anthropic
      const thinking = anthropic?.thinking
      if (thinking !== undefined) {
        if (thinking === null || typeof thinking !== 'object' || Array.isArray(thinking)) return params
        if (thinking.type !== 'adaptive' || thinking.blockBinding !== undefined) return params
      }
      const replaysThinking = params.prompt.some(
        (message) =>
          message.role === 'assistant' &&
          message.content.some(
            (part) => part.type === 'reasoning' && hasAnthropicThinkingCredential(part.providerOptions)
          )
      )
      if (!replaysThinking || anthropic?.sendReasoning === false) return params

      // Compatible Anthropic gateways generally do not implement Claude's
      // conversation-bound signature beta. Replaying a signed block after an
      // edit or compaction makes those gateways reject the whole turn, so omit
      // only the provider-authenticated reasoning blocks and keep visible text,
      // tool calls and results intact.
      if (!useBindingControls) {
        return { ...params, prompt: omitCompactedAnthropicThinking(params.prompt) }
      }
      return {
        ...params,
        providerOptions: {
          ...params.providerOptions,
          anthropic: {
            ...anthropic,
            thinking: { ...thinking, type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'drop_block' } }
          }
        }
      }
    }
  }
}

export const anthropicThinkingBindingFeature: RequestFeature = {
  name: 'anthropic-thinking-binding',
  applies: (scope) => {
    const { request, sdkConfig } = scope
    const anthropicMessagesRoute =
      scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES || sdkConfig.providerId === 'anthropic'
    if (request.contextOwner === 'caller' || !anthropicMessagesRoute || !preservedThinkingModel.test(sdkConfig.modelId))
      return false
    if (sdkConfig.providerId !== 'anthropic') return true
    const settings = sdkConfig.providerSettings
    return (
      'baseURL' in settings &&
      typeof settings.baseURL === 'string' &&
      URL.parse(settings.baseURL)?.origin === 'https://api.anthropic.com'
    )
  },
  contributeModelAdapters: (scope) => {
    const settings = scope.sdkConfig.providerSettings
    const baseURL = 'baseURL' in settings ? settings.baseURL : undefined
    const useBindingControls =
      typeof baseURL === 'string' &&
      URL.parse(baseURL)?.origin === 'https://api.anthropic.com' &&
      scope.sdkConfig.providerId === 'anthropic'
    const plugin = definePlugin({
      name: 'anthropic-thinking-binding',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(createMiddleware(useBindingControls))
      }
    })
    return [plugin]
  }
}

