import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isDeepSeekModel } from '@shared/utils/model'

import { getReplayEndpoint } from '../../../../replay/routePolicy'
import type { RequestFeature } from '../feature'

function createDeepseekResponsesToolOrderMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }) => {
      const providerToolNames = new Set(
        params.tools?.filter((tool) => tool.type === 'provider').map((tool) => tool.name)
      )
      const prompt = params.prompt.map((message, index) => {
        const next = params.prompt[index + 1]
        if (message.role !== 'assistant' || next?.role !== 'tool') return message

        const lastText = message.content.findLastIndex((part) => part.type === 'text' && part.text.length > 0)
        if (lastText <= 0) return message

        const beforeText = message.content.slice(0, lastText)
        const resultIds = new Set(
          next.content.flatMap((part) => (part.type === 'tool-result' ? [part.toolCallId] : []))
        )
        const calls = new Set(
          beforeText.filter(
            (part) =>
              part.type === 'tool-call' &&
              !part.providerExecuted &&
              !providerToolNames.has(part.toolName) &&
              part.providerOptions?.openai?.async !== true &&
              resultIds.has(part.toolCallId)
          )
        )
        if (calls.size === 0) return message

        // DeepSeek requires results before the next message item. Keep same-step
        // narration before the call group so it still precedes the results.
        const content = [
          ...beforeText.filter((part) => !calls.has(part)),
          message.content[lastText],
          ...calls,
          ...message.content.slice(lastText + 1)
        ]
        return { ...message, content }
      })
      return { ...params, prompt }
    }
  }
}

export const deepseekResponsesToolOrderFeature: RequestFeature = {
  name: 'deepseek-responses-tool-order',
  applies: (scope) =>
    getReplayEndpoint(scope.endpointType, scope.sdkConfig) === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    isDeepSeekModel(scope.model, scope.provider),
  contributeModelAdapters: () => [
    definePlugin({
      name: 'deepseek-responses-tool-order',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(createDeepseekResponsesToolOrderMiddleware())
      }
    })
  ]
}
