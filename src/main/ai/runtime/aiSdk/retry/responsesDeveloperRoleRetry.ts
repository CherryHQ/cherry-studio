import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'
import { isPlainObject } from 'es-toolkit'

import { CLAUDE_CODE_RUNTIME_CONTEXT_PREFIX } from '../../../steerReminder'
import { getTerminalModelError } from '../../../utils/retryError'

const ROLE_REJECTION =
  /\b(?:(?:unsupported|invalid|unknown) (?:message )?role\s*:?\s*developer|(?:role\s*:?\s*developer|developer role) (?:is )?(?:unsupported|not supported|not allowed))\b/i
const ENUM_ROLE_REJECTION = /\bdeveloper\s+is\s+not\s+one\s+of\b[^.\n]*\bsystem\b/i
const VARIANT_ROLE_REJECTION =
  /\b(?:(?:(?:messages|input)(?:\[\d+\]|\.\d+)\.role|role)\s*:\s*unknown\s+variant\s+developer|unknown\s+variant\s+developer\b[^.\n]*\bexpected\s+one\s+of\b[^.\n]*\bsystem)\b/i
const PARAMETER_ROLE_REJECTION =
  /\b(?:(?:unsupported|invalid|unknown) (?:value|variant|role)\s*:?\s*developer|developer\s+is\s+not\s+(?:one\s+of|supported|allowed|valid))\b/i
const INPUT_ROLE_PARAMETER = /^input(?:\[\d+\]|\.\d+)\.role$/
const CHAT_ROLE_PARAMETER = /^messages(?:\[\d+\]|\.\d+)\.role$/

function isDeveloperRoleRejection(error: APICallError, paramPattern: RegExp): boolean {
  const data = isPlainObject(error.data) && isPlainObject(error.data.error) ? error.data.error : undefined
  const message =
    typeof data?.message === 'string'
      ? data.message
      : error.data == null
        ? error.responseBody?.slice(0, 16 * 1024) || error.message
        : error.message
  if (typeof message !== 'string') return false
  const normalized = message.replace(/['"`]/g, '')
  if (
    ROLE_REJECTION.test(normalized) ||
    ENUM_ROLE_REJECTION.test(normalized) ||
    VARIANT_ROLE_REJECTION.test(normalized)
  ) {
    return true
  }
  return typeof data?.param === 'string' && paramPattern.test(data.param) && PARAMETER_ROLE_REJECTION.test(normalized)
}

export interface DeveloperRoleRetryOptions {
  /** Prefix mid-conversation reminders only for authenticated Claude Code sessions. */
  labelClaudeCodeRuntimeContext?: boolean
}

export function developerRoleRetry(maxRetries: number, options?: DeveloperRoleRetryOptions): Retryable<LanguageModel> {
  const labelClaudeCodeRuntimeContext = options?.labelClaudeCodeRuntimeContext === true
  return ({ current }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return

    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error) || (error.statusCode !== 400 && error.statusCode !== 422)) return

    const path = error.url.split('?')[0]
    const body = error.requestBodyValues
    if (!isPlainObject(body)) return

    const { providerOptions } = current.options
    const openai = providerOptions?.openai

    if (path.endsWith('/chat/completions')) {
      if (openai?.systemMessageMode === 'system') return
      if (!Array.isArray(body.messages)) return
      if (!body.messages.some((item) => isPlainObject(item) && item.role === 'developer')) return
      if (!isDeveloperRoleRejection(error, CHAT_ROLE_PARAMETER)) return

      return {
        model: current.model,
        options: {
          ...current.options,
          providerOptions: {
            ...providerOptions,
            openai: { ...openai, systemMessageMode: 'system' }
          }
        },
        maxAttempts: maxRetries + 1
      }
    }

    if (!path.endsWith('/responses')) return
    if (openai?.systemMessageMode === 'remove') return
    if (!Array.isArray(body.input)) return
    if (!body.input.some((item) => isPlainObject(item) && item.role === 'developer')) return
    if (!isDeveloperRoleRejection(error, INPUT_ROLE_PARAMETER)) return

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
              text: (labelClaudeCodeRuntimeContext ? CLAUDE_CODE_RUNTIME_CONTEXT_PREFIX : '') + message.content,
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
      maxAttempts: maxRetries + 1
    }
  }
}

export const responsesDeveloperRoleRetry: Retryable<LanguageModel> = developerRoleRetry(1, {
  labelClaudeCodeRuntimeContext: true
})
