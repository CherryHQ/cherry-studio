import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { getTerminalModelError } from '../errors/retryError'
import { isPlainObject } from './utils'

const ROLE_REJECTION =
  /\b(?:(?:unsupported|invalid|unknown) (?:message )?role\s*:?\s*developer|(?:role\s*:?\s*developer|developer role) (?:is )?(?:unsupported|not supported|not allowed))\b/i
const INPUT_ROLE_PARAMETER = /^input(?:\[\d+\]|\.\d+)\.role$/

export function createResponsesDeveloperRoleRetry(
  runtimeContextPrefix = 'Context from Claude Code runtime:\n'
): Retryable<LanguageModel> {
  return ({ current }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
    const { providerOptions } = current.options
    const openai = providerOptions?.openai
    if (openai?.systemMessageMode === 'remove') return

    const error = getTerminalModelError(current.error)
    if (
      !APICallError.isInstance(error) ||
      error.statusCode !== 400 ||
      !error.url.split('?')[0].endsWith('/responses')
    ) {
      return
    }

    const body = error.requestBodyValues
    if (!isPlainObject(body) || !Array.isArray(body.input)) return
    if (!body.input.some((item) => isPlainObject(item) && item.role === 'developer')) return

    const data = isPlainObject(error.data) && isPlainObject(error.data.error) ? error.data.error : undefined
    const message = data?.message ?? error.message
    if (typeof message !== 'string') return
    const normalized = message.replace(/['"`]/g, '')
    const rejectsInputRole =
      typeof data?.param === 'string' &&
      INPUT_ROLE_PARAMETER.test(data.param) &&
      /\b(?:unsupported|invalid) value\s*:\s*developer\b/i.test(normalized)
    if (!rejectsInputRole && !ROLE_REJECTION.test(normalized)) return

    const instructions = typeof openai?.instructions === 'string' ? [openai.instructions] : []
    const prompt: LanguageModelV3Prompt = []
    let started = false
    for (const message of current.options.prompt) {
      started ||= message.role === 'assistant' || message.role === 'tool'
      if (message.role !== 'system' || !message.content) {
        prompt.push(message)
      } else if (started) {
        prompt.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: runtimeContextPrefix + message.content,
              providerOptions: message.providerOptions
            }
          ]
        })
      } else {
        instructions.push(message.content)
      }
    }

    return {
      model: current.model,
      options: {
        ...current.options,
        prompt,
        providerOptions: {
          ...providerOptions,
          openai: { ...openai, instructions: instructions.join('\n\n'), systemMessageMode: 'remove' }
        }
      },
      maxAttempts: 2
    }
  }
}

export const responsesDeveloperRoleRetry: Retryable<LanguageModel> = createResponsesDeveloperRoleRetry()
