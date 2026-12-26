import { AsyncLocalStorage } from 'node:async_hooks'

import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { definePlugin } from '@cherrystudio/ai-core'
import { isChatToolsReasoningEffortConflict } from '@shared/ai/providerError'

import { getTerminalModelError } from '../../../utils/retryError'

const chatRepair = Symbol('chatRepair')
interface ChatRepair {
  useCompletion?: boolean
  disableReasoning?: boolean
  originalToolReasoningError?: APICallError
}
type ChatProviderOptions = ProviderOptions & { [chatRepair]?: ChatRepair }

interface ChatBodyAttempt extends ChatRepair {
  sentToolReasoning?: boolean
  sentToolDefaultReasoning?: boolean
  sentLegacy?: number
  sentCompletion?: number
}

export interface ChatBodyRetryResult {
  modified: boolean
  disabledReasoning: boolean
}

const chatBodyAttempt = new AsyncLocalStorage<ChatBodyAttempt>()
const failedChatBodies = new WeakMap<APICallError, ChatBodyAttempt>()

const MAX_ERROR_LENGTH = 16 * 1024

function positiveBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function readErrorMessage(error: APICallError): string {
  if (error.data != null) return error.message
  const raw = error.responseBody?.slice(0, MAX_ERROR_LENGTH)
  if (!raw) return error.message
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      const nested =
        record.error && typeof record.error === 'object' && !Array.isArray(record.error)
          ? (record.error as Record<string, unknown>)
          : undefined
      const text =
        (typeof nested?.message === 'string' && nested.message) ||
        (typeof record.message === 'string' && record.message) ||
        (typeof record.detail === 'string' && record.detail)
      if (text) return text
    }
  } catch {
    // Non-JSON 400 body: fall back to raw text.
  }
  return raw
}

export function applyChatBodyRetry(body: Record<string, unknown>): ChatBodyRetryResult {
  const attempt = chatBodyAttempt.getStore()
  if (!attempt) return { modified: false, disabledReasoning: false }
  let modified = false
  let disabledReasoning = false
  if (attempt.useCompletion && positiveBudget(body.max_tokens)) {
    body.max_completion_tokens ??= body.max_tokens
    delete body.max_tokens
    modified = true
  }
  const hasFunctionTools = Array.isArray(body.tools) && body.tools.some((tool) => tool?.type === 'function')
  const effort = body.reasoning_effort
  const normalizedEffort = typeof effort === 'string' ? effort.trim().toLowerCase() : undefined
  if (hasFunctionTools && normalizedEffort !== 'none') {
    if (effort === undefined) {
      if (attempt.disableReasoning) {
        body.reasoning_effort = 'none'
        modified = true
        disabledReasoning = true
      } else {
        attempt.sentToolDefaultReasoning = true
      }
    } else if (typeof effort === 'string' && effort.trim()) {
      if (attempt.disableReasoning) {
        body.reasoning_effort = 'none'
        modified = true
        disabledReasoning = true
      } else {
        attempt.sentToolReasoning = true
      }
    }
  }
  attempt.sentLegacy = positiveBudget(body.max_tokens) ? body.max_tokens : undefined
  attempt.sentCompletion = positiveBudget(body.max_completion_tokens) ? body.max_completion_tokens : undefined
  return { modified, disabledReasoning }
}

async function observeChatBody<T>(repair: ChatRepair | undefined, run: () => PromiseLike<T>): Promise<T> {
  const attempt: ChatBodyAttempt = { ...repair }
  try {
    return await chatBodyAttempt.run(attempt, run)
  } catch (error) {
    if (
      repair?.disableReasoning &&
      repair.originalToolReasoningError &&
      APICallError.isInstance(error) &&
      (error.statusCode === 400 || error.statusCode === 422)
    ) {
      // Remove the original error so ai-retry cannot match it again and loop.
      failedChatBodies.delete(repair.originalToolReasoningError)
      throw repair.originalToolReasoningError
    }
    if (APICallError.isInstance(error) && error.statusCode === 400) failedChatBodies.set(error, attempt)
    throw error
  }
}

export const observeChatBodyPlugin = definePlugin({
  name: 'observe-chat-body',
  configureContext: (context) => {
    context.middlewares ??= []
    context.middlewares.push({
      specificationVersion: 'v3',
      wrapGenerate: ({ params, model, doGenerate }) => {
        const { [chatRepair]: repair, ...providerOptions }: ChatProviderOptions = params.providerOptions ?? {}
        return observeChatBody(repair, () => (repair ? model.doGenerate({ ...params, providerOptions }) : doGenerate()))
      },
      wrapStream: ({ params, model, doStream }) => {
        const { [chatRepair]: repair, ...providerOptions }: ChatProviderOptions = params.providerOptions ?? {}
        return observeChatBody(repair, () => (repair ? model.doStream({ ...params, providerOptions }) : doStream()))
      }
    })
  }
})

export function chatBodyRetry(maxRetries: number): Retryable<LanguageModel> {
  return ({ current }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error) || error.statusCode !== 400) return
    const attempt = failedChatBodies.get(error)
    if (!attempt) return

    const rawMessage = readErrorMessage(error)
    const message = rawMessage.toLowerCase().replace(/['"`]/g, '')
    const requiresCompletion = /\bmax_tokens\b/.test(message) && /\buse max_completion_tokens instead\b/.test(message)
    const rejectsBoth = /\bmax_tokens and max_completion_tokens at the same time is not supported\b/.test(message)
    const previous: ChatProviderOptions = current.options.providerOptions ?? {}
    const repair = { ...previous[chatRepair] }
    if (
      attempt.sentLegacy &&
      !attempt.useCompletion &&
      (requiresCompletion || (rejectsBoth && attempt.sentCompletion !== undefined))
    ) {
      repair.useCompletion = true
    } else if (
      (attempt.sentToolReasoning || attempt.sentToolDefaultReasoning) &&
      !attempt.disableReasoning &&
      !repair.disableReasoning &&
      isChatToolsReasoningEffortConflict(rawMessage)
    ) {
      repair.disableReasoning = true
      repair.originalToolReasoningError = error
    } else return

    const providerOptions: ChatProviderOptions = { ...current.options.providerOptions, [chatRepair]: repair }
    return {
      model: current.model,
      options: { ...current.options, providerOptions },
      maxAttempts: maxRetries + 1
    }
  }
}
