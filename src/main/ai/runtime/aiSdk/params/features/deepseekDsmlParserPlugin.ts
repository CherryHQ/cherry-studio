import { createDeepseekDsmlParserMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { isDeepSeekModel } from '@shared/utils/model'

import type { RequestFeature } from '../feature'

const logger = loggerService.withContext('deepseekDsmlParser')

export const createDeepseekDsmlParserPlugin = () =>
  definePlugin({
    name: 'deepseekDsmlParser',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createDeepseekDsmlParserMiddleware({ logger }))
    }
  })

/**
 * Some DeepSeek deployments emit tool calls as `<｜｜DSML｜｜tool_calls>` markup inside text
 * deltas instead of native `tool-call` parts; this re-extracts them. The middleware passes
 * text straight through unless that distinctive markup appears, so gating to DeepSeek models
 * is both sufficient (where the leak happens) and safe (no transform for non-DeepSeek).
 */
export const deepseekDsmlParserFeature: RequestFeature = {
  name: 'deepseek-dsml-parser',
  applies: (scope) => isDeepSeekModel(scope.model, scope.provider),
  contributeModelAdapters: () => [createDeepseekDsmlParserPlugin()]
}
