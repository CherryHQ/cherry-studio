import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isDeepSeekModel } from '@shared/utils/model'

import { getReplayEndpoint } from '../../../../replay/routePolicy'
import type { RequestFeature } from '../feature'

// Older callers can replay untyped thinking for DeepSeek (#18150).
// A decoded Responses text kind or ciphertext takes precedence.
function createDeepseekResponsesReasoningReplayMiddleware(providerOptionsKey = 'openai'): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }) => {
      if (!Array.isArray(params.prompt)) return params
      return {
        ...params,
        prompt: params.prompt.map((message) => {
          if (message.role !== 'assistant') return message
          return {
            ...message,
            content: message.content.map((part) => {
              if (part.type !== 'reasoning') return part
              const options = part.providerOptions?.[providerOptionsKey]
              const fallback = providerOptionsKey !== 'openai' ? part.providerOptions?.openai : undefined
              const existing = options ?? fallback
              if (existing?.rawReasoningContent != null || existing?.reasoningEncryptedContent != null) {
                if (options !== undefined || fallback === undefined) return part
                return {
                  ...part,
                  providerOptions: {
                    ...part.providerOptions,
                    [providerOptionsKey]: { ...fallback }
                  }
                }
              }
              return {
                ...part,
                providerOptions: {
                  ...part.providerOptions,
                  [providerOptionsKey]: { ...existing, rawReasoningContent: true }
                }
              }
            })
          }
        })
      }
    }
  }
}

export const createDeepseekResponsesReasoningReplayPlugin = (providerOptionsKey = 'openai') =>
  definePlugin({
    name: 'deepseek-responses-reasoning-replay',
    enforce: 'pre',

    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createDeepseekResponsesReasoningReplayMiddleware(providerOptionsKey))
    }
  })

/** Replay reasoning to DeepSeek-style Responses endpoints as raw reasoning_text. */
export const deepseekResponsesReasoningReplayFeature: RequestFeature = {
  name: 'deepseek-responses-reasoning-replay',
  applies: (scope) =>
    getReplayEndpoint(scope.endpointType, scope.sdkConfig) === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    isDeepSeekModel(scope.model, scope.provider),
  contributeModelAdapters: (scope) => [createDeepseekResponsesReasoningReplayPlugin(scope.sdkConfig.providerOptionsKey)]
}
