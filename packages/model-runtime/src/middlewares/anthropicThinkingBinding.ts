import type { LanguageModelMiddleware } from 'ai'

import { hasAnthropicThinkingCredential } from '../wire/anthropicThinking'

const middleware: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  transformParams: async ({ params }) => {
    const anthropic = params.providerOptions?.anthropic
    const thinking = anthropic?.thinking
    if (thinking !== undefined) {
      if (thinking === null || typeof thinking !== 'object' || Array.isArray(thinking)) return params
      if (thinking.type !== 'adaptive' || thinking.blockBinding !== undefined) return params
    }
    const replaysThinking = params.prompt.some(
      (message) =>
        message.role === 'assistant' &&
        message.content.some(
          (part) => part.type === 'reasoning' && hasAnthropicThinkingCredential(part.providerOptions)
        )
    )
    if (!replaysThinking || anthropic?.sendReasoning === false) return params
    return {
      ...params,
      providerOptions: {
        ...params.providerOptions,
        anthropic: {
          ...anthropic,
          thinking: { ...thinking, type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'drop_block' } }
        }
      }
    }
  }
}

export function createAnthropicThinkingBindingMiddleware(): LanguageModelMiddleware {
  return middleware
}
