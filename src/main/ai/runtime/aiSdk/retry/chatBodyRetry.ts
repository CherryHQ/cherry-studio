import { AsyncLocalStorage } from 'node:async_hooks'

import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { definePlugin } from '@cherrystudio/model-runtime/runtime'

import { getTerminalModelError } from '../../../utils/retryError'

const chatRepair = Symbol('chatRepair')
interface ChatRepair {
  useCompletion?: boolean
  disableReasoning?: boolean
}
type ChatProviderOptions = ProviderOptions & { [chatRepair]?: ChatRepair }

interface ChatBodyAttempt extends ChatRepair {
  sentToolReasoning?: boolean
  sentLegacy?: number
  sentCompletion?: number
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

export function applyChatBodyRetry(body: Record<string, unknown>): void {
  const attempt = chatBodyAttempt.getStore()
  if (!attempt) return
  if (attempt.useCompletion && positiveBudget(body.max_tokens)) {
    body.max_completion_tokens ??= body.max_tokens
    delete body.max_tokens
  }
  const effort = body.reasoning_effort
  if (
    typeof effort === 'string' &&
    effort.trim() &&
    effort.trim().toLowerCase() !== 'none' &&
    Array.isArray(body.tools) &&
    body.tools.some((tool) => tool?.type === 'function')
  ) {
    if (attempt.disableReasoning) body.reasoning_effort = 'none'
    else attempt.sentToolReasoning = true
  }
  attempt.sentLegacy = positiveBudget(body.max_tokens) ? body.max_tokens : undefined
  attempt.sentCompletion = positiveBudget(body.max_completion_tokens) ? body.max_completion_tokens : undefined
}

async function observeChatBody<T>(repair: ChatRepair | undefined, run: () => PromiseLike<T>): Promise<T> {
  const attempt: ChatBodyAttempt = { ...repair }
  try {
    return await chatBodyAttempt.run(attempt, run)
  } catch (error) {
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

    const message = readErrorMessage(error).toLowerCase().replace(/['"`]/g, '')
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
      attempt.sentToolReasoning &&
      /\bfunction tools with reasoning_effort are not supported\b/.test(message) &&
      /\bset reasoning_effort to none\b/.test(message)
    ) {
      repair.disableReasoning = true
    } else return

    const providerOptions: ChatProviderOptions = { ...current.options.providerOptions, [chatRepair]: repair }
    return {
      model: current.model,
      options: { ...current.options, providerOptions },
      maxAttempts: maxRetries + 1
    }
  }
}
