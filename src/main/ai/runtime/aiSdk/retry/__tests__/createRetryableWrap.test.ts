import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, generateText, type ModelMessage, wrapLanguageModel } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { resolveLanguageModel } from '@cherrystudio/ai-core'
import { providerRegistryService } from '@data/services/ProviderRegistryService'

import { routeToolResultMedia } from '../../../../messages/messageCapabilities'
import { createCustomParamsFetch } from '../../params/customParamsFetch'
import { providerErrorBoundaryMiddleware } from '../../params/features/providerErrorBoundary'
import { applyChatTokenFieldRetry, observeChatBudgetPlugin } from '../chatTokenFieldRetry'
import type { FallbackResolver, RetryFallback } from '../createRetryableWrap'
import type { RetryPolicy } from '../retryPolicy'

const { bufferedActivityIntervalMs, createRetryableWrap } = await import('../createRetryableWrap')

function makeApiError(statusCode: number): APICallError {
  return new APICallError({
    message: `http ${statusCode}`,
    url: 'https://api.test/v1',
    requestBodyValues: {},
    statusCode,
    isRetryable: statusCode === 429 || statusCode === 503 || statusCode === 529
  })
}

const okResult = {
  content: [{ type: 'text' as const, text: 'ok' }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  warnings: []
}

function makeFakeLanguageModel(
  modelId: string,
  doGenerate: ReturnType<typeof vi.fn>,
  doStream = vi.fn()
): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'test',
    modelId,
    supportedUrls: {},
    doGenerate,
    doStream
  } as unknown as LanguageModelV3
}

function streamResult(parts: unknown[]) {
  return {
    stream: new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part)
        controller.close()
      }
    })
  }
}

async function collectStream(stream: ReadableStream<unknown>): Promise<unknown[]> {
  const values: unknown[] = []
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) return values
    values.push(value)
  }
}

/** A lazy fallback resolver that resolves immediately to a pre-built fallback. */
function fallbackOf(model: LanguageModelV3, options?: RetryFallback['options']): FallbackResolver {
  return () => Promise.resolve({ model, options })
}

function policy(overrides: Partial<RetryPolicy> = {}): RetryPolicy {
  return {
    enabled: true,
    maxAttempts: 2,
    backoffEnabled: false,
    fallbackModelIds: [],
    ...overrides
  }
}

function budgetError(message: string, body: unknown, statusCode = 400, responseBody?: string) {
  return new APICallError({ message, url: 'https://api.test/v1', requestBodyValues: body, statusCode, responseBody })
}

