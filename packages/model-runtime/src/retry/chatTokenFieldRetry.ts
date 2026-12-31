import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { APICallError, type LanguageModelMiddleware } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { getTerminalModelError } from '../errors/retryError'

const chatRepair = Symbol('chatRepair')

export interface ChatRepair {
  useCompletion?: boolean
  disableReasoning?: boolean
}

type ChatProviderOptions = ProviderOptions & { [chatRepair]?: ChatRepair }

export interface ChatBudgetAttempt extends ChatRepair {
  sentToolReasoning?: boolean
  sentLegacy?: number
  sentCompletion?: number
}

export interface ChatBudgetStore {
  getStore(): ChatBudgetAttempt | undefined
  run<T>(attempt: ChatBudgetAttempt, fn: () => PromiseLike<T>): Promise<T>
}

export function createNoopChatBudgetStore(): ChatBudgetStore {
  return {
    getStore: () => undefined,
    run: async (_attempt, fn) => await fn()
  }
}

export function createSingleFlightChatBudgetStore(): ChatBudgetStore {
  let current: ChatBudgetAttempt | undefined
  return {
    getStore: () => current,
    run: async (attempt, fn) => {
      const previous = current
      current = attempt
      try {
        return await fn()
      } finally {
        current = previous
      }
    }
  }
}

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

export function createChatTokenFieldController(store: ChatBudgetStore) {
  const failedChatBodies = new WeakMap<APICallError, ChatBudgetAttempt>()

  function applyChatBodyRetry(body: Record<string, unknown>): void {
    const attempt = store.getStore()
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
    const attempt: ChatBudgetAttempt = { ...repair }
    try {
      return await store.run(attempt, run)
    } catch (error) {
      if (APICallError.isInstance(error) && error.statusCode === 400) failedChatBodies.set(error, attempt)
      throw error
    }
  }

  function createObserveChatBodyMiddleware(): LanguageModelMiddleware {
    return {
      specificationVersion: 'v3',
      wrapGenerate: ({ params, model, doGenerate }) => {
        const { [chatRepair]: repair, ...providerOptions }: ChatProviderOptions = params.providerOptions ?? {}
        return observeChatBody(repair, () => (repair ? model.doGenerate({ ...params, providerOptions }) : doGenerate()))
      },
      wrapStream: ({ params, model, doStream }) => {
        const { [chatRepair]: repair, ...providerOptions }: ChatProviderOptions = params.providerOptions ?? {}
        return observeChatBody(repair, () => (repair ? model.doStream({ ...params, providerOptions }) : doStream()))
      }
    }
  }

  function chatBodyRetry(maxRetries: number): Retryable<LanguageModel> {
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
      const repair: ChatRepair = { ...previous[chatRepair] }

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
      } else {
        return
      }

      const providerOptions: ChatProviderOptions = { ...current.options.providerOptions, [chatRepair]: repair }
      return {
        model: current.model,
        options: { ...current.options, providerOptions },
        maxAttempts: maxRetries + 1
      }
    }
  }

  return {
    applyChatTokenFieldRetry: applyChatBodyRetry,
    applyChatBodyRetry,
    createObserveChatBudgetMiddleware: createObserveChatBodyMiddleware,
    createObserveChatBodyMiddleware,
    chatTokenFieldRetry: chatBodyRetry,
    chatBodyRetry
  }
}

export const createChatBodyRetryController = createChatTokenFieldController
