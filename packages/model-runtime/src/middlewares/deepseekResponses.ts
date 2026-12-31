import type { LanguageModelMiddleware } from 'ai'

// Older callers can replay untyped thinking for DeepSeek (#18150).
// A decoded Responses text kind or ciphertext takes precedence.
export function createDeepseekResponsesReasoningReplayMiddleware(
  providerOptionsKey = 'openai'
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }) => {
      if (!Array.isArray(params.prompt)) return params
      return {
        ...params,
        prompt: params.prompt.map((message) => {
          if (message.role !== 'assistant') return message
          return {
            ...message,
            content: message.content.map((part) => {
              if (part.type !== 'reasoning') return part
              const options = part.providerOptions?.[providerOptionsKey]
              const fallback = providerOptionsKey !== 'openai' ? part.providerOptions?.openai : undefined
              const existing = options ?? fallback
              if (existing?.rawReasoningContent != null || existing?.reasoningEncryptedContent != null) {
                if (options !== undefined || fallback === undefined) return part
                return {
                  ...part,
                  providerOptions: {
                    ...part.providerOptions,
                    [providerOptionsKey]: { ...fallback }
                  }
                }
              }
              return {
                ...part,
                providerOptions: {
                  ...part.providerOptions,
                  [providerOptionsKey]: { ...existing, rawReasoningContent: true }
                }
              }
            })
          }
        })
      }
    }
  }
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) return i
  }
  return -1
}

export function createDeepseekResponsesToolOrderMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }) => {
      const providerToolNames = new Set(
        params.tools?.filter((tool) => tool.type === 'provider').map((tool) => tool.name)
      )
      const prompt = params.prompt.map((message, index) => {
        const next = params.prompt[index + 1]
        if (message.role !== 'assistant' || next?.role !== 'tool') return message

        const lastText = findLastIndex(message.content, (part) => part.type === 'text' && part.text.length > 0)
        if (lastText <= 0) return message

        const beforeText = message.content.slice(0, lastText)
        const resultIds = new Set(
          next.content.flatMap((part) => (part.type === 'tool-result' ? [part.toolCallId] : []))
        )
        const calls = new Set(
          beforeText.filter(
            (part) =>
              part.type === 'tool-call' &&
              !part.providerExecuted &&
              !providerToolNames.has(part.toolName) &&
              part.providerOptions?.openai?.async !== true &&
              resultIds.has(part.toolCallId)
          )
        )
        if (calls.size === 0) return message

        // DeepSeek requires results before the next message item. Keep same-step
        // narration before the call group so it still precedes the results.
        const content = [
          ...beforeText.filter((part) => !calls.has(part)),
          message.content[lastText],
          ...calls,
          ...message.content.slice(lastText + 1)
        ]
        return { ...message, content }
      })
      return { ...params, prompt }
    }
  }
}
