import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError, type LanguageModelMiddleware } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { hasSignedAnthropicThinking, omitCompactedAnthropicThinking } from '../../../messages/anthropicThinking'
import { isReplayUserMessage } from '../../../replay/routePolicy'
import { getTerminalModelError } from '../../../utils/retryError'

const rejectionPatterns = {
  anthropic:
    /\binvalid signature in (?:the )?thinking block\b|\bthinking block is bound to a different conversation\b/i,
  bedrock:
    /\bthinking\.signature:\s*field required\b|\brequires the signature field in the thinking section of the response but it is missing\b/i
}
type Adapter = keyof typeof rejectionPatterns
const rejectedThinking = new WeakMap<APICallError, Adapter>()

export function observeThinkingRejection(adapter: Adapter): LanguageModelMiddleware {
  async function observe<T>(run: () => PromiseLike<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (
        APICallError.isInstance(error) &&
        error.statusCode === 400 &&
        rejectionPatterns[adapter].test(error.message.replace(/['"`]/g, ''))
      ) {
        rejectedThinking.set(error, adapter)
      }
      throw error
    }
  }
  return {
    specificationVersion: 'v3',
    wrapGenerate: ({ doGenerate }) => observe(doGenerate),
    wrapStream: ({ doStream }) => observe(doStream)
  }
}

function omitUnsignedBedrockThinking(history: LanguageModelV3Prompt) {
  let changed = false
  const cleaned = history.flatMap<LanguageModelV3Prompt[number]>((message) => {
    if (message.role !== 'assistant') return [message]
    const content = message.content.filter((part) => {
      if (part.type !== 'reasoning') return true
      // Converse reads only Bedrock credentials, even when another adapter signed the part.
      const bedrock = part.providerOptions?.bedrock
      return !!bedrock?.signature || !!bedrock?.redactedData
    })
    if (content.length === message.content.length) return [message]
    changed = true
    return content.length ? [{ ...message, content }] : []
  })
  return changed ? cleaned : undefined
}

export const anthropicThinkingRetry: Retryable<LanguageModel> = ({ current }) => {
  if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
  const error = getTerminalModelError(current.error)
  if (!APICallError.isInstance(error)) return
  const adapter = rejectedThinking.get(error)
  if (!adapter) return
  const { prompt, providerOptions } = current.options
  if (adapter === 'anthropic' && providerOptions?.anthropic?.sendReasoning === false) return

  // Keep every tool step in the active turn, including its signed thinking.
  const turnStart = prompt.findLastIndex(isReplayUserMessage)
  if (turnStart <= 0) return
  const history = prompt.slice(0, turnStart)
  if (adapter === 'anthropic' && !history.some(hasSignedAnthropicThinking)) return
  const cleaned = adapter === 'bedrock' ? omitUnsignedBedrockThinking(history) : omitCompactedAnthropicThinking(history)
  if (!cleaned) return

  return {
    model: current.model,
    options: { ...current.options, prompt: [...cleaned, ...prompt.slice(turnStart)] },
    maxAttempts: 2
  }
}
