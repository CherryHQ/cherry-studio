import { createDeepseekResponsesToolOrderMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isDeepSeekModel } from '@shared/utils/model'

import { getReplayEndpoint } from '../../../../replay/routePolicy'
import type { RequestFeature } from '../feature'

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