describe('createRetryableWrap', () => {
  it('reports a terminal provider failure without starting retry status', async () => {
    const rejection = makeApiError(400)
    const onRetryEvent = vi.fn()
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy(),
      diagnosticContext: { messageId: 'terminal-rejection' },
      onRetryEvent
    })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn().mockRejectedValue(rejection)))

    await expect(model.doGenerate({ prompt: [] })).rejects.toBe(rejection)
    expect(mockMainLoggerService.debug).toHaveBeenCalledWith('model retry attempt failed', {
      messageId: 'terminal-rejection',
      modelId: 'primary',
      attempt: 1,
      statusCode: 400
    })
    expect(onRetryEvent).not.toHaveBeenCalled()
  })

  it('settles live status when a retried stream is cancelled before completion', async () => {
    const events: string[] = []
    const doStream = vi
      .fn()
      .mockRejectedValueOnce(makeApiError(401))
      .mockResolvedValueOnce({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-delta', id: 'text', delta: 'partial' })
          }
        })
      })
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('primary', vi.fn(), doStream))],
      fallbacks: [],
      onRetryEvent: (event) => events.push(event.state),
      retryPolicy: policy({ enabled: false })
    })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn(), doStream))

    const result = await model.doStream({ prompt: [] })
    const reader = result.stream.getReader()
    expect(await reader.read()).toMatchObject({ value: { type: 'text-delta', delta: 'partial' } })
    expect(events).toEqual(['retrying'])
    await reader.cancel()
    expect(events).toEqual(['retrying', 'settled'])
  })

  it('only activates a fallback when the selected model is dispatched', async () => {
    const order: string[] = []
    const primary = makeFakeLanguageModel('primary', vi.fn().mockRejectedValue(makeApiError(400)))
    const fallback = makeFakeLanguageModel(
      'fallback',
      vi.fn(async () => {
        order.push('dispatch')
        throw makeApiError(400)
      })
    )
    const wrap = createRetryableWrap({
      fallbacks: [fallbackOf(fallback)],
      onFallbackActivated: () => order.push('activate'),
      retryPolicy: policy()
    })!

    await expect(wrap(primary).doGenerate({ prompt: [] })).rejects.toThrow()
    expect(order).toEqual(['activate', 'dispatch'])
  })

  it.each([
    ['max_tokens', 'Invalid max_tokens value, the valid range of max_tokens is [1, 4096]', 4096],
    ['max_tokens', 'Range of max_tokens should be [1, 4096]', 4096],
    ['max_tokens', 'max_tokens参数非法：限制数值范围[1,4096]', 4096],
    [
      'max_tokens',
      'max_tokens specified in the request are not valid: integer above maximum value, expected a value <= 4096, but got 8192 instead.',
      4096
    ],
    [
      'max_completion_tokens',
      'max_completion_tokens=8192 cannot be greater than max_model_len=max_total_tokens=4096',
      4096
    ],
    ['max_completion_tokens', 'max_completion_tokens is limited to 4096', 4096],
    ['max_output_tokens', "Field 'max_output_tokens' must be at most 4096", 4096],
    [
      'gemini',
      'Unable to submit request because it has a maxOutputTokens value of 8192 but the supported range is from 1 (inclusive) to 4096 (exclusive).',
      4095
    ]
  ])('recovers %s from the provider ceiling in %s', async (field, message, ceiling) => {
    const budgets: (number | undefined)[] = []
    const model = makeFakeLanguageModel(
      'primary',
      vi.fn(async ({ maxOutputTokens }: LanguageModelV3CallOptions) => {
        budgets.push(maxOutputTokens)
        if (maxOutputTokens !== ceiling) {
          const body = field === 'gemini' ? { generationConfig: { maxOutputTokens } } : { [field]: maxOutputTokens }
          throw budgetError(message, body)
        }
        return okResult
      })
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    await expect(wrap(model).doGenerate({ prompt: [], maxOutputTokens: 8192 })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })
    expect(budgets).toEqual([8192, ceiling])
  })

  it.each([
    ['https://api.deepseek.com', true],
    ['https://relay.example', false]
  ])('caps the rejected DeepSeek u32 budget only on the official endpoint (%s)', async (baseURL, shouldRetry) => {
    const budgets: unknown[] = []
    const rejectedBudget = 9_999_998_385_071
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      budgets.push(body.max_tokens)
      if (body.max_tokens > 393_216) {
        return new Response(
          'Failed to deserialize the JSON body into the target type: max_tokens: invalid value: integer `9999998385071`, expected u32',
          { status: 422 }
        )
      }
      const chunk = {
        id: 'completion',
        created: 0,
        model: 'deepseek-flash',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Recovered' }, finish_reason: 'stop' }]
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' }
      })
    }
    const model = createOpenAI({ apiKey: 'fixture', baseURL, fetch }).chat('deepseek-flash')
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    const result = wrap(model).doStream({ prompt: [], maxOutputTokens: rejectedBudget })
    if (shouldRetry) {
      expect(await collectStream((await result).stream)).toContainEqual(
        expect.objectContaining({ type: 'text-delta', delta: 'Recovered' })
      )
      expect(budgets).toEqual([rejectedBudget, 393_216])
    } else {
      await expect(result).rejects.toMatchObject({ statusCode: 422 })
      expect(budgets).toEqual([rejectedBudget])
    }
  })

  it('uses the current DeepSeek catalog limit for an SDK budget overflow', async () => {
    const modelId = 'deepseek-flash'
    const preset = providerRegistryService.findPresetModel(modelId)
    if (!preset) throw new Error('Expected the DeepSeek Flash catalog entry')
    const ceiling = 200_000
    const catalog = vi
      .spyOn(providerRegistryService, 'findPresetModel')
      .mockReturnValue({ ...preset, maxOutputTokens: ceiling })
    const originalBudget = 9_999_998_385_071
    const budgets: unknown[] = []
    const model = createOpenAI({
      apiKey: 'fixture',
      baseURL: 'https://api.deepseek.com/v1',
      fetch: async (_url, init) => {
        const { max_tokens } = JSON.parse(String(init?.body))
        budgets.push(max_tokens)
        if (max_tokens > ceiling) {
          return new Response('max_tokens: invalid value: integer `9999998385071`, expected u32', { status: 422 })
        }
        return Response.json({
          id: 'completion',
          created: 0,
          model: modelId,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered' }, finish_reason: 'stop' }]
        })
      }
    }).chat(modelId)
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    try {
      await expect(wrap(model).doGenerate({ prompt: [], maxOutputTokens: originalBudget })).resolves.toMatchObject({
        content: [{ type: 'text', text: 'Recovered' }]
      })
      expect(budgets).toEqual([originalBudget, ceiling])
    } finally {
      catalog.mockRestore()
    }
  })

  it('decreases the budget on each explicit overflow and preserves the last provider error on exhaustion', async () => {
    const budgets: (number | undefined)[] = []
    const model = makeFakeLanguageModel(
      'primary',
      vi.fn(async ({ maxOutputTokens }: LanguageModelV3CallOptions) => {
        budgets.push(maxOutputTokens)
        throw budgetError(
          'Param Incorrect',
          { max_completion_tokens: maxOutputTokens },
          422,
          JSON.stringify({
            error: { param: 'max_completion_tokens is too large' },
            request_id: String(maxOutputTokens)
          })
        )
      })
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    await expect(wrap(model).doGenerate({ prompt: [], maxOutputTokens: 8192 })).rejects.toMatchObject({
      lastError: { statusCode: 422, responseBody: expect.stringContaining('"request_id":"1024"') }
    })
    expect(budgets).toEqual([8192, 4096, 2048, 1024])
  })

  it.each([
    ['max_tokens is not supported; use max_completion_tokens instead', { max_tokens: 8192 }],
    ['max_tokens value is outside the valid range', { max_tokens: 8192 }],
    ['Invalid max_tokens value, the valid range of max_tokens is [1, 8192]', { max_tokens: 8192 }],
    ['Conversation exceeds the context window', { max_tokens: 8192 }],
    ['max_tokens must be at most 4096', { max_tokens: 16384 }],
    ['max_tokens must be at most 4096', { max_tokens: 13192, thinking: { budget_tokens: 5000 } }]
  ])('preserves a rejection that cannot be recovered by lowering the SDK budget: %s', async (message, body) => {
    const failure = budgetError(message, body)
    const generate = vi.fn().mockRejectedValue(failure)
    const model = makeFakeLanguageModel('primary', generate)
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    // The reasoning case reports a lower ceiling than its thinking allocation.
    await expect(wrap(model).doGenerate({ prompt: [], maxOutputTokens: 8192 })).rejects.toBe(failure)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('keeps the lowered budget across a subsequent transient failure', async () => {
    const budgets: (number | undefined)[] = []
    const model = makeFakeLanguageModel(
      'primary',
      vi.fn(async ({ maxOutputTokens }: LanguageModelV3CallOptions) => {
        budgets.push(maxOutputTokens)
        if (maxOutputTokens === 8192) throw budgetError('max_tokens must be at most 4096', { max_tokens: 8192 })
        if (budgets.length === 2) {
          throw new APICallError({
            message: 'temporary failure',
            url: 'https://api.test/v1',
            requestBodyValues: {},
            statusCode: 503,
            responseHeaders: { 'retry-after': '0.001' }
          })
        }
        return okResult
      })
    )
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    await expect(wrap(model).doGenerate({ prompt: [], maxOutputTokens: 8192 })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })
    expect(budgets).toEqual([8192, 4096, 4096])
  })

  it.each([503, 400])(
    'uses the effective budget of a lowered stream that emits HTTP %s before content',
    async (status) => {
      const budgets: (number | undefined)[] = []
      const nextBudget = status === 400 ? 2048 : 4096
      const doStream = vi.fn(async ({ maxOutputTokens }: LanguageModelV3CallOptions) => {
        budgets.push(maxOutputTokens)
        if (budgets.length === 1) throw budgetError('max_tokens must be at most 4096', { max_tokens: maxOutputTokens })
        if (budgets.length === 2) {
          const error =
            status === 400
              ? budgetError('max_tokens must be at most 2048', { max_tokens: maxOutputTokens })
              : new APICallError({
                  message: 'temporary failure',
                  url: 'https://api.test/v1',
                  requestBodyValues: { max_tokens: maxOutputTokens },
                  statusCode: 503,
                  responseHeaders: { 'retry-after': '0.001' }
                })
          return streamResult([
            { type: 'stream-start', warnings: [] },
            { type: 'error', error }
          ])
        }
        return streamResult([{ type: 'text-delta', id: 'text', delta: 'ok' }])
      })
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: { ...policy(), maxAttempts: 3 },
        requestRepairRetries: 3
      })!
      const result = await wrap(makeFakeLanguageModel('primary', vi.fn(), doStream)).doStream({
        prompt: [],
        maxOutputTokens: 8192
      })
      expect(await collectStream(result.stream)).toEqual([{ type: 'text-delta', id: 'text', delta: 'ok' }])
      expect(budgets).toEqual([8192, 4096, nextBudget])
    }
  )

  it.each(['adapter option', 'body passthrough'])('does not resend a completion budget set by %s', async (source) => {
    const budgets: number[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      budgets.push(JSON.parse(String(init?.body)).max_completion_tokens)
      return Response.json({ error: { message: 'max_completion_tokens must be at most 4096' } }, { status: 400 })
    }
    const passthrough = source === 'body passthrough'
    const modelFetch = passthrough
      ? createCustomParamsFetch(providerFetch, { max_completion_tokens: 8192 }, true)
      : providerFetch
    const model = createOpenAI({ apiKey: 'fixture', fetch: modelFetch }).chat(passthrough ? 'gpt-4o' : 'o3')
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    await expect(
      wrap(model).doGenerate({
        prompt: [],
        maxOutputTokens: 8192,
        providerOptions: { openai: passthrough ? { max_completion_tokens: 8192 } : { maxCompletionTokens: 8192 } }
      })
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(budgets).toEqual([8192])
  })

  it.each([true, false])('repairs a dual-field rejection only when both fields were sent (%s)', async (bothSent) => {
    const requests: Record<string, unknown>[] = []
    const dualFieldError = "Setting 'max_tokens' and 'max_completion_tokens' at the same time is not supported."
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (!bothSent) delete body.max_tokens
      applyChatTokenFieldRetry(body)
      requests.push(body)
      if (requests.length === 1) return Response.json({ error: { message: dualFieldError } }, { status: 400 })
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const model = await resolveLanguageModel('openai-chat', { apiKey: 'fixture', fetch: providerFetch }, 'gpt-4o', [
      observeChatBudgetPlugin
    ])
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    const result = wrap(model).doGenerate({
      prompt: [],
      maxOutputTokens: 4096,
      providerOptions: { openai: { maxCompletionTokens: 8192 } }
    })
    if (bothSent) {
      await expect(result).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
      expect(requests).toHaveLength(2)
      const { max_tokens: legacy, ...corrected } = requests[0]
      expect(legacy).toBe(4096)
      expect(corrected.max_completion_tokens).toBe(8192)
      expect(requests[1]).toEqual(corrected)
    } else {
      await expect(result).rejects.toMatchObject({ statusCode: 400 })
      expect(requests).toHaveLength(1)
    }
  })

  it('does not dispatch a reduced request after cancellation', async () => {
    const abort = new AbortController()
    const failure = budgetError('max_tokens must be at most 4096', { max_tokens: 8192 })
    const generate = vi.fn(async () => {
      abort.abort()
      throw failure
    })
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    const model = wrap(makeFakeLanguageModel('primary', generate))
    await expect(model.doGenerate({ prompt: [], maxOutputTokens: 8192, abortSignal: abort.signal })).rejects.toBe(
      failure
    )
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it.each(['original', 'missing'])('continues a signed tool result on its %s fallback route', async (origin) => {
    const calls: Array<{ route: string; params: LanguageModelV3CallOptions }> = []
    const record = (route: string) =>
      vi.fn(async (params: LanguageModelV3CallOptions) => {
        calls.push({ route, params })
        return okResult
      })
    const wrap = createRetryableWrap({
      primaryReplayRouteId: 'primary',
      retryPolicy: policy(),
      fallbacks: [
        async () => ({ model: makeFakeLanguageModel('original', record('original')), replayRouteId: 'original' })
      ]
    })!
    const wrapped = wrap(makeFakeLanguageModel('primary', record('primary')))
    const params: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'user', content: [{ type: 'text', text: 'Look up cedar' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'lookup-1',
              toolName: 'lookup',
              input: {},
              providerOptions: { cherry: { replayRouteId: origin }, google: { thoughtSignature: 'tool-signature' } }
            }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'lookup-1',
              toolName: 'lookup',
              output: { type: 'text', value: 'Cedar' }
            }
          ]
        }
      ]
    }
    if (origin === 'missing') {
      await expect(wrapped.doGenerate(params)).rejects.toThrow('tool results were retained')
      expect(calls).toEqual([])
    } else {
      await wrapped.doGenerate(params)
      expect(calls).toEqual([{ route: 'original', params }])
    }
  })

  it('returns undefined when retry is disabled', () => {
    expect(createRetryableWrap({ fallbacks: [], retryPolicy: policy({ enabled: false }) })).toBeUndefined()
  })

  it('switches a plain-reasoning tool continuation only to fallbacks not requiring plain reasoning and keeps opaque blocking lazy', async () => {
    const primary = vi.fn().mockRejectedValue(
      new APICallError({
        message: 'Quota exhausted',
        url: 'https://primary.invalid',
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: {},
        isRetryable: true
      })
    )
    const plainFallback = vi.fn().mockResolvedValue(okResult)
    const anthropicFallback = vi.fn().mockResolvedValue(okResult)
    const wrap = createRetryableWrap({
      primaryReplayRouteId: 'primary-ds',
      primaryRequiresPlainReasoning: true,
      retryPolicy: policy({ maxAttempts: 1 }),
      fallbacks: [
        async () => ({
          model: makeFakeLanguageModel('peer-ds', plainFallback),
          replayRouteId: 'peer-ds',
          requiresPlainReasoning: true
        }),
        async () => ({
          model: makeFakeLanguageModel('anth-fallback', anthropicFallback),
          replayRouteId: 'anth-fallback',
          requiresPlainReasoning: false
        })
      ]
    })!

    const plainParams: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'user', content: [{ type: 'text', text: 'Run echo' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call-plain',
              toolName: 'echo',
              input: {},
              providerOptions: { cherry: { replayRouteId: 'primary-ds', replayBinding: 'plain-reasoning' } }
            }
          ]
        },
        {
          role: 'tool',
          content: [
            { type: 'tool-result', toolCallId: 'call-plain', toolName: 'echo', output: { type: 'text', value: 'ok' } }
          ]
        }
      ]
    }

    await expect(wrap(makeFakeLanguageModel('primary-ds', primary)).doGenerate(plainParams)).resolves.toBe(okResult)
    expect(plainFallback).not.toHaveBeenCalled()
    expect(anthropicFallback).toHaveBeenCalledTimes(1)

    const lazyResolver = vi.fn(async () => ({
      model: makeFakeLanguageModel('anth-fallback', anthropicFallback),
      replayRouteId: 'anth-fallback',
      requiresPlainReasoning: false
    }))
    const opaqueWrap = createRetryableWrap({
      primaryReplayRouteId: 'primary-gemini',
      retryPolicy: policy({ maxAttempts: 1 }),
      fallbacks: [lazyResolver]
    })!
    const opaqueParams: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'user', content: [{ type: 'text', text: 'Run echo' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call-opaque',
              toolName: 'echo',
              input: {},
              providerOptions: { cherry: { replayRouteId: 'primary-gemini', replayBinding: 'opaque-state' } }
            }
          ]
        },
        {
          role: 'tool',
          content: [
            { type: 'tool-result', toolCallId: 'call-opaque', toolName: 'echo', output: { type: 'text', value: 'ok' } }
          ]
        }
      ]
    }
    await expect(opaqueWrap(makeFakeLanguageModel('primary-gemini', primary)).doGenerate(opaqueParams)).rejects.toThrow(
      'Quota exhausted'
    )
    expect(lazyResolver).not.toHaveBeenCalled()
  })

  it('keeps a signed tool continuation on its fallback after relocating the tool image', async () => {
    const primary = vi.fn().mockResolvedValue(okResult)
    const fallback = vi.fn().mockResolvedValue(okResult)
    const wrap = createRetryableWrap({
      primaryReplayRouteId: 'primary',
      retryPolicy: policy(),
      fallbacks: [async () => ({ model: makeFakeLanguageModel('serving', fallback), replayRouteId: 'serving' })]
    })!
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Read the image' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'read-1',
            toolName: 'read',
            input: {},
            providerOptions: { cherry: { replayRouteId: 'serving' }, google: { thoughtSignature: 'original' } }
          }
        ]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'read-1',
            toolName: 'read',
            output: { type: 'content', value: [{ type: 'image-data', data: 'AQID', mediaType: 'image/png' }] }
          }
        ]
      }
    ]
    const result = await generateText({
      model: wrap(makeFakeLanguageModel('primary', primary)),
      messages: routeToolResultMedia(
        messages,
        { image: true, audio: false, video: false },
        { image: false, audio: false, video: false }
      ),
      maxRetries: 0
    })
    expect(result.text).toBe('ok')
    expect(primary).not.toHaveBeenCalled()
    expect(fallback.mock.calls[0][0].prompt).toMatchObject([
      { role: 'user' },
      {
        role: 'assistant',
        content: [{ toolCallId: 'read-1', providerOptions: { google: { thoughtSignature: 'original' } } }]
      },
      { role: 'tool', content: [{ toolCallId: 'read-1' }] },
      { role: 'user', content: [{ type: 'text' }, { type: 'file', mediaType: 'image/png' }] }
    ])
  })

  it('falls back to the first fallback when the primary fails non-retryably', async () => {
    const fallbackGenerate = vi.fn().mockResolvedValue(okResult)
    const wrap = createRetryableWrap({
      fallbacks: [fallbackOf(makeFakeLanguageModel('claude-x', fallbackGenerate))],
      retryPolicy: policy()
    })
    expect(wrap).toBeDefined()

    const primaryGenerate = vi.fn().mockRejectedValue(makeApiError(401))
    const wrapped = wrap!(makeFakeLanguageModel('gpt-4', primaryGenerate))
    const result = await wrapped.doGenerate({ prompt: [] })

    expect(primaryGenerate).toHaveBeenCalledTimes(1)
    expect(fallbackGenerate).toHaveBeenCalledTimes(1)
    expect(result.content).toEqual(okResult.content)
  })

  it('notifies the caller when a fallback is activated', async () => {
    const repairToolCall = vi.fn()
    const onFallbackActivated = vi.fn()
    const fallback = makeFakeLanguageModel('claude-x', vi.fn().mockResolvedValue(okResult))
    const wrap = createRetryableWrap({
      fallbacks: [() => Promise.resolve({ model: fallback, repairToolCall })],
      onFallbackActivated,
      retryPolicy: policy()
    })

    await wrap!(makeFakeLanguageModel('gpt-4', vi.fn().mockRejectedValue(makeApiError(401)))).doGenerate({
      prompt: []
    })

    expect(onFallbackActivated).toHaveBeenCalledOnce()
    expect(onFallbackActivated).toHaveBeenCalledWith(expect.objectContaining({ model: fallback, repairToolCall }))
  })

  it('reactivates the primary before the next model operation', async () => {
    const activations: string[] = []
    const primaryGenerate = vi.fn().mockRejectedValueOnce(makeApiError(401)).mockResolvedValueOnce(okResult)
    const wrap = createRetryableWrap({
      fallbacks: [
        () =>
          Promise.resolve({
            model: makeFakeLanguageModel('claude-x', vi.fn().mockResolvedValue(okResult))
          })
      ],
      onPrimaryActivated: () => activations.push('primary'),
      onFallbackActivated: () => activations.push('fallback'),
      retryPolicy: policy()
    })
    const wrapped = wrap!(makeFakeLanguageModel('gpt-4', primaryGenerate))

    await wrapped.doGenerate({ prompt: [] })
    await wrapped.doGenerate({ prompt: [] })

    expect(activations).toEqual(['primary', 'fallback', 'primary'])
  })

  it('resolves fallbacks lazily — never invoked on the happy path', async () => {
    const resolve = vi.fn(fallbackOf(makeFakeLanguageModel('claude-x', vi.fn().mockResolvedValue(okResult))))
    const wrap = createRetryableWrap({ fallbacks: [resolve], retryPolicy: policy() })

    const wrapped = wrap!(makeFakeLanguageModel('gpt-4', vi.fn().mockResolvedValue(okResult)))
    await wrapped.doGenerate({ prompt: [] })

    // Primary succeeded → the fallback resolver was never called.
    expect(resolve).not.toHaveBeenCalled()
  })

  it('tries fallbacks in user order — the second is used when the first also fails', async () => {
    const firstGenerate = vi.fn().mockRejectedValue(makeApiError(400))
    const secondGenerate = vi.fn().mockResolvedValue(okResult)
    const wrap = createRetryableWrap({
      fallbacks: [
        fallbackOf(makeFakeLanguageModel('fallback-1', firstGenerate)),
        fallbackOf(makeFakeLanguageModel('fallback-2', secondGenerate))
      ],
      retryPolicy: policy()
    })

    const primaryGenerate = vi.fn().mockRejectedValue(makeApiError(401))
    const wrapped = wrap!(makeFakeLanguageModel('gpt-4', primaryGenerate))
    const result = await wrapped.doGenerate({ prompt: [] })

    expect(firstGenerate).toHaveBeenCalledTimes(1)
    expect(secondGenerate).toHaveBeenCalledTimes(1)
    expect(result.content).toEqual(okResult.content)
  })

  it("applies a fallback's per-model option overrides to its call", async () => {
    const fallbackGenerate = vi.fn().mockResolvedValue(okResult)
    const wrap = createRetryableWrap({
      fallbacks: [
        fallbackOf(makeFakeLanguageModel('claude-x', fallbackGenerate), { temperature: 0.1, maxOutputTokens: 256 })
      ],
      retryPolicy: policy()
    })

    const primaryGenerate = vi.fn().mockRejectedValue(makeApiError(401))
    const wrapped = wrap!(makeFakeLanguageModel('gpt-4', primaryGenerate))
    await wrapped.doGenerate({ prompt: [], temperature: 0.9 })

    // ai-retry merges the fallback's options into the call options it replays.
    expect(fallbackGenerate).toHaveBeenCalledWith(expect.objectContaining({ temperature: 0.1, maxOutputTokens: 256 }))
  })

  it('performs exactly max_attempts same-model retries (the displayed number)', async () => {
    vi.useFakeTimers()
    try {
      const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy({ maxAttempts: 2 }) })
      const primaryGenerate = vi.fn().mockRejectedValue(makeApiError(429))
      const wrapped = wrap!(makeFakeLanguageModel('gpt-4', primaryGenerate))

      const pending = Promise.resolve(wrapped.doGenerate({ prompt: [] })).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(10_000)
      await pending

      // max_attempts = 2 retries → 1 original call + 2 retries = 3 total.
      expect(primaryGenerate).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['REQUEST_ALREADY_COMPLETED', 'REQUEST_OUTCOME_UNKNOWN', 'REQUEST_IN_PROGRESS'])(
    'does not replay a Cloud generation after %s, including on a fallback model',
    async (code) => {
      const attempts: string[] = []
      const provider = createOpenAICompatible({
        name: 'cherryai-subscription',
        baseURL: 'https://cloud.invalid/v1',
        fetch: async (_, init) => {
          attempts.push(JSON.parse(String(init?.body)).model)
          return Response.json(
            { type: 'error', error: { code, message: 'The idempotent request cannot be accepted.' } },
            { status: 409, headers: { 'Cherry-Error-Code': code, 'Retry-After': '0.001' } }
          )
        }
      })
      const model = wrapLanguageModel({
        model: provider.chatModel('qwen3.8-flash'),
        middleware: providerErrorBoundaryMiddleware
      })
      const wrap = createRetryableWrap({
        fallbacks: [fallbackOf(provider.chatModel('backup'))],
        retryPolicy: policy({ maxAttempts: 3 })
      })!
      const conflict = { statusCode: 409, isRetryable: false, responseHeaders: { 'cherry-error-code': code } }
      await expect(wrap(model).doStream({ prompt: [] })).rejects.toMatchObject(conflict)
      expect(attempts).toEqual(['qwen3.8-flash'])

      attempts.length = 0
      await expect(generateText({ model, prompt: 'Hello', maxRetries: 3 })).rejects.toMatchObject(conflict)
      expect(attempts).toEqual(['qwen3.8-flash'])
    }
  )

  it('keeps an ordinary HTTP conflict eligible for retry', async () => {
    const conflict = new APICallError({
      url: 'https://provider.invalid',
      requestBodyValues: {},
      message: 'Conflict',
      statusCode: 409,
      responseHeaders: { 'retry-after': '0.001' }
    })
    const generate = vi.fn().mockRejectedValueOnce(conflict).mockResolvedValue(okResult)
    const model = wrapLanguageModel({
      model: makeFakeLanguageModel('chat', generate),
      middleware: providerErrorBoundaryMiddleware
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy() })!
    await expect(wrap(model).doGenerate({ prompt: [] })).resolves.toMatchObject({ content: okResult.content })
  })

  it('surfaces context overflow even when the provider marks it retryable', async () => {
    const overflow = new APICallError({
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 400,
      message: 'Invalid request',
      data: { error: { code: 'context_length_exceeded' } },
      isRetryable: true
    })
    const generate = vi.fn().mockRejectedValueOnce(overflow).mockResolvedValue(okResult)
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy() })
    const model = wrapLanguageModel({
      model: makeFakeLanguageModel('gpt-4', generate),
      middleware: providerErrorBoundaryMiddleware
    })
    await expect(wrap!(model).doGenerate({ prompt: [] })).rejects.toMatchObject({
      providerErrorCategory: 'context_length',
      isRetryable: false,
      statusCode: 400
    })
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('retries the same model on transient errors and emits retry events', async () => {
    vi.useFakeTimers()
    try {
      const onRetryEvent = vi.fn()
      const wrap = createRetryableWrap({ fallbacks: [], onRetryEvent, retryPolicy: policy() })

      const primaryGenerate = vi.fn().mockRejectedValueOnce(makeApiError(429)).mockResolvedValue(okResult)
      const wrapped = wrap!(makeFakeLanguageModel('gpt-4', primaryGenerate))

      const pending = wrapped.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(2_000)
      const result = await pending

      expect(primaryGenerate).toHaveBeenCalledTimes(2)
      expect(result.content).toEqual(okResult.content)
      expect(onRetryEvent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ state: 'retrying', modelId: 'gpt-4', attempt: 2, reason: 'http 429: http 429' })
      )
      expect(onRetryEvent).toHaveBeenLastCalledWith({ state: 'settled' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('recovers across multiple retries when backoff_enabled is true', async () => {
    vi.useFakeTimers()
    try {
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ maxAttempts: 3, backoffEnabled: true })
      })

      const primaryGenerate = vi
        .fn()
        .mockRejectedValueOnce(makeApiError(429))
        .mockRejectedValueOnce(makeApiError(429))
        .mockResolvedValue(okResult)
      const wrapped = wrap!(makeFakeLanguageModel('gpt-4', primaryGenerate))

      const pending = wrapped.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(0)

      await vi.advanceTimersByTimeAsync(1_999)
      expect(primaryGenerate).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)

      await vi.advanceTimersByTimeAsync(3_999)

      await vi.advanceTimersByTimeAsync(1)
      const result = await pending

      expect(primaryGenerate).toHaveBeenCalledTimes(3)
      expect(result.content).toEqual(okResult.content)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries the primary before falling back and reports the fallback model', async () => {
    vi.useFakeTimers()
    try {
      const onRetryEvent = vi.fn()
      const fallbackGenerate = vi.fn().mockResolvedValue(okResult)
      const wrap = createRetryableWrap({
        fallbacks: [fallbackOf(makeFakeLanguageModel('fallback-1', fallbackGenerate))],
        onRetryEvent,
        retryPolicy: policy({ maxAttempts: 1 })
      })
      const primaryGenerate = vi.fn().mockRejectedValue(makeApiError(429))

      const pending = wrap!(makeFakeLanguageModel('primary', primaryGenerate)).doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(2_000)
      await pending

      expect(primaryGenerate).toHaveBeenCalledTimes(2)
      expect(fallbackGenerate).toHaveBeenCalledTimes(1)
      expect(onRetryEvent).toHaveBeenCalledWith(expect.objectContaining({ state: 'retrying', modelId: 'fallback-1' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('surfaces the primary error when every fallback resolves to null', async () => {
    const primaryError = makeApiError(401)
    const first = vi.fn().mockResolvedValue(null)
    const second = vi.fn().mockResolvedValue(null)
    const wrap = createRetryableWrap({
      fallbacks: [first, second],
      retryPolicy: policy()
    })
    const wrapped = wrap!(makeFakeLanguageModel('primary', vi.fn().mockRejectedValue(primaryError)))

    await expect(wrapped.doGenerate({ prompt: [] })).rejects.toBe(primaryError)
    expect(first).toHaveBeenCalled()
    expect(second).toHaveBeenCalled()
  })

  it('preserves every original attempt error when all retries fail', async () => {
    vi.useFakeTimers()
    try {
      const first = makeApiError(429)
      const second = makeApiError(503)
      const primaryGenerate = vi.fn().mockRejectedValueOnce(first).mockRejectedValueOnce(second)
      const onRetryEvent = vi.fn()
      const wrap = createRetryableWrap({
        fallbacks: [],
        onRetryEvent,
        retryPolicy: policy({ maxAttempts: 1 })
      })

      const pending = Promise.resolve(
        wrap!(makeFakeLanguageModel('primary', primaryGenerate)).doGenerate({ prompt: [] })
      ).catch((caught: unknown) => caught)
      await vi.advanceTimersByTimeAsync(2_000)
      const caught = await pending

      expect(caught).toMatchObject({ errors: [first, second] })
      expect(onRetryEvent).toHaveBeenLastCalledWith({ state: 'settled' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries doStream when an error arrives before the first content part', async () => {
    vi.useFakeTimers()
    try {
      const streamError = makeApiError(429)
      const doStream = vi
        .fn()
        .mockResolvedValueOnce(
          streamResult([
            { type: 'stream-start', warnings: [] },
            { type: 'error', error: streamError }
          ])
        )
        .mockResolvedValueOnce(
          streamResult([
            { type: 'stream-start', warnings: [] },
            { type: 'text-delta', id: 'text', delta: 'ok' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            }
          ])
        )
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ maxAttempts: 1 })
      })
      const wrapped = wrap!(makeFakeLanguageModel('primary', vi.fn(), doStream))

      const result = await wrapped.doStream({ prompt: [] })
      const collected = collectStream(result.stream)
      await vi.advanceTimersByTimeAsync(2_000)
      const parts = await collected

      expect(doStream).toHaveBeenCalledTimes(2)
      expect(parts).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
      expect(parts).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([makeApiError(429), budgetError('max_tokens must be at most 4096', { max_tokens: 8192 })])(
    'does not retry a doStream error after content has already been emitted: $message',
    async (streamError) => {
      const doStream = vi.fn().mockResolvedValue(
        streamResult([
          { type: 'text-delta', id: 'text', delta: 'partial' },
          { type: 'error', error: streamError }
        ])
      )
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ maxAttempts: 2 }),
        requestRepairRetries: 2
      })
      const wrapped = wrap!(makeFakeLanguageModel('primary', vi.fn(), doStream))

      const result = await wrapped.doStream({ prompt: [], maxOutputTokens: 8192 })
      const parts = await collectStream(result.stream)

      expect(doStream).toHaveBeenCalledOnce()
      expect(parts).toEqual([
        expect.objectContaining({ type: 'text-delta', delta: 'partial' }),
        { type: 'error', error: streamError }
      ])
    }
  )

  it('does not retry a doStream error after non-resumable content has been emitted', async () => {
    const streamError = makeApiError(429)
    const doStream = vi.fn().mockResolvedValue(
      streamResult([
        { type: 'tool-input-start', id: 'call', toolName: 'search' },
        { type: 'error', error: streamError }
      ])
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ maxAttempts: 2 })
    })
    const wrapped = wrap!(makeFakeLanguageModel('primary', vi.fn(), doStream))

    const result = await wrapped.doStream({ prompt: [] })
    const parts = await collectStream(result.stream)

    expect(doStream).toHaveBeenCalledOnce()
    expect(parts).toEqual([
      expect.objectContaining({ type: 'tool-input-start' }),
      { type: 'error', error: streamError }
    ])
  })
})

