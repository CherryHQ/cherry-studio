import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { hasAnthropicThinkingCredential, omitCompactedAnthropicThinking } from '@main/ai/messages/anthropicThinking'

import type { RequestFeature } from '../feature'

const preservedThinkingModel = /^claude-(?:(?:opus|sonnet|haiku)-5-5|(?:fable|mythos)-5-[12])(?:-\d{8})?$/

function createMiddleware(useBindingControls: boolean): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      const anthropic = params.providerOptions?.anthropic
      if (anthropic?.sendReasoning === false) return params
      if (!useBindingControls) {
        // Tool steps after the latest user message share the active turn's prefix.
        const turnStart = params.prompt.findLastIndex((message) => message.role === 'user')
        if (turnStart <= 0) return params
        const history = omitCompactedAnthropicThinking(params.prompt.slice(0, turnStart))
        return { ...params, prompt: [...history, ...params.prompt.slice(turnStart)] }
      }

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
      if (!replaysThinking) return params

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
  applies: ({ request, sdkConfig }) =>
    request.contextOwner !== 'caller' &&
    sdkConfig.providerId === 'anthropic' &&
    preservedThinkingModel.test(sdkConfig.modelId),
  contributeModelAdapters: ({ sdkConfig }) => {
    const settings = sdkConfig.providerSettings
    const baseURL = 'baseURL' in settings ? settings.baseURL : undefined
    const url = typeof baseURL === 'string' ? URL.parse(baseURL) : null
    if (!url) return []
    const useBindingControls = url.origin === 'https://api.anthropic.com'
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
