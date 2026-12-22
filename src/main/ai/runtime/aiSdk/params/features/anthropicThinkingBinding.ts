import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { hasSignedAnthropicThinking } from '@main/ai/messages/anthropicThinking'

import { observeThinkingRejection } from '../../retry/anthropicThinkingRetry'
import type { RequestFeature } from '../feature'
import { isBedrockClaudeModel } from './bedrockAnthropicCache'

const preservedThinkingModel = /^claude-(?:(?:opus|sonnet|haiku)-5-5|(?:fable|mythos)-5-[12])(?:-\d{8})?$/

const middleware: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  transformParams: async ({ params }) => {
    const anthropic = params.providerOptions?.anthropic
    const thinking = anthropic?.thinking
    if (thinking !== undefined) {
      if (thinking === null || typeof thinking !== 'object' || Array.isArray(thinking)) return params
      if (thinking.type !== 'adaptive' || thinking.blockBinding !== undefined) return params
    }
    if (anthropic?.sendReasoning === false || !params.prompt.some(hasSignedAnthropicThinking)) return params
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

export const anthropicThinkingBindingFeature: RequestFeature = {
  name: 'anthropic-thinking-binding',
  applies: ({ request, sdkConfig, model }) =>
    request.contextOwner !== 'caller' &&
    ((sdkConfig.providerId === 'bedrock' && isBedrockClaudeModel(model)) ||
      (sdkConfig.providerId === 'anthropic' && preservedThinkingModel.test(sdkConfig.modelId))),
  contributeModelAdapters: ({ sdkConfig }) => {
    let adapter: LanguageModelMiddleware
    if (sdkConfig.providerId === 'bedrock') {
      adapter = observeThinkingRejection('bedrock')
    } else {
      const settings = sdkConfig.providerSettings
      const baseURL = 'baseURL' in settings ? settings.baseURL : undefined
      const url = typeof baseURL === 'string' ? URL.parse(baseURL) : null
      if (!url) return []
      adapter = url.origin === 'https://api.anthropic.com' ? middleware : observeThinkingRejection('anthropic')
    }
    const plugin = definePlugin({
      name: 'anthropic-thinking-binding',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(adapter)
      }
    })
    return [plugin]
  }
}
