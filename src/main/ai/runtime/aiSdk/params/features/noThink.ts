import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import { matchesPreset } from '@shared/utils/provider'

import type { RequestFeature } from '../feature'

const logger = loggerService.withContext('noThinkPlugin')

/**
 * No Think Middleware
 * Automatically appends ' /no_think' string to the end of user messages for the provider
 * This prevents the model from generating unnecessary thinking process and returns results directly
 * @returns LanguageModelMiddleware
 */
function createNoThinkMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }) => {
      const transformedParams = { ...params }
      // Process messages in prompt
      if (transformedParams.prompt && Array.isArray(transformedParams.prompt)) {
        transformedParams.prompt = transformedParams.prompt.map((message) => {
          // Only process user messages
          if (message.role === 'user') {
            // Process content array
            if (Array.isArray(message.content)) {
              const lastContent = message.content[message.content.length - 1]
              // If the last content is text type, append ' /no_think'
              if (lastContent && lastContent.type === 'text' && typeof lastContent.text === 'string') {
                // Avoid duplicate additions
                if (!lastContent.text.endsWith('/no_think')) {
                  logger.debug('Adding /no_think to user message')
                  return {
                    ...message,
                    content: [
                      ...message.content.slice(0, -1),
                      {
                        ...lastContent,
                        text: lastContent.text + ' /no_think'
                      }
                    ]
                  }
                }
              }
            }
          }
          return message
        })
      }

      return transformedParams
    }
  }
}

const createNoThinkPlugin = () =>
  definePlugin({
    name: 'no-think',
    enforce: 'pre',

    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createNoThinkMiddleware())
    }
  })

/** OVMS backend needs `/no_think` suffix when MCP tools are present. */
export const noThinkFeature: RequestFeature = {
  name: 'no-think',
  applies: (scope) => matchesPreset(scope.provider, 'ovms') && scope.mcpToolIds.size > 0,
  contributeModelAdapters: () => [createNoThinkPlugin()]
}
