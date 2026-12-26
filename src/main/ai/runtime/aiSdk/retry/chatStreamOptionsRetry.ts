import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'
import { isPlainObject } from 'es-toolkit'

import { getTerminalModelError } from '../../../utils/retryError'

const STREAM_OPTIONS_REJECTIONS = [
  /\b(?:unknown|unrecognized|unsupported|invalid) (?:request )?(?:parameter|field|argument)(?: supplied)?[:\s]+(?:stream_options(?:\.include_usage)?|include_usage)\b/i,
  /\b(?:stream_options(?:\.include_usage)?|include_usage) (?:is )?(?:unsupported|not supported|not allowed)\b/i
]

export function withoutChatStreamUsage(options: ProviderOptions | undefined): ProviderOptions {
  return { ...options, openai: { ...options?.openai, includeUsage: false } }
}

export function chatStreamOptionsRetry(maxRetries: number): Retryable<LanguageModel> {
  return ({ current }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
    if (current.options.providerOptions?.openai?.includeUsage === false) return
    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error) || error.statusCode !== 400) return
    if (!error.url.split('?')[0].endsWith('/chat/completions')) return
    const body = error.requestBodyValues
    if (!isPlainObject(body) || body.stream !== true || !isPlainObject(body.stream_options)) return
    if (body.stream_options.include_usage !== true) return

    const description = error.data == null ? error.responseBody?.slice(0, 16 * 1024) || error.message : error.message
    const message = description.replace(/['"`]/g, '')
    if (!STREAM_OPTIONS_REJECTIONS.some((pattern) => pattern.test(message))) return

    return {
      model: current.model,
      options: { ...current.options, providerOptions: withoutChatStreamUsage(current.options.providerOptions) },
      maxAttempts: maxRetries + 1
    }
  }
}