it('shares the configured retry budget between pre-content errors and interrupted continuations', async () => {
  vi.useFakeTimers()
  try {
    const doStream = vi.fn(async () => {
      if (doStream.mock.calls.length % 3 !== 0) throw makeApiError(503)
      return streamResult([
        { type: 'text-start', id: 'partial' },
        { type: 'text-delta', id: 'partial', delta: 'x' },
        { type: 'error', error: new Error('connection reset') }
      ])
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy({ maxAttempts: 2 }) })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn(), doStream))
    const resultPromise = model.doStream({ prompt: [] })
    await vi.runAllTimersAsync()
    const result = await resultPromise
    const collecting = collectStream(result.stream)
    await vi.runAllTimersAsync()
    await collecting
    expect(doStream.mock.calls.length).toBeLessThanOrEqual(3)
  } finally {
    vi.useRealTimers()
  }
})

it('isolates the retry budget for simultaneous operations and resets it for a later stream', async () => {
  vi.useFakeTimers()
  try {
    const counts = new Map<string, number>()
    const doStream = vi.fn(async (options: { prompt: unknown[] }) => {
      const key = JSON.stringify(options.prompt)
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      if (count % 3 !== 0) throw makeApiError(503)
      return streamResult([
        { type: 'text-start', id: 'a' },
        { type: 'text-delta', id: 'a', delta: 'done' },
        { type: 'text-end', id: 'a' }
      ])
    })
    const model = createRetryableWrap({ fallbacks: [], retryPolicy: policy({ maxAttempts: 2 }) })!(
      makeFakeLanguageModel('primary', vi.fn(), doStream)
    )
    const a = model.doStream({ prompt: [] })
    const b = model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'other' }] }] })
    await vi.runAllTimersAsync()
    await collectStream((await a).stream)
    await collectStream((await b).stream)
    expect(doStream).toHaveBeenCalledTimes(6)
    const later = model.doStream({ prompt: [] })
    await vi.runAllTimersAsync()
    await collectStream((await later).stream)
    expect(doStream).toHaveBeenCalledTimes(9)
  } finally {
    vi.useRealTimers()
  }
})

