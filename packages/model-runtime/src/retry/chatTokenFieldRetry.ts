import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { APICallError, type LanguageModelMiddleware } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { getTerminalModelError } from '../errors/retryError'

const useCompletionField = Symbol('useCompletionField')
type ChatProviderOptions = ProviderOptions & { [useCompletionField]?: true }

export interface ChatBudgetAttempt {
  useCompletion?: boolean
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

function positiveBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function createChatTokenFieldController(store: ChatBudgetStore) {
  const failedChatBudgets = new WeakMap<APICallError, ChatBudgetAttempt>()

  function applyChatTokenFieldRetry(body: Record<string, unknown>): void {
    const attempt = store.getStore()
    if (!attempt) return
    if (attempt.useCompletion && positiveBudget(body.max_tokens)) {
      body.max_completion_tokens ??= body.max_tokens
      delete body.max_tokens
    }
    attempt.sentLegacy = positiveBudget(body.max_tokens) ? body.max_tokens : undefined
    attempt.sentCompletion = positiveBudget(body.max_completion_tokens) ? body.max_completion_tokens : undefined
  }

  async function observeChatBudget<T>(useCompletion: boolean | undefined, run: () => PromiseLike<T>): Promise<T> {
    const attempt: ChatBudgetAttempt = { useCompletion }
    try {
      return await store.run(attempt, run)
    } catch (error) {
      if (APICallError.isInstance(error) && error.statusCode === 400) failedChatBudgets.set(error, attempt)
      throw error
    }
  }

  function createObserveChatBudgetMiddleware(): LanguageModelMiddleware {
    return {
      specificationVersion: 'v3',
      wrapGenerate: ({ params, model, doGenerate }) => {
        const { [useCompletionField]: useCompletion, ...providerOptions }: ChatProviderOptions =
          params.providerOptions ?? {}
        return observeChatBudget(useCompletion, () =>
          useCompletion ? model.doGenerate({ ...params, providerOptions }) : doGenerate()
        )
      },
      wrapStream: ({ params, model, doStream }) => {
        const { [useCompletionField]: useCompletion, ...providerOptions }: ChatProviderOptions =
          params.providerOptions ?? {}
        return observeChatBudget(useCompletion, () =>
          useCompletion ? model.doStream({ ...params, providerOptions }) : doStream()
        )
      }
    }
  }

  function chatTokenFieldRetry(maxRetries: number): Retryable<LanguageModel> {
    return ({ current }) => {
      if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
      const error = getTerminalModelError(current.error)
      if (!APICallError.isInstance(error) || error.statusCode !== 400) return
      const attempt = failedChatBudgets.get(error)
      if (!attempt?.sentLegacy || attempt.useCompletion) return

      const message = error.message.toLowerCase().replace(/['"`]/g, '')
      const requiresCompletion = /\bmax_tokens\b/.test(message) && /\buse max_completion_tokens instead\b/.test(message)
      const rejectsBoth = /\bmax_tokens and max_completion_tokens at the same time is not supported\b/.test(message)
      if (!requiresCompletion && !(rejectsBoth && attempt.sentCompletion !== undefined)) return

      const providerOptions: ChatProviderOptions = { ...current.options.providerOptions, [useCompletionField]: true }
      return {
        model: current.model,
        options: { ...current.options, providerOptions },
        maxAttempts: maxRetries + 1
      }
    }
  }

  return {
    applyChatTokenFieldRetry,
    createObserveChatBudgetMiddleware,
    chatTokenFieldRetry
  }
}
