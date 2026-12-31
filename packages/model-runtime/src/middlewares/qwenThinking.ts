import type { SharedV3ProviderOptions } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

/**
 * Controls thinking mode for Qwen models on providers without `enable_thinking` by appending
 * ` /think` or ` /no_think` to user text parts.
 */
export function createQwenThinkingMiddleware(enableThinking: boolean): LanguageModelMiddleware {
  const suffix = enableThinking ? ' /think' : ' /no_think'

  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }) => {
      const transformedParams = { ...params }
      if (transformedParams.prompt && Array.isArray(transformedParams.prompt)) {
        transformedParams.prompt = transformedParams.prompt.map((message) => {
          if (message.role === 'user' && Array.isArray(message.content)) {
            return {
              ...message,
              content: message.content.map((part) =>
                part.type === 'text' && !part.text.endsWith('/think') && !part.text.endsWith('/no_think')
                  ? { ...part, text: part.text + suffix }
                  : part
              )
            }
          }
          return message
        })
      }

      return transformedParams
    }
  }
}

export function applyQwenEnableThinkingProviderOptions(
  providerOptions: SharedV3ProviderOptions | undefined,
  providerOptionsKey: string,
  enabled: boolean
): SharedV3ProviderOptions {
  const next = { ...providerOptions }
  next[providerOptionsKey] = { ...next[providerOptionsKey], enable_thinking: enabled }
  return next
}

export function createQwenEnableThinkingMiddleware(
  providerOptionsKey: string,
  enabled: boolean
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => ({
      ...params,
      providerOptions: applyQwenEnableThinkingProviderOptions(params.providerOptions, providerOptionsKey, enabled)
    })
  }
}