it('charges pre-content failures of a resumed request against the same budget', async () => {
  vi.useFakeTimers()
  try {
    const doStream = vi.fn(async () => {
      if (doStream.mock.calls.length > 1) throw makeApiError(503)
      return streamResult([
        { type: 'text-start', id: 'a' },
        { type: 'text-delta', id: 'a', delta: 'partial' },
        { type: 'error', error: new Error('socket reset') }
      ])
    })
    const model = createRetryableWrap({ fallbacks: [], retryPolicy: policy({ maxAttempts: 2 }) })!(
      makeFakeLanguageModel('primary', vi.fn(), doStream)
    )
    const result = await model.doStream({ prompt: [] })
    const consuming = collectStream(result.stream).catch((error) => error)
    await vi.runAllTimersAsync()
    expect(await consuming).toBeInstanceOf(Error)
    expect(doStream).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

it('resumes the locked OpenAI adapter after a 503 and an interrupted successful body', async () => {
  vi.useFakeTimers()
  try {
    const requests: unknown[] = []
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1) return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 })
      const text = requests.length === 2 ? 'Hello ' : 'world'
      const chunk = (delta: object, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({ id: 'response', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      const body = chunk({ role: 'assistant', content: text })
      let sent = false
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (!sent) {
              sent = true
              controller.enqueue(new TextEncoder().encode(body))
            } else if (text === 'Hello ') controller.error(new Error('terminated'))
            else {
              controller.enqueue(new TextEncoder().encode(chunk({}, 'stop') + 'data: [DONE]\n\n'))
              controller.close()
            }
          }
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const adapter = createOpenAI({ apiKey: 'test-only', fetch }).chat('test')
    const model = createRetryableWrap({ fallbacks: [], retryPolicy: policy({ maxAttempts: 2 }) })!(adapter)
    const resultPromise = model.doStream({ prompt: [] })
    await vi.runAllTimersAsync()
    const result = await resultPromise
    const collecting = collectStream(result.stream)
    await vi.runAllTimersAsync()
    const parts = await collecting
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(
      parts
        .filter((part: any) => part.type === 'text-delta')
        .map((part: any) => part.delta)
        .join('')
    ).toBe('Hello world')
    expect(parts).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    expect(requests[2]).toMatchObject({ messages: [{ role: 'assistant', content: 'Hello ' }] })
  } finally {
    vi.useRealTimers()
  }
})

it('does not resume an interrupted stream through a model fallback chain', async () => {
  const interrupted = new Error('connection reset')
  const primaryStream = vi.fn().mockResolvedValue(
    streamResult([
      { type: 'text-start', id: 'partial' },
      { type: 'text-delta', id: 'partial', delta: 'partial answer' },
      { type: 'error', error: interrupted }
    ])
  )
  const fallbackStream = vi.fn().mockResolvedValue(streamResult([]))
  const wrap = createRetryableWrap({
    fallbacks: [fallbackOf(makeFakeLanguageModel('fallback', vi.fn(), fallbackStream))],
    retryPolicy: policy({ maxAttempts: 2 })
  })!
  const model = wrap(makeFakeLanguageModel('primary', vi.fn(), primaryStream))

  const result = await model.doStream({ prompt: [] })
  const parts = await collectStream(result.stream)

  expect(parts).toContainEqual({ type: 'error', error: interrupted })
  expect(primaryStream).toHaveBeenCalledOnce()
  expect(fallbackStream).not.toHaveBeenCalled()
})

describe('resuming with an API-key pool', () => {
  const interruptedStream = () =>
    streamResult([
      { type: 'text-start', id: 'partial' },
      { type: 'text-delta', id: 'partial', delta: 'partial ' },
      { type: 'error', error: new Error('connection reset') }
    ])

  it('resumes on the key that produced the visible text and never hands it to another key', async () => {
    vi.useFakeTimers()
    try {
      const keyA = vi
        .fn()
        .mockResolvedValueOnce(interruptedStream())
        .mockResolvedValueOnce(
          streamResult([
            { type: 'text-start', id: 'cont' },
            { type: 'text-delta', id: 'cont', delta: 'answer' },
            { type: 'text-end', id: 'cont' }
          ])
        )
      const keyBStream = vi.fn().mockResolvedValue(streamResult([]))
      const model = createRetryableWrap({
        fallbacks: [],
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('primary', vi.fn(), keyBStream))],
        retryPolicy: policy({ maxAttempts: 2 })
      })!(makeFakeLanguageModel('primary', vi.fn(), keyA))

      const result = await model.doStream({ prompt: [] })
      const collected = collectStream(result.stream)
      await vi.runAllTimersAsync()
      const parts = (await collected) as Array<{ type: string; delta?: string }>

      expect(parts.filter((p) => p.type === 'text-delta').map((p) => p.delta)).toEqual(['partial ', 'answer'])
      expect(keyA).toHaveBeenCalledTimes(2)
      expect(keyBStream).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('surfaces the interruption when the pinned key rejects the continuation', async () => {
    vi.useFakeTimers()
    try {
      const rejected = new APICallError({
        message: 'rate limited',
        url: 'https://api.test/v1',
        requestBodyValues: {},
        statusCode: 429,
        isRetryable: false
      })
      const keyA = vi.fn().mockResolvedValueOnce(interruptedStream()).mockRejectedValue(rejected)
      const keyBStream = vi.fn().mockResolvedValue(streamResult([]))
      const model = createRetryableWrap({
        fallbacks: [],
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('primary', vi.fn(), keyBStream))],
        retryPolicy: policy({ maxAttempts: 2 })
      })!(makeFakeLanguageModel('primary', vi.fn(), keyA))

      const result = await model.doStream({ prompt: [] })
      const collected = collectStream(result.stream).catch((error) => error)
      await vi.runAllTimersAsync()

      expect(await collected).toBe(rejected)
      expect(keyBStream).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

it('does not replay a settled retry status from a late buffered-activity heartbeat', async () => {
  vi.useFakeTimers()
  try {
    const events: Array<{ state: string }> = []
    const doStream = vi
      .fn()
      .mockResolvedValueOnce(
        streamResult([
          { type: 'text-start', id: 'partial' },
          { type: 'text-delta', id: 'partial', delta: 'x' },
          { type: 'error', error: new Error('connection reset') }
        ])
      )
      .mockResolvedValueOnce(
        streamResult([
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
          }
        ])
      )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ maxAttempts: 2 }),
      onRetryEvent: (event) => events.push(event)
    })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn(), doStream))
    const result = await model.doStream({ prompt: [] })
    const collecting = collectStream(result.stream)
    await vi.runAllTimersAsync()
    await collecting

    const states = events.map((event) => event.state)
    const settledAt = states.lastIndexOf('settled')
    expect(settledAt).toBeGreaterThan(-1)
    expect(states.slice(settledAt + 1)).not.toContain('retrying')
  } finally {
    vi.useRealTimers()
  }
})

