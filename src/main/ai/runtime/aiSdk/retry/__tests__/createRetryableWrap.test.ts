import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, generateText, type ModelMessage, wrapLanguageModel } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { resolveLanguageModel } from '@cherrystudio/ai-core'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { routeToolResultMedia } from '../../../../messages/messageCapabilities'
import { withReasoningParamFallback } from '../../../../utils/reasoningParamFallback'
import { getTerminalModelError } from '../../../../utils/retryError'
import { serializeError } from '../../../../utils/serializeError'
import { withSseKeepaliveFilter } from '../../../../utils/sseKeepaliveFilter'
import { createCustomParamsFetch } from '../../params/customParamsFetch'
import { providerErrorBoundaryMiddleware } from '../../params/features/providerErrorBoundary'
import { applyChatBodyRetry, observeChatBodyPlugin } from '../chatBodyRetry'
import type { FallbackResolver, RetryFallback } from '../createRetryableWrap'
import type { RetryPolicy } from '../retryPolicy'

const { createRetryableWrap } = await import('../createRetryableWrap')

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

function signedContinuation(origin: string): LanguageModelV3CallOptions {
  return {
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
}

describe('createRetryableWrap', () => {
  const toolChoiceMessage = '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'
  const toolRequest: LanguageModelV3CallOptions = {
    prompt: [],
    tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }]
  }
  const rejection = new APICallError({
    message: toolChoiceMessage,
    url: 'https://api.test/v1/chat/completions?version=1',
    statusCode: 400,
    requestBodyValues: { tools: [{ type: 'function', function: { name: 'fs_read' } }] }
  })

  it.each(['doGenerate', 'doStream'] as const)(
    'attributes an explicit auto choice rejection to the fallback in %s',
    async (operation) => {
      const bodies: Record<string, unknown>[] = []
      const provider = createOpenAICompatible({
        name: 'local',
        baseURL: 'https://local.test/v1',
        fetch: createCustomParamsFetch(
          async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)))
            return Response.json({ error: { message: toolChoiceMessage } }, { status: 400 })
          },
          { tool_choice: 'auto' },
          true
        )
      })
      const wrap = createRetryableWrap({
        fallbacks: [
          async () => ({
            model: provider.chatModel('local'),
            providerId: 'backup',
            repairUnsupportedAutoToolChoice: false
          })
        ],
        retryPolicy: policy(),
        requestRepairRetries: 3,
        primaryToolChoice: { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model: {} }
      })!
      const fail = vi.fn().mockRejectedValue(makeApiError(400))
      const model = wrap(makeFakeLanguageModel('primary', fail, fail))
      const error = await Promise.resolve(model[operation](toolRequest)).catch(getTerminalModelError)
      expect(serializeError(error)).toMatchObject({
        statusCode: 400,
        message: toolChoiceMessage,
        providerId: 'backup',
        modelId: 'local'
      })
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toMatchObject({ tool_choice: 'auto', tools: [{ function: { name: 'fs_read' } }] })
    }
  )

  it.each(['ineligible primary', 'repaired primary', 'replacement key'])(
    'allows one tool repair after switching from %s',
    async (scenario) => {
      const key = scenario === 'replacement key'
      const primary = vi.fn().mockRejectedValue(makeApiError(key ? 401 : 503))
      if (scenario === 'repaired primary') primary.mockRejectedValueOnce(rejection)
      const generate = vi.fn().mockRejectedValueOnce(rejection).mockResolvedValue(okResult)
      const model = makeFakeLanguageModel(key ? 'primary' : 'fallback', generate)
      const wrap = createRetryableWrap({
        apiKeyFallbacks: key ? [fallbackOf(model)] : [],
        fallbacks: key
          ? []
          : [async () => ({ model, repairUnsupportedAutoToolChoice: true, options: { temperature: undefined } })],
        retryPolicy: policy(),
        shouldRetryError: () => false,
        requestRepairRetries: 3,
        primaryToolChoice: {
          endpointType:
            scenario === 'ineligible primary' ? ENDPOINT_TYPE.OPENAI_RESPONSES : ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          model: {}
        }
      })!
      await expect(wrap(makeFakeLanguageModel('primary', primary)).doGenerate(toolRequest)).resolves.toMatchObject({
        content: okResult.content
      })
      expect(generate.mock.calls.map(([params]) => params.tools?.length ?? 0)).toEqual([1, 0])
    }
  )

  it.each([400, 503])('keeps the tool repair bounded after HTTP %i', async (status) => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(rejection)
      .mockRejectedValueOnce(status === 400 ? rejection : makeApiError(503))
      .mockResolvedValue(okResult)
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ maxAttempts: 3 }),
      requestRepairRetries: 3,
      primaryToolChoice: { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model: {} }
    })!
    const model = wrap(makeFakeLanguageModel('local', generate))
    const result = model.doGenerate(toolRequest)
    if (status === 400) await expect(result).rejects.toThrow('tool choice')
    else await expect(result).resolves.toMatchObject({ content: okResult.content })
    expect(generate.mock.calls.map(([params]) => params.tools?.length ?? 0)).toEqual(
      status === 400 ? [1, 0] : [1, 0, 0]
    )
  })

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

  it('attributes frozen stream errors without trusting provider IDs in remote payloads', async () => {
    const error = Object.freeze({ message: 'Invalid parameter', status: 400, providerId: 'spoof', modelId: 'fake' })
    const backup = makeFakeLanguageModel(
      'local',
      vi.fn(),
      vi.fn().mockResolvedValue(
        streamResult([
          { type: 'text-delta', id: '1', delta: 'partial' },
          { type: 'error', error }
        ])
      )
    )
    const wrap = createRetryableWrap({
      fallbacks: [async () => ({ model: backup, providerId: 'backup' })],
      retryPolicy: policy()
    })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn(), vi.fn().mockRejectedValue(makeApiError(400))))
    const { stream } = await model.doStream({ prompt: [] })
    const parts = await collectStream(stream)
    expect(serializeError((parts.at(-1) as { error: unknown }).error)).toMatchObject({
      statusCode: 400,
      providerId: 'backup',
      modelId: 'local'
    })
    expect(serializeError({ ...error, providerId: 'spoof' })).not.toHaveProperty('providerId')
  })

  it('attributes a rejected stream read to the pinned fallback', async () => {
    const failure = Object.freeze(new Error('Connection interrupted'))
    const backup = makeFakeLanguageModel(
      'local',
      vi.fn(),
      vi.fn().mockResolvedValue({
        stream: new ReadableStream({
          start(controller) {
            controller.error(failure)
          }
        })
      })
    )
    const wrap = createRetryableWrap({
      primaryReplayRouteId: 'primary',
      fallbacks: [async () => ({ model: backup, providerId: 'backup', replayRouteId: 'original' })],
      retryPolicy: policy()
    })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn()))
    const { stream } = await model.doStream(signedContinuation('original'))
    await expect(collectStream(stream)).rejects.toBe(failure)
    expect(serializeError(failure)).toMatchObject({
      message: 'Connection interrupted',
      providerId: 'backup',
      modelId: 'local'
    })
  })

  it('propagates cancellation to the pinned fallback stream', async () => {
    const cancel = vi.fn()
    const backup = makeFakeLanguageModel(
      'local',
      vi.fn(),
      vi.fn().mockResolvedValue({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-delta', id: '1', delta: 'partial' })
          },
          cancel
        })
      })
    )
    const wrap = createRetryableWrap({
      primaryReplayRouteId: 'primary',
      fallbacks: [async () => ({ model: backup, providerId: 'backup', replayRouteId: 'original' })],
      retryPolicy: policy()
    })!
    const model = wrap(makeFakeLanguageModel('primary', vi.fn(), vi.fn().mockRejectedValue(makeApiError(400))))
    const { stream } = await model.doStream(signedContinuation('original'))
    const reader = stream.getReader()
    expect(await reader.read()).toMatchObject({ value: { delta: 'partial' } })
    await reader.cancel()
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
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

  const toolRejection =
    "Function tools with reasoning_effort are not supported for relay-alias in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'."
  it.each([
    { scenario: 'custom effort', effort: 'high', tools: true, message: toolRejection, expected: ['high', 'none'] },
    { scenario: 'compatible host', effort: 'high', tools: true, message: '', expected: ['high'] },
    {
      scenario: 'unrelated error',
      effort: 'high',
      tools: true,
      message: 'invalid reasoning_effort',
      expected: ['high']
    },
    { scenario: 'no tools', effort: 'high', tools: false, message: toolRejection, expected: ['high'] },
    { scenario: 'already off', effort: 'none', tools: true, message: toolRejection, expected: ['none'] },
    {
      scenario: 'repeated rejection',
      effort: 'medium',
      tools: true,
      message: toolRejection,
      expected: ['medium', 'none']
    }
  ])(
    'repairs function tool reasoning only on explicit rejection ($scenario)',
    async ({ scenario, effort, tools, message, expected }) => {
      const requests: Record<string, unknown>[] = []
      const providerFetch: typeof fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)))
        if (message && (requests.length === 1 || scenario === 'repeated rejection')) {
          return Response.json({ error: { message } }, { status: 400 })
        }
        return Response.json({
          id: 'answer',
          created: 0,
          model: 'relay-alias',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
        })
      }
      const fetch = createCustomParamsFetch(providerFetch, { reasoning_effort: effort }, true)
      const model = await resolveLanguageModel('openai-chat', { apiKey: 'fixture', fetch }, 'relay-alias', [
        observeChatBodyPlugin
      ])
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ enabled: false }),
        requestRepairRetries: 3
      })!
      const result = wrap(model).doGenerate({
        prompt: [],
        tools: tools ? [{ type: 'function', name: 'lookup', inputSchema: { type: 'object' } }] : undefined
      })
      if (!message || scenario === 'custom effort') {
        await expect(result).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
      } else {
        await expect(Promise.resolve(result).catch(getTerminalModelError)).resolves.toMatchObject({
          statusCode: 400,
          message
        })
      }
      expect(requests.map((body) => body.reasoning_effort)).toEqual(expected)
      if (expected.length === 2) expect(requests[1]).toEqual({ ...requests[0], reasoning_effort: 'none' })
    }
  )

  it('repairs SDK reasoning on a rejected stream without changing the next call', async () => {
    const efforts: unknown[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      efforts.push(JSON.parse(String(init?.body)).reasoning_effort)
      if (efforts.length === 1) return Response.json({ error: { message: toolRejection } }, { status: 400 })
      return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    }
    const fetch = createCustomParamsFetch(providerFetch, {}, true)
    const model = await resolveLanguageModel('openai-chat', { apiKey: 'fixture', fetch }, 'gpt-5.6-luna', [
      observeChatBodyPlugin
    ])
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    const wrapped = wrap(model)
    const options: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [{ type: 'function', name: 'lookup', inputSchema: { type: 'object' } }],
      providerOptions: { openai: { reasoningEffort: 'high' } }
    }
    await collectStream((await wrapped.doStream(options)).stream)
    await collectStream((await wrapped.doStream(options)).stream)
    expect(efforts).toEqual(['high', 'none', 'high'])
  })

  const defaultConflictRejection =
    "On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions. For reasoning across tool turns, check whether /v1/responses supports your model and settings."
  const noneUnsupportedRejection = "Unsupported value: 'reasoning_effort' does not support 'none' with this model"

  it.each(['doGenerate', 'doStream'] as const)(
    'retries default (omitted) reasoning_effort with none on conflict in %s and restores default on the next call',
    async (operation) => {
      const requests: Record<string, unknown>[] = []
      const providerFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        requests.push(body)
        if (requests.length === 1) {
          return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
        }
        if (operation === 'doStream') {
          return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return Response.json({
          id: 'answer',
          created: 0,
          model: 'gpt-6.3-astra',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
        })
      }
      const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
      const model = await resolveLanguageModel(
        'openai-compatible',
        { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
        'gpt-6.3-astra',
        [observeChatBodyPlugin]
      )
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ enabled: false }),
        requestRepairRetries: 3
      })!
      const wrapped = wrap(model)
      const options: LanguageModelV3CallOptions = {
        prompt: [],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }]
      }

      if (operation === 'doStream') {
        await collectStream((await wrapped.doStream(options)).stream)
        await collectStream((await wrapped.doStream(options)).stream)
      } else {
        await expect(wrapped.doGenerate(options)).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
        await expect(wrapped.doGenerate(options)).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
      }

      expect(requests).toHaveLength(3)
      expect(requests[0]).not.toHaveProperty('reasoning_effort')
      expect(requests[1]).toEqual({ ...requests[0], reasoning_effort: 'none' })
      expect(requests[2]).not.toHaveProperty('reasoning_effort')
    }
  )

  it('retries explicit high reasoning_effort with none on the default conflict wording', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      requests.push(body)
      if (requests.length === 1) {
        return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-6.3-astra',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    await expect(
      wrap(model).doGenerate({
        prompt: [],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
        providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
      })
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })

    expect(requests.map((body) => body.reasoning_effort)).toEqual(['high', 'none'])
    expect(requests[1]).toEqual({ ...requests[0], reasoning_effort: 'none' })
  })

  it.each([400, 422])(
    'stops after two requests and restores the original conflict 400 when upstream also rejects none with HTTP %i',
    async (secondaryStatus) => {
      const requests: Record<string, unknown>[] = []
      const providerFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        requests.push(body)
        if (requests.length === 1) {
          return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
        }
        return Response.json({ error: { message: noneUnsupportedRejection } }, { status: secondaryStatus })
      }
      const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
      const model = await resolveLanguageModel(
        'openai-compatible',
        { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
        'gpt-6.3-astra',
        [observeChatBodyPlugin]
      )
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ enabled: false }),
        requestRepairRetries: 3
      })!

      const caught = await Promise.resolve(
        wrap(model).doGenerate({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }]
        })
      ).catch(getTerminalModelError)

      expect(requests).toHaveLength(2)
      expect(requests[0]).not.toHaveProperty('reasoning_effort')
      expect(requests[1]).toEqual({ ...requests[0], reasoning_effort: 'none' })
      expect(caught).toMatchObject({ statusCode: 400, message: defaultConflictRejection })
    }
  )

  it('does not replace a transient 503 failure on the repaired none retry with the original 400', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1) {
        return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
      }
      return Response.json({ error: { message: 'temporary outage' } }, { status: 503 })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    const caught = await Promise.resolve(
      wrap(model).doGenerate({
        prompt: [],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }]
      })
    ).catch(getTerminalModelError)

    expect(requests).toHaveLength(2)
    expect(caught).toMatchObject({ statusCode: 503, message: 'temporary outage' })
  })

  it.each([
    { scenario: 'compatible host', tools: true, message: '', effort: undefined },
    { scenario: 'no tools', tools: false, message: defaultConflictRejection, effort: undefined },
    { scenario: 'already none', tools: true, message: defaultConflictRejection, effort: 'none' },
    { scenario: 'unrelated 400', tools: true, message: 'invalid reasoning_effort', effort: undefined }
  ])('sends only one request on default conflict guards ($scenario)', async ({ tools, message, effort }) => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (message) return Response.json({ error: { message } }, { status: 400 })
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-6.3-astra',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    const result = wrap(model).doGenerate({
      prompt: [],
      tools: tools ? [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }] : undefined,
      providerOptions: effort ? { 'openai-compatible': { reasoningEffort: effort } } : undefined
    })

    if (message) {
      await expect(Promise.resolve(result).catch(getTerminalModelError)).resolves.toMatchObject({
        statusCode: 400,
        message
      })
    } else {
      await expect(result).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
    }
    expect(requests).toHaveLength(1)
  })

  const legacyConflictRejection =
    'Function tools with reasoning_effort are not supported. Set reasoning_effort to none.'

  it.each([
    { label: '#30367 conflict', message: defaultConflictRejection },
    { label: 'legacy #22003 conflict', message: legacyConflictRejection }
  ])('sends only two requests [high, none] on structured param=reasoning_effort $label', async ({ message }) => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1) {
        return Response.json(
          {
            error: {
              message,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-6.3-astra',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    await expect(
      wrap(model).doGenerate({
        prompt: [],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
        providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
      })
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })

    expect(requests).toHaveLength(2)
    expect(requests.map((body) => body.reasoning_effort)).toEqual(['high', 'none'])
  })

  it.each([400, 422])(
    'stops after two requests [high, none] and restores original conflict 400 on structured conflict when none is rejected with HTTP %i',
    async (secondaryStatus) => {
      const requests: Record<string, unknown>[] = []
      const providerFetch: typeof fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)))
        if (requests.length === 1) {
          return Response.json(
            {
              error: {
                message: defaultConflictRejection,
                type: 'invalid_request_error',
                param: 'reasoning_effort',
                code: 'invalid_parameter'
              }
            },
            { status: 400 }
          )
        }
        return Response.json({ error: { message: noneUnsupportedRejection } }, { status: secondaryStatus })
      }
      const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
      const model = await resolveLanguageModel(
        'openai-compatible',
        { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
        'gpt-6.3-astra',
        [observeChatBodyPlugin]
      )
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ enabled: false }),
        requestRepairRetries: 3
      })!

      const caught = await Promise.resolve(
        wrap(model).doGenerate({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
          providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
        })
      ).catch(getTerminalModelError)

      expect(requests).toHaveLength(2)
      expect(requests.map((body) => body.reasoning_effort)).toEqual(['high', 'none'])
      expect(caught).toMatchObject({ statusCode: 400, message: defaultConflictRejection })
    }
  )

  it('chains stream_options.include_usage removal after reasoning_effort none repair in doStream', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push(body)
      if (requests.length === 1) {
        return Response.json(
          {
            error: {
              message: legacyConflictRejection,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      if (requests.length === 2) {
        return Response.json(
          { error: { message: "Unknown parameter: 'stream_options.include_usage'" } },
          { status: 400 }
        )
      }
      return new Response(
        'data: {"id":"ok","object":"chat.completion.chunk","created":0,"model":"gpt-6.3-astra","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', includeUsage: true, fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    const parts = await collectStream(
      (
        await wrap(model).doStream({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
          providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
        })
      ).stream
    )
    const text = parts
      .filter((part): part is { type: 'text-delta'; delta: string } => {
        return typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text-delta'
      })
      .map((part) => part.delta)
      .join('')

    expect(text).toBe('ok')
    expect(requests).toHaveLength(3)
    expect(requests[0].reasoning_effort).toBe('high')
    expect(requests[0].stream_options).toEqual({ include_usage: true })
    expect(requests[1].reasoning_effort).toBe('none')
    expect(requests[1].stream_options).toEqual({ include_usage: true })
    expect(requests[2].reasoning_effort).toBe('none')
    expect(requests[2]).not.toHaveProperty('stream_options')
  })

  it('chains max_tokens to max_completion_tokens conversion after reasoning_effort none repair', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push(body)
      if (requests.length === 1) {
        return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
      }
      if (requests.length === 2) {
        return Response.json(
          {
            error: {
              message:
                "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              param: 'max_tokens'
            }
          },
          { status: 400 }
        )
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'relay-alias',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'relay-alias',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    await expect(
      wrap(model).doGenerate({
        prompt: [],
        maxOutputTokens: 512,
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
        providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
      })
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })

    expect(requests).toHaveLength(3)
    expect(requests[0].reasoning_effort).toBe('high')
    expect(requests[0].max_tokens).toBe(512)
    expect(requests[1].reasoning_effort).toBe('none')
    expect(requests[1].max_tokens).toBe(512)
    expect(requests[2].reasoning_effort).toBe('none')
    expect(requests[2].max_completion_tokens).toBe(512)
    expect(requests[2]).not.toHaveProperty('max_tokens')
  })

  it('chains developerRoleRetry after reasoning_effort none repair on HTTP 422', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push(body)
      if (requests.length === 1) {
        return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
      }
      if (requests.length === 2) {
        return Response.json(
          {
            message:
              'Failed to deserialize the JSON body into the target type: messages[0].role: unknown variant `developer`, expected one of `system`, `user`, `assistant`, `tool`',
            type: 'invalid_request_error',
            param: '',
            code: 'invalid_request_error'
          },
          { status: 422 }
        )
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'o3',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-chat',
      { name: 'openai', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'o3',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    await expect(
      wrap(model).doGenerate({
        prompt: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: [{ type: 'text', text: 'hi' }] }
        ],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
        providerOptions: { openai: { reasoningEffort: 'high', systemMessageMode: 'developer' } }
      })
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })

    expect(requests).toHaveLength(3)
    expect((requests[0].messages as Array<{ role: string }>)[0].role).toBe('developer')
    expect(requests[0].reasoning_effort).toBe('high')
    expect((requests[1].messages as Array<{ role: string }>)[0].role).toBe('developer')
    expect(requests[1].reasoning_effort).toBe('none')
    expect((requests[2].messages as Array<{ role: string }>)[0].role).toBe('system')
    expect(requests[2].reasoning_effort).toBe('none')
  })

  it.each([
    {
      label: 'HTTP 400 context length exceeded',
      status: 400,
      payload: { error: { message: "This model's maximum context length is 128000 tokens." } },
      expectedMessage: "This model's maximum context length is 128000 tokens."
    },
    {
      label: 'HTTP 422 invalid tool schema',
      status: 422,
      payload: { error: { message: "Invalid schema for function 'fs_read': 'properties' is required." } },
      expectedMessage: "Invalid schema for function 'fs_read': 'properties' is required."
    },
    {
      label: 'HTTP 400 generic ambiguous error',
      status: 400,
      payload: { error: { message: 'Bad request' } },
      expectedMessage: 'Bad request'
    },
    {
      label: 'HTTP 422 nested error.details tool-schema property reasoning_effort',
      status: 422,
      payload: {
        error: {
          message: 'Invalid tool parameter schema',
          details: [{ loc: ['body', 'tools', 0, 'function', 'parameters', 'properties', 'reasoning_effort'] }]
        }
      },
      expectedMessage: 'Invalid tool parameter schema'
    }
  ])(
    'propagates unrelated secondary $label instead of restoring the original conflict error',
    async ({ status, payload, expectedMessage }) => {
      const requests: Record<string, unknown>[] = []
      const providerFetch: typeof fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)))
        if (requests.length === 1) {
          return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
        }
        return Response.json(payload, { status })
      }
      const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
      const model = await resolveLanguageModel(
        'openai-compatible',
        { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
        'gpt-6.3-astra',
        [observeChatBodyPlugin]
      )
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ enabled: false }),
        requestRepairRetries: 3
      })!

      const caught = await Promise.resolve(
        wrap(model).doGenerate({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }]
        })
      ).catch(getTerminalModelError)

      expect(requests).toHaveLength(2)
      expect(caught).toMatchObject({ statusCode: status, message: expectedMessage })
    }
  )

  it('propagates FastAPI 422 nested tool-schema property named reasoning_effort instead of restoring the original conflict error', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1) {
        return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
      }
      return Response.json(
        {
          detail: [
            {
              loc: ['body', 'tools', 0, 'function', 'parameters', 'properties', 'reasoning_effort'],
              msg: 'Input should be a valid dictionary'
            }
          ]
        },
        { status: 422 }
      )
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    const caught = await Promise.resolve(
      wrap(model).doGenerate({
        prompt: [],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }]
      })
    ).catch(getTerminalModelError)

    expect(requests).toHaveLength(2)
    expect(caught).toMatchObject({ statusCode: 422 })
    expect((caught as APICallError).message).not.toBe(defaultConflictRejection)
    expect((caught as APICallError).responseBody).toContain('Input should be a valid dictionary')
  })

  it('strips explicit reasoning_effort none on structured param=reasoning_effort conflict when outer repair cannot run', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push(body)
      if ('reasoning_effort' in body) {
        return Response.json(
          {
            error: {
              message: defaultConflictRejection,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-6.3-astra',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    await expect(
      wrap(model).doGenerate({
        prompt: [],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
        providerOptions: { 'openai-compatible': { reasoningEffort: 'none' } }
      })
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })

    expect(requests).toHaveLength(2)
    expect(requests[0].reasoning_effort).toBe('none')
    expect(requests[1]).not.toHaveProperty('reasoning_effort')
  })

  it('strips reasoning_effort high on structured param=reasoning_effort conflict when requestRepairRetries is 0', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push(body)
      if ('reasoning_effort' in body) {
        return Response.json(
          {
            error: {
              message: defaultConflictRejection,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-6.3-astra',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: true, maxAttempts: 0 }),
      requestRepairRetries: 0
    })!

    await expect(
      wrap(model).doGenerate({
        prompt: [],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
        providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
      })
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })

    expect(requests).toHaveLength(2)
    expect(requests[0].reasoning_effort).toBe('high')
    expect(requests[1]).not.toHaveProperty('reasoning_effort')
  })

  it('strips reasoning_effort via fallback after stream_options exhausts requestRepairRetries=1 in doStream', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push(body)
      const streamOptions = body.stream_options as { include_usage?: unknown } | undefined
      if (streamOptions?.include_usage === true) {
        return Response.json(
          { error: { message: "Unknown parameter: 'stream_options.include_usage'" } },
          { status: 400 }
        )
      }
      if ('reasoning_effort' in body) {
        return Response.json(
          {
            error: {
              message: defaultConflictRejection,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      return new Response(
        'data: {"id":"ok","object":"chat.completion.chunk","created":0,"model":"gpt-6.3-astra","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', includeUsage: true, fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: true, maxAttempts: 1 }),
      requestRepairRetries: 1
    })!

    const parts = await collectStream(
      (
        await wrap(model).doStream({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
          providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
        })
      ).stream
    )
    const text = parts
      .filter((part): part is { type: 'text-delta'; delta: string } => {
        return typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text-delta'
      })
      .map((part) => part.delta)
      .join('')

    expect(text).toBe('ok')
    expect(requests).toHaveLength(3)
    expect(requests[0].reasoning_effort).toBe('high')
    expect(requests[0].stream_options).toEqual({ include_usage: true })
    expect(requests[1].reasoning_effort).toBe('high')
    expect(requests[1]).not.toHaveProperty('stream_options')
    expect(requests[2]).not.toHaveProperty('reasoning_effort')
    expect(requests[2]).not.toHaveProperty('stream_options')
  })

  it('strips reasoning_effort via fallback after transient 503 exhausts retry budget in doGenerate', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push(body)
      if (requests.length === 1) {
        return Response.json(
          { error: { message: 'temporary outage' } },
          { status: 503, headers: { 'retry-after': '0.001' } }
        )
      }
      if ('reasoning_effort' in body) {
        return Response.json(
          {
            error: {
              message: defaultConflictRejection,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-6.3-astra',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: true, maxAttempts: 1 }),
      requestRepairRetries: 1
    })!

    await expect(
      wrap(model).doGenerate({
        prompt: [],
        tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
        providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
      })
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })

    expect(requests).toHaveLength(3)
    expect(requests[0].reasoning_effort).toBe('high')
    expect(requests[1].reasoning_effort).toBe('high')
    expect(requests[2]).not.toHaveProperty('reasoning_effort')
  })

  it('defers inner fallback to outer chatBodyRetry when retry budget still remains after stream_options repair', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push(body)
      const streamOptions = body.stream_options as { include_usage?: unknown } | undefined
      if (streamOptions?.include_usage === true) {
        return Response.json(
          { error: { message: "Unknown parameter: 'stream_options.include_usage'" } },
          { status: 400 }
        )
      }
      if (body.reasoning_effort === 'high') {
        return Response.json(
          {
            error: {
              message: defaultConflictRejection,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      if (body.reasoning_effort !== 'none') {
        return Response.json({ error: { message: 'expected reasoning_effort none' } }, { status: 400 })
      }
      return new Response(
        'data: {"id":"ok","object":"chat.completion.chunk","created":0,"model":"gpt-6.3-astra","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
    const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', includeUsage: true, fetch },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: true, maxAttempts: 2 }),
      requestRepairRetries: 2
    })!

    const parts = await collectStream(
      (
        await wrap(model).doStream({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
          providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
        })
      ).stream
    )
    const text = parts
      .filter((part): part is { type: 'text-delta'; delta: string } => {
        return typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text-delta'
      })
      .map((part) => part.delta)
      .join('')

    expect(text).toBe('ok')
    expect(requests).toHaveLength(3)
    expect(requests[0].reasoning_effort).toBe('high')
    expect(requests[0].stream_options).toEqual({ include_usage: true })
    expect(requests[1].reasoning_effort).toBe('high')
    expect(requests[1]).not.toHaveProperty('stream_options')
    expect(requests[2].reasoning_effort).toBe('none')
    expect(requests[2]).not.toHaveProperty('stream_options')
  })

  it('restores defer=true for a replacement API key after primary exhausts requestRepairRetries=1', async () => {
    const primaryRequests: Record<string, unknown>[] = []
    const backupRequests: Record<string, unknown>[] = []
    const providerFetchPrimary: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      primaryRequests.push(body)
      if (primaryRequests.length === 1) {
        return Response.json(
          { error: { message: "Unknown parameter: 'stream_options.include_usage'" } },
          { status: 400 }
        )
      }
      return Response.json({ error: { message: 'invalid api key' } }, { status: 401 })
    }
    const providerFetchBackup: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      backupRequests.push(body)
      if (body.reasoning_effort === 'high') {
        return Response.json(
          {
            error: {
              message: defaultConflictRejection,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      if (body.reasoning_effort !== 'none') {
        return Response.json({ error: { message: 'expected reasoning_effort none' } }, { status: 400 })
      }
      return new Response(
        'data: {"id":"ok","object":"chat.completion.chunk","created":0,"model":"gpt-6.3-astra","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
    const primaryModel = await resolveLanguageModel(
      'openai-compatible',
      {
        name: 'custom',
        apiKey: 'primary-key',
        baseURL: 'https://relay.test/v1',
        includeUsage: true,
        fetch: createCustomParamsFetch(
          withSseKeepaliveFilter(withReasoningParamFallback(providerFetchPrimary)),
          {},
          true
        )
      },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const backupModel = await resolveLanguageModel(
      'openai-compatible',
      {
        name: 'custom',
        apiKey: 'backup-key',
        baseURL: 'https://relay.test/v1',
        includeUsage: true,
        fetch: createCustomParamsFetch(
          withSseKeepaliveFilter(withReasoningParamFallback(providerFetchBackup)),
          {},
          true
        )
      },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(backupModel)],
      fallbacks: [],
      retryPolicy: policy({ enabled: true, maxAttempts: 1 }),
      requestRepairRetries: 1
    })!

    const parts = await collectStream(
      (
        await wrap(primaryModel).doStream({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
          providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
        })
      ).stream
    )
    const text = parts
      .filter((part): part is { type: 'text-delta'; delta: string } => {
        return typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text-delta'
      })
      .map((part) => part.delta)
      .join('')

    expect(text).toBe('ok')
    expect(primaryRequests.map((body) => body.reasoning_effort)).toEqual(['high', 'high'])
    expect(backupRequests.map((body) => body.reasoning_effort)).toEqual(['high', 'none'])
  })

  it('restores defer=true for a cross-model fallback after primary exhausts requestRepairRetries=1', async () => {
    const primaryRequests: Record<string, unknown>[] = []
    const fallbackRequests: Record<string, unknown>[] = []
    const providerFetchPrimary: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      primaryRequests.push(body)
      if (primaryRequests.length === 1) {
        return Response.json(
          { error: { message: "Unknown parameter: 'stream_options.include_usage'" } },
          { status: 400 }
        )
      }
      return Response.json({ error: { message: 'primary unavailable' } }, { status: 400 })
    }
    const providerFetchFallback: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      fallbackRequests.push(body)
      if (body.reasoning_effort === 'high') {
        return Response.json(
          {
            error: {
              message: defaultConflictRejection,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      if (body.reasoning_effort !== 'none') {
        return Response.json({ error: { message: 'expected reasoning_effort none' } }, { status: 400 })
      }
      return new Response(
        'data: {"id":"ok","object":"chat.completion.chunk","created":0,"model":"gpt-6.3-fallback","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
    const primaryModel = await resolveLanguageModel(
      'openai-compatible',
      {
        name: 'custom',
        apiKey: 'fixture',
        baseURL: 'https://relay.test/v1',
        includeUsage: true,
        fetch: createCustomParamsFetch(
          withSseKeepaliveFilter(withReasoningParamFallback(providerFetchPrimary)),
          {},
          true
        )
      },
      'gpt-6.3-astra',
      [observeChatBodyPlugin]
    )
    const fallbackModel = await resolveLanguageModel(
      'openai-compatible',
      {
        name: 'custom',
        apiKey: 'fixture',
        baseURL: 'https://relay.test/v1',
        includeUsage: true,
        fetch: createCustomParamsFetch(
          withSseKeepaliveFilter(withReasoningParamFallback(providerFetchFallback)),
          {},
          true
        )
      },
      'gpt-6.3-fallback',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [fallbackOf(fallbackModel)],
      retryPolicy: policy({ enabled: true, maxAttempts: 1 }),
      requestRepairRetries: 1
    })!

    const parts = await collectStream(
      (
        await wrap(primaryModel).doStream({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }],
          providerOptions: { 'openai-compatible': { reasoningEffort: 'high' } }
        })
      ).stream
    )
    const text = parts
      .filter((part): part is { type: 'text-delta'; delta: string } => {
        return typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text-delta'
      })
      .map((part) => part.delta)
      .join('')

    expect(text).toBe('ok')
    expect(primaryRequests).toHaveLength(2)
    expect(fallbackRequests.map((body) => body.reasoning_effort)).toEqual(['high', 'none'])
  })

  it.each([
    {
      label: 'HTTP 400 structured param=reasoning_effort generic message',
      status: 400,
      payload: { error: { param: 'reasoning_effort', message: 'Unsupported value' } }
    },
    {
      label: 'HTTP 422 code=reasoning_off_unsupported',
      status: 422,
      payload: { error: { code: 'reasoning_off_unsupported', message: 'Reasoning cannot be disabled.' } }
    },
    {
      label: 'HTTP 400 enum/value message',
      status: 400,
      payload: { error: { message: "Invalid value 'none' for 'reasoning_effort'" } }
    },
    {
      label: 'HTTP 422 serde message',
      status: 422,
      payload: { message: 'reasoning_effort: unknown variant `none`, expected one of `low`, `medium`, `high`' }
    },
    {
      label: 'HTTP 422 FastAPI validation detail',
      status: 422,
      payload: {
        detail: [{ loc: ['body', 'reasoning_effort'], msg: "Input should be 'low', 'medium' or 'high'", input: 'none' }]
      }
    },
    {
      label: 'HTTP 422 SDK error envelope with details[].loc',
      status: 422,
      payload: {
        error: {
          message: 'Validation failed',
          details: [{ loc: ['body', 'reasoning_effort'], input: 'none' }]
        }
      }
    },
    {
      label: 'HTTP 400 SDK error envelope with error.parameter',
      status: 400,
      payload: {
        error: {
          message: 'Unsupported value',
          parameter: 'reasoning_effort'
        }
      }
    },
    {
      label: 'HTTP 400 repeated conflict message',
      status: 400,
      payload: { error: { message: defaultConflictRejection } }
    }
  ])(
    'restores original conflict 400 when secondary error rejects injected none ($label)',
    async ({ status, payload }) => {
      const requests: Record<string, unknown>[] = []
      const providerFetch: typeof fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)))
        if (requests.length === 1) {
          return Response.json({ error: { message: defaultConflictRejection } }, { status: 400 })
        }
        return Response.json(payload, { status })
      }
      const fetch = createCustomParamsFetch(withSseKeepaliveFilter(withReasoningParamFallback(providerFetch)), {}, true)
      const model = await resolveLanguageModel(
        'openai-compatible',
        { name: 'custom', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
        'gpt-6.3-astra',
        [observeChatBodyPlugin]
      )
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ enabled: false }),
        requestRepairRetries: 3
      })!

      const caught = await Promise.resolve(
        wrap(model).doGenerate({
          prompt: [],
          tools: [{ type: 'function', name: 'fs_read', inputSchema: { type: 'object' } }]
        })
      ).catch(getTerminalModelError)

      expect(requests).toHaveLength(2)
      expect(caught).toMatchObject({ statusCode: 400, message: defaultConflictRejection })
    }
  )

  it.each([
    {
      envelope: 'nested error envelope',
      payload: {
        error: {
          message:
            "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
          type: 'invalid_request_error',
          param: 'max_tokens',
          code: 'unsupported_parameter'
        }
      }
    },
    {
      envelope: 'flat error envelope',
      payload: {
        message:
          "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead. (request id: req-1)",
        type: 'invalid_request_error',
        param: 'max_tokens',
        code: 'unsupported_parameter'
      }
    }
  ])('retries max_tokens rejection as max_completion_tokens once ($envelope)', async ({ payload }) => {
    const requests: Record<string, unknown>[] = []
    let failAll = false
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      requests.push(body)
      if (failAll || (requests.length === 1 && body.max_tokens != null)) {
        return Response.json(payload, { status: 400 })
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'relay-alias',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const fetch = createCustomParamsFetch(providerFetch, {}, true)
    const model = await resolveLanguageModel(
      'openai-compatible',
      { name: 'relay', apiKey: 'fixture', baseURL: 'https://relay.test/v1', fetch },
      'relay-alias',
      [observeChatBodyPlugin]
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    const wrapped = wrap(model)

    await expect(wrapped.doGenerate({ prompt: [], maxOutputTokens: 4096 })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })
    expect(requests).toHaveLength(2)
    const { max_tokens, ...expected } = requests[0]
    expect(max_tokens).toBe(4096)
    expect(requests[1]).toEqual({ ...expected, max_completion_tokens: 4096 })

    // A later independent call starts with the original request shape again.
    await expect(wrapped.doGenerate({ prompt: [], maxOutputTokens: 4096 })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })
    expect(requests[2]).toEqual(requests[0])

    // Repeated rejection after repair stops after one retry.
    requests.length = 0
    failAll = true
    await expect(
      Promise.resolve(wrapped.doGenerate({ prompt: [], maxOutputTokens: 4096 })).catch(getTerminalModelError)
    ).resolves.toMatchObject({
      statusCode: 400
    })
    expect(requests).toHaveLength(2)
    expect(requests[0].max_tokens).toBe(4096)
    expect(requests[1].max_completion_tokens).toBe(4096)
    expect(requests[1].max_tokens).toBeUndefined()
  })

  it.each([true, false])('repairs a dual-field rejection only when both fields were sent (%s)', async (bothSent) => {
    const requests: Record<string, unknown>[] = []
    const dualFieldError = "Setting 'max_tokens' and 'max_completion_tokens' at the same time is not supported."
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (!bothSent) delete body.max_tokens
      applyChatBodyRetry(body)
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
      observeChatBodyPlugin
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
    const params = signedContinuation(origin)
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

  it('restores primary attribution before reusing a key pool failure on the next step', async () => {
    const denied = vi.fn().mockRejectedValue(makeApiError(401))
    const backup = makeFakeLanguageModel('local', vi.fn().mockResolvedValue(okResult))
    const activations: string[] = []
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [async () => ({ model: makeFakeLanguageModel('primary', denied), providerId: 'primary' })],
      fallbacks: [async () => ({ model: backup, providerId: 'backup' })],
      onPrimaryActivated: () => activations.push('primary'),
      onFallbackActivated: ({ providerId }) => activations.push(providerId!),
      retryPolicy: policy()
    })!
    const model = wrap(makeFakeLanguageModel('primary', denied))
    await model.doGenerate({ prompt: [] })
    expect(activations.at(-1)).toBe('backup')
    activations.length = 0
    await model.doGenerate({ prompt: [] })
    expect(activations).toEqual(['primary', 'backup'])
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

  it.each([
    { responseHeaders: { 'Cherry-Error-Code': 'QUOTA_EXHAUSTED' } },
    { data: { error: { code: 'QUOTA_EXHAUSTED' } } },
    { responseBody: JSON.stringify({ error: { code: 'QUOTA_EXHAUSTED' } }) }
  ])('stops same-model retries for quota exhaustion via %j', async (details) => {
    const error = new APICallError({
      url: 'https://cloud.invalid',
      requestBodyValues: {},
      message: 'Quota exhausted',
      statusCode: 429,
      ...details
    })
    const request = vi.fn().mockRejectedValue(error)
    const model = wrapLanguageModel({
      model: makeFakeLanguageModel('chat', request, request),
      middleware: providerErrorBoundaryMiddleware
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy() })!
    for (const method of ['doStream', 'doGenerate'] as const) {
      request.mockClear()
      await expect(wrap(model)[method]({ prompt: [] })).rejects.toMatchObject({
        ...details,
        statusCode: 429,
        message: error.message,
        isRetryable: false
      })
      expect(request).toHaveBeenCalledTimes(1)
    }
  })

  it.each(['cherry-error-code', 'Cherry-Error-Code'])(
    'does not retry or fall back on a direct 409 conflict with a %s header',
    async (headerName) => {
      const primary = vi.fn().mockRejectedValue(
        new APICallError({
          message: 'The idempotent request cannot be accepted.',
          url: 'https://cloud.invalid/v1/messages',
          requestBodyValues: {},
          statusCode: 409,
          responseHeaders: { [headerName]: 'REQUEST_IN_PROGRESS' }
        })
      )
      const fallback = vi.fn().mockResolvedValue(okResult)
      const model = wrapLanguageModel({
        model: makeFakeLanguageModel('primary', primary, primary),
        middleware: providerErrorBoundaryMiddleware
      })
      const wrap = createRetryableWrap({
        fallbacks: [fallbackOf(makeFakeLanguageModel('backup', fallback, fallback))],
        retryPolicy: policy({ maxAttempts: 3 })
      })!
      for (const method of ['doGenerate', 'doStream'] as const) {
        primary.mockClear()
        fallback.mockClear()
        await expect(wrap(model)[method]({ prompt: [] })).rejects.toMatchObject({
          statusCode: 409,
          isRetryable: false
        })
        expect(primary).toHaveBeenCalledTimes(1)
        expect(fallback).not.toHaveBeenCalled()
      }
    }
  )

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

  it.each([409, 429])('keeps ordinary HTTP %i eligible for retry', async (statusCode) => {
    const error = new APICallError({
      url: 'https://provider.invalid',
      requestBodyValues: {},
      message: statusCode === 429 ? 'Rate limited' : 'Conflict',
      statusCode,
      responseBody: statusCode === 429 ? 'rate_limit_exceeded' : undefined,
      responseHeaders: { 'retry-after': '0.001' }
    })
    const generate = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(okResult)
    const model = wrapLanguageModel({
      model: makeFakeLanguageModel('chat', generate),
      middleware: providerErrorBoundaryMiddleware
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy() })!
    await expect(wrap(model).doGenerate({ prompt: [] })).resolves.toMatchObject({ content: okResult.content })
    expect(generate).toHaveBeenCalledTimes(2)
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

  it.each([
    {
      scenario: 'HTTP 400 enum list rejection',
      status: 400,
      body: JSON.stringify({
        error: {
          code: 'invalid_parameter_error',
          param: null,
          message: "developer is not one of ['system', 'assistant', 'user', 'tool', 'function']",
          type: 'invalid_request_error'
        }
      })
    },
    {
      scenario: 'HTTP 422 serde unknown variant rejection',
      status: 422,
      body: JSON.stringify({
        message:
          'Failed to deserialize the JSON body into the target type: messages[0].role: unknown variant `developer`, expected one of `system`, `user`, `assistant`, `tool`, `latest_reminder` at line 1 column 60',
        type: 'invalid_request_error',
        param: '',
        code: 'invalid_request_error'
      })
    },
    {
      scenario: 'HTTP 400 messages[0].role param rejection',
      status: 400,
      body: JSON.stringify({
        error: {
          message: "Unsupported value: 'developer'.",
          param: 'messages[0].role',
          type: 'invalid_request_error'
        }
      })
    },
    {
      scenario: 'HTTP 400 OpenAI unsupported_value model rejection (#5334)',
      status: 400,
      body: JSON.stringify({
        error: {
          message: "Unsupported value: 'messages[0].role' does not support 'developer' with this model.",
          type: 'invalid_request_error',
          param: 'messages[0].role',
          code: 'unsupported_value'
        }
      })
    },
    {
      scenario: 'HTTP 400 do not support role developer rejection (#9097)',
      status: 400,
      body: JSON.stringify({
        error: {
          message: 'do not support role developer for model gpt-oss-120b . support role: [system assistant user tool]'
        }
      })
    },
    {
      scenario: 'HTTP 422 Azure AI Foundry / Pydantic details rejection (#12682)',
      status: 422,
      body: JSON.stringify({
        error: {
          code: 'Invalid input',
          status: 422,
          message: 'invalid input error',
          details: [
            {
              type: 'enum',
              loc: ['body', 'messages', 0, 'role'],
              msg: "Input should be 'system', 'user', 'assistant' or 'tool'",
              input: 'developer',
              ctx: { expected: "'system', 'user', 'assistant' or 'tool'" }
            }
          ]
        }
      })
    },
    {
      scenario: 'HTTP 400 developer role in messages.role rejection (#20255)',
      status: 400,
      body: JSON.stringify({
        error: {
          message: 'developer role in messages.role is not supported'
        }
      })
    }
  ])('retries Chat Completions with role=system on $scenario', async ({ status, body }) => {
    const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = []
    const model = createOpenAI({
      apiKey: 'fixture',
      baseURL: 'https://relay.test/v1',
      fetch: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)))
        if (requests.length === 1) {
          return new Response(body, { status, headers: { 'Content-Type': 'application/json' } })
        }
        return Response.json({
          id: 'chatcmpl-retry',
          created: 0,
          model: 'o3',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered' }, finish_reason: 'stop' }]
        })
      }
    }).chat('o3')
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!

    await expect(
      wrap(model).doGenerate({
        prompt: [
          { role: 'system', content: 'Be terse.' },
          { role: 'user', content: [{ type: 'text', text: 'Hi' }] }
        ]
      })
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'Recovered' }] })
    expect(requests.map((req) => req.messages[0].role)).toEqual(['developer', 'system'])
  })

  it('bounds Chat Completions developer-role repair to one retry and ignores unrelated 400/422 errors', async () => {
    const requests: Array<{ messages: Array<{ role: string }> }> = []
    const makeModel = (status: number, body: Record<string, unknown>) =>
      createOpenAI({
        apiKey: 'fixture',
        baseURL: 'https://relay.test/v1',
        fetch: async (_url, init) => {
          requests.push(JSON.parse(String(init?.body)))
          return Response.json(body, { status })
        }
      }).chat('o3')
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy({ enabled: false }),
      requestRepairRetries: 3
    })!
    const callOptions: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] }
      ]
    }

    await expect(
      wrap(
        makeModel(400, { error: { message: "developer is not one of ['system', 'user', 'assistant']" } })
      ).doGenerate(callOptions)
    ).rejects.toBeDefined()
    expect(requests.map((req) => req.messages[0].role)).toEqual(['developer', 'system'])

    for (const [status, body] of [
      [422, { error: { message: 'temperature must be between 0 and 2' } }],
      // #2005: rejecting 'system' must not trigger developer -> system fallback.
      [
        400,
        {
          error: {
            message: "Unsupported value: 'messages[0].role' does not support 'system' with this model.",
            param: 'messages[0].role',
            code: 'unsupported_value'
          }
        }
      ],
      [
        422,
        {
          error: {
            message: 'invalid input error',
            details: [{ type: 'enum', loc: ['body', 'messages', 0, 'role'], input: 'system' }]
          }
        }
      ],
      [
        422,
        {
          error: {
            message: 'invalid input error',
            details: [{ type: 'string_type', loc: ['body', 'model'], input: 'developer' }]
          }
        }
      ]
    ] as const) {
      requests.length = 0
      await expect(wrap(makeModel(status, body)).doGenerate(callOptions)).rejects.toBeDefined()
      expect(requests).toHaveLength(1)
    }
  })

  it.each([false, true])(
    'retries Responses 422 developer rejection with instructions and Claude label=%s',
    async (labelClaudeCodeRuntimeContext) => {
      const requests: Array<{ instructions?: string; input: Array<{ role?: string; content?: unknown }> }> = []
      const model = createOpenAI({
        apiKey: 'fixture',
        baseURL: 'https://relay.test/v1',
        fetch: async (_url, init) => {
          requests.push(JSON.parse(String(init?.body)))
          if (requests.length === 1) {
            return Response.json(
              {
                message:
                  'Failed to deserialize the JSON body into the target type: input[0].role: unknown variant `developer`, expected one of `system`, `user`, `assistant`'
              },
              { status: 422 }
            )
          }
          return Response.json({
            id: 'resp-retry',
            object: 'response',
            created_at: 0,
            model: 'o3',
            status: 'completed',
            output: [
              {
                type: 'message',
                id: 'msg_1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'Recovered', annotations: [] }]
              }
            ],
            usage: { input_tokens: 10, output_tokens: 2 }
          })
        }
      }).responses('o3')
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy({ enabled: false }),
        requestRepairRetries: 3,
        labelClaudeCodeRuntimeContext
      })!

      await expect(
        wrap(model).doGenerate({
          prompt: [
            { role: 'system', content: 'Initial instructions.' },
            { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'Working' }] },
            { role: 'system', content: 'Task finished.' }
          ]
        })
      ).resolves.toMatchObject({ content: [{ type: 'text', text: 'Recovered' }] })

      expect(requests).toHaveLength(2)
      expect(requests[0].input[0]).toMatchObject({ role: 'developer', content: 'Initial instructions.' })
      expect(requests[1].instructions).toBe('Initial instructions.')
      expect(requests[1].input.at(-1)).toMatchObject({
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: labelClaudeCodeRuntimeContext ? 'Context from Claude Code runtime:\nTask finished.' : 'Task finished.'
          }
        ]
      })
    }
  )
})
