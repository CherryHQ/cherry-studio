import { definePlugin } from '@cherrystudio/ai-core'
import { createNoThinkMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { loggerService } from '@logger'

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
  applies: (scope) => scope.provider.id === 'ovms' && scope.mcpToolIds.size > 0,
  contributeModelAdapters: () => [createNoThinkPlugin()]
}
