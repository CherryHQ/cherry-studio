import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import {
  chatStreamOptionsRetry,
  createChatTokenFieldController,
  createResponsesDeveloperRoleRetry,
  createSingleFlightChatBudgetStore,
  insufficientCreditRetry,
  normalizeRetryAttempts,
  outputTokenRetry,
  planModelTransportRetry,
  resolveApiKeyFallbacks,
  resolveModelRetryPolicy
} from '../retry'

function makeApiError(init: {
  statusCode: number
  message: string
  url?: string
  requestBodyValues?: unknown
  responseBody?: string
  data?: unknown
}) {
  return new APICallError({
    message: init.message,
    url: init.url ?? 'https://api.example.com/v1/chat/completions',
    requestBodyValues: init.requestBodyValues ?? {},
    statusCode: init.statusCode,
    responseBody: init.responseBody,
    data: init.data
  })
}

const dummyModel = {
  specificationVersion: 'v3',
  provider: 'openai.chat',
  modelId: 'gpt-4o',
  supportedUrls: {},
  doGenerate: vi.fn(),
  doStream: vi.fn()
} as any

describe('@cherrystudio/model-runtime/retry', () => {
  it('plans exponential backoff transport retries and respects policy limits', () => {
    expect(normalizeRetryAttempts(0)).toBe(1)
    expect(normalizeRetryAttempts(99)).toBe(10)

    expect(planModelTransportRetry('interrupted', { attempt: 1 })).toEqual({
      delayMs: 2000,
      nextAttempt: 2,
      retryStreak: undefined,
      visibleAttempt: 2
    })
    expect(planModelTransportRetry('interrupted', { attempt: 4 })).toBeUndefined()
    expect(planModelTransportRetry('network-unavailable', { attempt: 1, retryStreak: 1 })).toEqual({
      delayMs: 4000,
      nextAttempt: 1,
      retryStreak: 2,
      visibleAttempt: 3
    })

    const callerPolicy = resolveModelRetryPolicy(
      { enabled: false, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: ['fallback'] },
      { owner: 'caller', maxRetries: 2, handlesTransportRetry: true }
    )
    expect(callerPolicy.retryPolicy.enabled).toBe(true)
    expect(callerPolicy.retryPolicy.fallbackModelIds).toEqual([])
    expect(callerPolicy.shouldRetryError?.(new Error('other'))).toBe(true)
  })

  it('orders fallback API keys round-robin after the serving key', () => {
    const keys = [
      { id: 'k1', isEnabled: true },
      { id: 'k2', isEnabled: false },
      { id: 'k3', isEnabled: true },
      { id: 'k4', isEnabled: true }
    ]
    expect(resolveApiKeyFallbacks(keys, { id: 'k3' }).map((k) => k.id)).toEqual(['k4', 'k1'])
    expect(resolveApiKeyFallbacks(keys, { id: 'k3' }, 'override-key')).toEqual([])
  })

  it('switches max_tokens to max_completion_tokens on single-flight retry controller', async () => {
    const store = createSingleFlightChatBudgetStore()
    const controller = createChatTokenFieldController(store)
    const body: Record<string, unknown> = { max_tokens: 2048 }
    const error = makeApiError({
      statusCode: 400,
      message:
        "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
      requestBodyValues: { max_tokens: 2048 }
    })

    const mw = controller.createObserveChatBudgetMiddleware()

    await expect(
      mw.wrapGenerate!({
        doGenerate: async () => {
          controller.applyChatTokenFieldRetry(body)
          throw error
        },
        doStream: vi.fn(),
        params: { prompt: [] },
        model: dummyModel
      })
    ).rejects.toBe(error)

    const retry = await controller.chatTokenFieldRetry(1)({
      current: { type: 'error', model: dummyModel, error, options: { prompt: [] } },
      attempts: []
    })
    expect(retry).toBeDefined()

    const rewrittenBody: Record<string, unknown> = { max_tokens: 2048 }
    await store.run({ useCompletion: true }, async () => {
      controller.applyChatTokenFieldRetry(rewrittenBody)
    })
    expect(rewrittenBody).toEqual({ max_completion_tokens: 2048 })
  })

  it('handles stream_options, output-token ceiling, 402 credit, and developer role retries', async () => {
    const streamOptError = makeApiError({
      statusCode: 400,
      message: 'Unknown parameter: stream_options.include_usage is not supported',
      requestBodyValues: { stream: true, stream_options: { include_usage: true } }
    })
    const streamRetry = await chatStreamOptionsRetry(1)({
      current: { type: 'error', model: dummyModel, error: streamOptError, options: { prompt: [] } },
      attempts: []
    })
    expect(streamRetry?.options.providerOptions?.openai?.includeUsage).toBe(false)

    const maxTokError = makeApiError({
      statusCode: 400,
      message: 'max_tokens value, the valid range of max_tokens is [1, 4096]',
      requestBodyValues: { max_tokens: 8192 }
    })
    const maxTokRetry = await outputTokenRetry(1)({
      current: { type: 'error', model: dummyModel, error: maxTokError, options: { prompt: [], maxOutputTokens: 8192 } },
      attempts: []
    })
    expect(maxTokRetry?.options.maxOutputTokens).toBe(4096)

    const creditError = makeApiError({
      statusCode: 402,
      message: 'You requested up to 8192 tokens, but can only afford 1024 tokens',
      requestBodyValues: { max_tokens: 8192 }
    })
    const creditRetry = await insufficientCreditRetry(1)({
      current: { type: 'error', model: dummyModel, error: creditError, options: { prompt: [], maxOutputTokens: 8192 } },
      attempts: []
    })
    expect(creditRetry?.options.maxOutputTokens).toBe(1024)

    const devRoleError = makeApiError({
      statusCode: 400,
      url: 'https://api.example.com/v1/responses',
      message: 'Unsupported value: developer',
      data: { error: { param: 'input[0].role', message: 'Unsupported value: developer' } },
      requestBodyValues: { input: [{ role: 'developer', content: 'sys' }] }
    })
    const prompt: LanguageModelV3Prompt = [
      { role: 'system', content: 'sys-1' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] }
    ]
    const devRetry = await createResponsesDeveloperRoleRetry()({
      current: { type: 'error', model: dummyModel, error: devRoleError, options: { prompt } },
      attempts: []
    })
    expect(devRetry?.options.providerOptions?.openai?.instructions).toBe('sys-1')
    expect(devRetry?.options.providerOptions?.openai?.systemMessageMode).toBe('remove')
  })
})
