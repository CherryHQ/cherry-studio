import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { getTerminalModelError } from '../errors/retryError'
import { isPlainObject } from './utils'

const ROLE_REJECTION =
  /\b(?:(?:unsupported|invalid|unknown)\s+(?:message\s+)?role\s*:?\s*developer|do(?:es)?\s+not\s+support\s+(?:message\s+)?role\s*:?\s*developer|(?:messages|input)(?:\[\d+\]|\.\d+)?\.role\s+do(?:es)?\s+not\s+support\s+developer|(?:role\s*:?\s*developer|developer\s+role)(?:\s+in\s+(?:(?:messages|input)(?:\[\d+\]|\.\d+)?\.)?role)?\s+(?:is\s+)?(?:unsupported|not supported|not allowed))\b/i
const ENUM_ROLE_REJECTION = /\bdeveloper\s+is\s+not\s+one\s+of\b[^.\n]*\bsystem\b/i
const VARIANT_ROLE_REJECTION =
  /\b(?:(?:(?:messages|input)(?:\[\d+\]|\.\d+)\.role|role)\s*:\s*unknown\s+variant\s+developer|unknown\s+variant\s+developer\b[^.\n]*\bexpected\s+one\s+of\b[^.\n]*\bsystem)\b/i
const PARAMETER_ROLE_REJECTION =
  /\b(?:(?:unsupported|invalid|unknown)\s+(?:value|variant|role)\s*:?\s*developer|developer\s+is\s+not\s+(?:one\s+of|supported|allowed|valid)|do(?:es)?\s+not\s+support\s+developer)\b/i
const INPUT_ROLE_PARAMETER = /^input(?:\[\d+\]|\.\d+)\.role$/
const CHAT_ROLE_PARAMETER = /^messages(?:\[\d+\]|\.\d+)\.role$/

function isRoleLoc(loc: unknown[], field: 'messages' | 'input'): boolean {
  if (loc.length < 3 || loc.at(-1) !== 'role') return false
  const index = loc.at(-2)
  const validIndex =
    (typeof index === 'number' && Number.isInteger(index) && index >= 0) ||
    (typeof index === 'string' && /^\d+$/.test(index))
  return validIndex && loc.at(-3) === field
}

function extractValidationDetails(payload: unknown): unknown[] {
  if (!isPlainObject(payload)) return []
  const errorDetails = isPlainObject(payload.error) && Array.isArray(payload.error.details) ? payload.error.details : []
  const rootDetail = Array.isArray(payload.detail) ? payload.detail : []
  return [...errorDetails, ...rootDetail]
}

function hasStructuredDeveloperRoleDetail(error: APICallError, field: 'messages' | 'input'): boolean {
  const details = extractValidationDetails(error.data)
  if (
    details.length === 0 &&
    typeof error.responseBody === 'string' &&
    error.responseBody.length <= 64 * 1024 &&
    error.responseBody.includes('developer')
  ) {
    try {
      details.push(...extractValidationDetails(JSON.parse(error.responseBody)))
    } catch {
      // Ignore non-JSON response bodies.
    }
  }
  return details.some(
    (item) => isPlainObject(item) && item.input === 'developer' && Array.isArray(item.loc) && isRoleLoc(item.loc, field)
  )
}

function isDeveloperRoleRejection(error: APICallError, field: 'messages' | 'input'): boolean {
  const paramPattern = field === 'messages' ? CHAT_ROLE_PARAMETER : INPUT_ROLE_PARAMETER
  const data = isPlainObject(error.data) && isPlainObject(error.data.error) ? error.data.error : undefined
  const message =
    typeof data?.message === 'string'
      ? data.message
      : error.data == null
        ? error.responseBody?.slice(0, 16 * 1024) || error.message
        : error.message
  if (typeof message === 'string') {
    const normalized = message.replace(/['"`]/g, '')
    if (
      ROLE_REJECTION.test(normalized) ||
      ENUM_ROLE_REJECTION.test(normalized) ||
      VARIANT_ROLE_REJECTION.test(normalized)
    ) {
      return true
    }
    if (typeof data?.param === 'string' && paramPattern.test(data.param) && PARAMETER_ROLE_REJECTION.test(normalized)) {
      return true
    }
  }
  return hasStructuredDeveloperRoleDetail(error, field)
}

export interface DeveloperRoleRetryOptions {
  /** Prefix mid-conversation reminders only for authenticated Claude Code sessions. */
  labelClaudeCodeRuntimeContext?: boolean
  runtimeContextPrefix?: string
}

export function developerRoleRetry(maxRetries: number, options?: DeveloperRoleRetryOptions): Retryable<LanguageModel> {
  const labelClaudeCodeRuntimeContext = options?.labelClaudeCodeRuntimeContext === true
  const runtimeContextPrefix = options?.runtimeContextPrefix ?? 'Context from Claude Code runtime:\n'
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
      if (!isDeveloperRoleRejection(error, 'messages')) return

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
    if (!isDeveloperRoleRejection(error, 'input')) return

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
              text: (labelClaudeCodeRuntimeContext ? runtimeContextPrefix : '') + message.content,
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

export function createResponsesDeveloperRoleRetry(
  runtimeContextPrefix = 'Context from Claude Code runtime:\n'
): Retryable<LanguageModel> {
  return developerRoleRetry(1, { labelClaudeCodeRuntimeContext: true, runtimeContextPrefix })
}

export const responsesDeveloperRoleRetry: Retryable<LanguageModel> = createResponsesDeveloperRoleRetry()