it('shortens the buffered-activity heartbeat under a small idle timeout', () => {
  expect(bufferedActivityIntervalMs()).toBe(5_000)
  expect(bufferedActivityIntervalMs(120 * 60 * 1000)).toBe(5_000)
  expect(bufferedActivityIntervalMs(1_600)).toBe(533)
  expect(bufferedActivityIntervalMs(50)).toBe(100)
})

it('keeps emitting retry activity under a 1.6s idle timeout while a resumed attempt is buffered', async () => {
  vi.useFakeTimers()
  try {
    const stamps: number[] = []
    const replacement = new ReadableStream({
      async start(controller) {
        for (let i = 0; i < 30; i++) {
          controller.enqueue({ type: 'text-delta', id: 'partial', delta: 'x' })
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        controller.enqueue({
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
        })
        controller.close()
      }
    })
    const doStream = vi
      .fn()
      .mockResolvedValueOnce(
        streamResult([
          { type: 'text-start', id: 'partial' },
          { type: 'text-delta', id: 'partial', delta: 'x' },
          { type: 'error', error: new Error('connection reset') }
        ])
      )
      .mockResolvedValueOnce({ stream: replacement })
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ maxAttempts: 2 }),
      idleTimeoutMs: 1_600,
      onRetryEvent: () => stamps.push(Date.now())
    })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn(), doStream))
    const result = await model.doStream({ prompt: [] })
    const collecting = collectStream(result.stream)
    await vi.runAllTimersAsync()
    await collecting

    const gaps = stamps.slice(1).map((at, i) => at - stamps[i])
    expect(gaps.length).toBeGreaterThan(0)
    expect(Math.max(...gaps)).toBeLessThan(1_600)
  } finally {
    vi.useRealTimers()
  }
})

