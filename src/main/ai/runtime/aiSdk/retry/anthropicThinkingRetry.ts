import { APICallError, type LanguageModelMiddleware } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { hasSignedAnthropicThinking, omitCompactedAnthropicThinking } from '../../../messages/anthropicThinking'
import { getTerminalModelError } from '../../../utils/retryError'

// Only the compatible Messages adapter can opt in, before a stream has opened.
const rejectedThinking = new WeakSet<APICallError>()

async function observeRejection<T>(run: () => PromiseLike<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (APICallError.isInstance(error) && error.statusCode === 400) {
      const message = error.message.replace(/['"`]/g, '')
      if (
        /\binvalid signature in (?:the )?thinking block\b|\bthinking block is bound to a different conversation\b/i.test(
          message
        )
      ) {
        rejectedThinking.add(error)
      }
    }
    throw error
  }
}

export const observeThinkingRejection: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  wrapGenerate: ({ doGenerate }) => observeRejection(doGenerate),
  wrapStream: ({ doStream }) => observeRejection(doStream)
}

export const anthropicThinkingRetry: Retryable<LanguageModel> = ({ current }) => {
  if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
  const error = getTerminalModelError(current.error)
  if (!APICallError.isInstance(error) || !rejectedThinking.has(error)) return
  const { prompt, providerOptions } = current.options
  if (providerOptions?.anthropic?.sendReasoning === false) return

  // Keep every tool step in the active turn, including its signed thinking.
  const turnStart = prompt.findLastIndex((message) => message.role === 'user')
  if (turnStart <= 0) return
  const history = prompt.slice(0, turnStart)
  if (!history.some(hasSignedAnthropicThinking)) return
  const cleaned = omitCompactedAnthropicThinking(history)

  return {
    model: current.model,
    options: { ...current.options, prompt: [...cleaned, ...prompt.slice(turnStart)] },
    maxAttempts: 2
  }
}
