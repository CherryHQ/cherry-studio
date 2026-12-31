import type { LanguageModelMiddleware } from 'ai'

import { noopLogger, type RuntimeLogger } from '../host'

export interface NoThinkOptions {
  readonly logger?: RuntimeLogger
}

/**
 * Automatically appends ` /no_think` to the trailing user text part so supported backends skip thinking.
 */
export function createNoThinkMiddleware(options?: NoThinkOptions): LanguageModelMiddleware {
  const logger = options?.logger ?? noopLogger

  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }) => {
      const transformedParams = { ...params }
      if (transformedParams.prompt && Array.isArray(transformedParams.prompt)) {
        transformedParams.prompt = transformedParams.prompt.map((message) => {
          if (message.role === 'user' && Array.isArray(message.content)) {
            const lastContent = message.content[message.content.length - 1]
            if (lastContent && lastContent.type === 'text' && typeof lastContent.text === 'string') {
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
          return message
        })
      }

      return transformedParams
    }
  }
}