it('counts a throttled buffered delta as activity before the idle window closes', async () => {
  vi.useFakeTimers()
  try {
    const stamps: number[] = []
    let startedAt = 0
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const delta = { type: 'text-delta', id: 'partial', delta: 'x' } as const
    // Pull-driven so the 0, 350 and 1800 ms offsets start at the first read, after the retry backoff.
    let step = 0
    const replacement = new ReadableStream({
      async pull(controller) {
        if (step === 0) startedAt = Date.now()
        if (step === 1) await wait(350)
        if (step === 2) await wait(1_450)
        if (step < 3) {
          controller.enqueue(delta)
        } else {
          controller.enqueue({
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
          })
          controller.close()
        }
        step++
      }
    })
    const doStream = vi
      .fn()
      .mockResolvedValueOnce(
        streamResult([
          { type: 'text-start', id: 'partial' },
          { type: 'text-delta', id: 'partial', delta: 'x' },
          { type: 'error', error: new Error('connection reset') }
        ])
      )
      .mockResolvedValueOnce({ stream: replacement })
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ maxAttempts: 2 }),
      idleTimeoutMs: 1_600,
      onRetryEvent: (event) => {
        if (event.state !== 'settled') stamps.push(Date.now() - startedAt)
      }
    })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn(), doStream))
    const result = await model.doStream({ prompt: [] })
    const collecting = collectStream(result.stream)
    await vi.runAllTimersAsync()
    await collecting

    // The 350 ms delta falls inside the throttle window. Without a trailing emit the idle timer's last
    // signal is the first delta, 1800 ms before the third one, and a 1600 ms timeout closes the stream.
    const gaps = stamps.slice(1).map((at, index) => at - stamps[index])
    expect(Math.max(...gaps)).toBeLessThan(1_600)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['part', 'throw'] as const)('keeps interrupted text terminal with retry disabled (%s)', async (failureMode) => {
  vi.useFakeTimers()
  try {
    const interrupted = new Error('connection reset')
    const doStream = vi.fn(async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'partial' })
          controller.enqueue({ type: 'text-delta', id: 'partial', delta: 'visible partial answer' })
          if (failureMode === 'part') {
            controller.enqueue({ type: 'error', error: interrupted })
            controller.close()
          } else {
            // Queue the error after readers have received the visible text.
            setTimeout(() => controller.error(interrupted), 1)
          }
        }
      })
    }))
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    expect(wrap).toBeDefined()
    const result = await wrap(makeFakeLanguageModel('primary', vi.fn(), doStream)).doStream({ prompt: [] })
    const collecting = collectStream(result.stream).catch((error: unknown) => error)
    await vi.runAllTimersAsync()
    const output = await collecting
    expect(output).toContainEqual({ type: 'error', error: interrupted })
    expect(doStream).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})
