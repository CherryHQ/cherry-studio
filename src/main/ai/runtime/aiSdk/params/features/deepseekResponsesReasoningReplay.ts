import { definePlugin } from '@cherrystudio/ai-core'
import { createDeepseekResponsesReasoningReplayMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isDeepSeekModel } from '@shared/utils/model'

import type { RequestFeature } from '../feature'

export const createDeepseekResponsesReasoningReplayPlugin = () =>
  definePlugin({
    name: 'deepseek-responses-reasoning-replay',
    enforce: 'pre',

    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createDeepseekResponsesReasoningReplayMiddleware())
    }
  })

/** Replay reasoning to DeepSeek-style Responses endpoints as raw reasoning_text. */
export const deepseekResponsesReasoningReplayFeature: RequestFeature = {
  name: 'deepseek-responses-reasoning-replay',
  applies: (scope) => scope.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES && isDeepSeekModel(scope.model),
  contributeModelAdapters: () => [createDeepseekResponsesReasoningReplayPlugin()]
}
