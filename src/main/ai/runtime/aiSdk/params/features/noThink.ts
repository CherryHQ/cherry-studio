import { createNoThinkMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { matchesPreset } from '@shared/utils/provider'

import type { RequestFeature } from '../feature'

const logger = loggerService.withContext('noThinkPlugin')

const createNoThinkPlugin = () =>
  definePlugin({
    name: 'no-think',
    enforce: 'pre',

    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createNoThinkMiddleware({ logger }))
    }
  })

/** OVMS backend needs `/no_think` suffix when MCP tools are present. */
export const noThinkFeature: RequestFeature = {
  name: 'no-think',
  applies: (scope) => matchesPreset(scope.provider, 'ovms') && scope.mcpToolIds.size > 0,
  contributeModelAdapters: () => [createNoThinkPlugin()]
}
