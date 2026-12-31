import { createQwenThinkingMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { isQwen35to39Model, isSupportedThinkingTokenQwenModel } from '@shared/utils/model'
import { isOllamaProvider, isSupportEnableThinkingProvider } from '@shared/utils/provider'

import type { RequestFeature } from '../feature'

const createQwenThinkingPlugin = (enableThinking: boolean) =>
  definePlugin({
    name: 'qwen-thinking',
    enforce: 'pre',

    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createQwenThinkingMiddleware(enableThinking))
    }
  })

/** Qwen thinking toggle for providers that don't support the native
 *  `enable_thinking` parameter (e.g. non-Ollama Qwen serving). */
export const qwenThinkingFeature: RequestFeature = {
  name: 'qwen-thinking',
  applies: (scope) =>
    (Boolean(scope.assistant) || scope.request.reasoningEffort !== undefined) &&
    !isOllamaProvider(scope.provider) &&
    isSupportedThinkingTokenQwenModel(scope.model) &&
    !isQwen35to39Model(scope.model) &&
    !isSupportEnableThinkingProvider(scope.provider) &&
    scope.reasoning.kind !== 'omit',
  contributeModelAdapters: (scope) => [createQwenThinkingPlugin(scope.reasoning.kind !== 'off')]
}
