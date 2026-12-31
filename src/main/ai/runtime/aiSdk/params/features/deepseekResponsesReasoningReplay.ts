import { createDeepseekResponsesReasoningReplayMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isDeepSeekModel } from '@shared/utils/model'

import { getReplayEndpoint } from '../../../../replay/routePolicy'
import type { RequestFeature } from '../feature'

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
