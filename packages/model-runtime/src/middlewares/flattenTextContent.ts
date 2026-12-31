import type { LanguageModelMiddleware } from 'ai'

/**
 * Collapses text-only multi-part user messages into a single text part for
 * OpenAI Chat Completions gateways that validate `content` as a plain string.
 */
export function createFlattenTextContentMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }) => {
      if (!Array.isArray(params.prompt)) return params
      return {
        ...params,
        prompt: params.prompt.map((message) => {
          if (message.role !== 'user' || message.content.length < 2) return message
          if (!message.content.every((part) => part.type === 'text')) return message
          const text = message.content.map((part) => (part as { text: string }).text).join('\n\n')
          return { ...message, content: [{ type: 'text' as const, text }] }
        })
      }
    }
  }
}
