import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV3 } from '@ai-sdk/provider'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import type { FallbackResolver } from '../createRetryableWrap'
import { createRetryableWrap } from '../createRetryableWrap'
import type { RetryPolicy } from '../retryPolicy'

function makeApiError(statusCode: number): APICallError {
  return new APICallError({
    message: `http ${statusCode}`,
    url: 'https://api.test/v1',
    requestBodyValues: {},
    statusCode,
    isRetryable: statusCode === 429 || statusCode >= 500
  })
}

function rateLimit(value: string) {
  return new APICallError({
    message: 'rate limited',
    statusCode: 429,
    url: 'https://fixture.invalid',
    requestBodyValues: {},
    responseHeaders: { 'retry-after': value }
  })
}

const okResult = {
  content: [{ type: 'text' as const, text: 'ok' }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  warnings: []
}

const toolCallResult = {
  content: [
    {
      type: 'tool-call' as const,
      toolCallId: 'tool-call-1',
      toolName: 'lookup',
      input: '{}'
    }
  ],
  finishReason: { unified: 'tool-calls' as const, raw: 'tool-calls' },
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

function fallbackOf(model: LanguageModelV3): FallbackResolver {
  return () => Promise.resolve({ model })
}

function policy(enabled: boolean): RetryPolicy {
  return { enabled, maxAttempts: 2, backoffEnabled: false, fallbackModelIds: [] }
}

describe('createRetryableWrap API key failover', () => {
  it('keeps provider text out of status and retry logs without changing the caller error', async () => {
    const marker = 'synthetic-private-diagnostic'
    const error = Object.assign(
      new APICallError({
        message: marker,
        statusCode: 401,
        url: 'https://fixture.invalid/' + marker,
        requestBodyValues: { prompt: marker },
        responseBody: marker
      }),
      { code: marker }
    )
    const events = vi.fn()
    const failure = Object.assign(new Error(marker), { name: marker })
    const logs = [mockMainLoggerService.info, mockMainLoggerService.warn, mockMainLoggerService.error]
    for (const log of logs) log.mockClear()
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('model', vi.fn().mockRejectedValue(failure)))],
      onRetryEvent: events,
      fallbacks: [],
      retryPolicy: policy(true)
    })!
    const model = wrap(makeFakeLanguageModel('model', vi.fn().mockRejectedValue(error)))
    await expect(model.doGenerate({ prompt: [] })).rejects.toMatchObject({ lastError: failure })
    expect(JSON.stringify(events.mock.calls)).not.toContain(marker)
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ state: 'retrying', reason: 'http 401' }))
    expect(mockMainLoggerService.error).toHaveBeenCalled()
    for (const log of logs)
      expect(JSON.stringify(log.mock.calls, (_k, v) => (v instanceof Error ? [v.message, v.name] : v))).not.toContain(
        marker
      )
  })

  it.each(['generate', 'stream'])(
    'skips an unavailable or route-mismatched candidate before %s dispatch',
    async (mode) => {
      const unavailable = vi.fn(async () => null)
      const wrong = vi.fn().mockResolvedValue(okResult)
      const correct = vi
        .fn()
        .mockResolvedValue(
          mode === 'stream' ? streamResult([{ type: 'text-delta', id: 'part', delta: 'ok' }]) : okResult
        )
      const primary = vi.fn().mockRejectedValue(makeApiError(401))
      const wrap = createRetryableWrap({
        primaryReplayRouteId: 'origin',
        apiKeyFallbacks: [
          unavailable,
          async () => ({ model: makeFakeLanguageModel('model', wrong, wrong), replayRouteId: 'other' }),
          async () => ({ model: makeFakeLanguageModel('model', correct, correct), replayRouteId: 'origin' })
        ],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const model = wrap(makeFakeLanguageModel('model', primary, primary))
      if (mode === 'stream')
        expect(await collectStream((await model.doStream({ prompt: [] })).stream)).toContainEqual(
          expect.objectContaining({ delta: 'ok' })
        )
      else await expect(model.doGenerate({ prompt: [] })).resolves.toMatchObject({ content: okResult.content })
      expect(primary).toHaveBeenCalledOnce()
      expect(unavailable).toHaveBeenCalledOnce()
      expect(wrong).not.toHaveBeenCalled()
      expect(correct).toHaveBeenCalledOnce()
    }
  )

  it.each(['generate', 'stream'])('rejects a configured fallback revoked during the wait before %s', async (mode) => {
    vi.useFakeTimers()
    try {
      let current = true
      const rejected = vi.fn().mockResolvedValue(mode === 'stream' ? streamResult([]) : okResult)
      const next = vi.fn().mockResolvedValue(mode === 'stream' ? streamResult([]) : okResult)
      const activated = vi.fn()
      const resolve = vi.fn(async () => ({
        model: makeFakeLanguageModel('retired', rejected, rejected),
        isCredentialCurrent: () => current
      }))
      const primary = vi.fn().mockRejectedValue(rateLimit('90'))
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [async () => null],
        fallbacks: [resolve, fallbackOf(makeFakeLanguageModel('next', next, next))],
        retryPolicy: policy(true),
        onFallbackActivated: activated
      })!
      const model = wrap(makeFakeLanguageModel('primary', primary, primary))
      const pending = mode === 'stream' ? model.doStream({ prompt: [] }) : model.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(89_999)
      expect(resolve).toHaveBeenCalledOnce()
      expect(activated).not.toHaveBeenCalled()
      current = false
      await vi.advanceTimersByTimeAsync(1)
      const result = await pending
      if ('stream' in result) await collectStream(result.stream)
      expect(rejected).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledOnce()
      expect(activated).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues to a configured model when the final local replacement goes stale during cooldown', async () => {
    vi.useFakeTimers()
    try {
      let enabled = true
      const stale = vi.fn().mockResolvedValue(okResult)
      const backup = vi.fn().mockResolvedValue(okResult)
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [
          async () => ({ model: makeFakeLanguageModel('primary', stale), isCredentialCurrent: () => enabled })
        ],
        fallbacks: [fallbackOf(makeFakeLanguageModel('backup', backup))],
        retryPolicy: policy(true)
      })!
      const primary = vi.fn().mockRejectedValue(rateLimit('90'))
      const model = wrap(makeFakeLanguageModel('primary', primary))
      const result = Promise.resolve(model.doGenerate({ prompt: [] })).catch(() => undefined)
      await vi.advanceTimersByTimeAsync(89_999)
      expect(backup).not.toHaveBeenCalled()
      enabled = false
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toMatchObject(okResult)
      expect(primary).toHaveBeenCalledOnce()
      expect(stale).not.toHaveBeenCalled()
      expect(backup).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for a fresh fallback error even when the previous cooldown has elapsed', async () => {
    vi.useFakeTimers()
    try {
      const firstBackup = vi.fn().mockResolvedValueOnce(toolCallResult).mockRejectedValueOnce(rateLimit('7'))
      const next = vi.fn().mockResolvedValue(okResult)
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [async () => null],
        fallbacks: [
          fallbackOf(makeFakeLanguageModel('backup', firstBackup)),
          fallbackOf(makeFakeLanguageModel('next', next))
        ],
        retryPolicy: policy(true)
      })!
      const model = wrap(makeFakeLanguageModel('primary', vi.fn().mockRejectedValue(rateLimit('90'))))
      const first = model.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(90_000)
      await first
      const followUp = model.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(6_999)
      expect(firstBackup).toHaveBeenCalledTimes(2)
      expect(next).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(next).toHaveBeenCalledOnce()
      await followUp
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not restart a spent relative cooldown on the next tool step', async () => {
    vi.useFakeTimers()
    try {
      const last = vi.fn().mockRejectedValue(rateLimit('90'))
      const backup = vi.fn().mockResolvedValueOnce(toolCallResult).mockResolvedValue(okResult)
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('primary', last))],
        fallbacks: [fallbackOf(makeFakeLanguageModel('backup', backup))],
        retryPolicy: policy(true)
      })!
      const primary = vi.fn().mockRejectedValue(makeApiError(401))
      const model = wrap(makeFakeLanguageModel('primary', primary))
      const first = model.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(89_999)
      expect(backup).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect((await first).content).toEqual(toolCallResult.content)
      const second = model.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(0)
      expect(backup).toHaveBeenCalledTimes(2)
      expect((await second).content).toEqual(okResult.content)
      expect(primary).toHaveBeenCalledOnce()
      expect(last).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['Sun, 06 Nov 1994 08:49:37 GMT', 'Sunday, 06-Nov-94 08:49:37 GMT', 'Sun Nov  6 08:49:37 1994'])(
    'observes the UTC Retry-After deadline for %s',
    async (value) => {
      vi.useFakeTimers({ now: Date.UTC(1994, 10, 6, 8, 48, 7) })
      try {
        const backup = vi.fn().mockResolvedValue(okResult)
        const wrap = createRetryableWrap({
          apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('primary', backup))],
          fallbacks: [],
          retryPolicy: policy(false)
        })!
        const model = wrap(makeFakeLanguageModel('primary', vi.fn().mockRejectedValue(rateLimit(value))))
        const result = model.doGenerate({ prompt: [] })
        await vi.advanceTimersByTimeAsync(89_999)
        expect(backup).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        await result
        expect(backup).toHaveBeenCalledOnce()
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('rechecks a cached replacement before the next tool step', async () => {
    let enabled = true
    const second = vi.fn().mockResolvedValue(toolCallResult)
    const third = vi.fn().mockResolvedValue(okResult)
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [
        async () => ({ model: makeFakeLanguageModel('model', second), isCredentialCurrent: () => enabled }),
        fallbackOf(makeFakeLanguageModel('model', third))
      ],
      fallbacks: [],
      retryPolicy: policy(true)
    })!
    const model = wrap(makeFakeLanguageModel('model', vi.fn().mockRejectedValue(makeApiError(401))))
    expect((await model.doGenerate({ prompt: [] })).content).toEqual(toolCallResult.content)
    enabled = false
    expect((await model.doGenerate({ prompt: [] })).content).toEqual(okResult.content)
    expect(second).toHaveBeenCalledOnce()
    expect(third).toHaveBeenCalledOnce()
  })

  it('does not activate a replacement revoked during the retry callback', async () => {
    let valid = true
    const retired = vi.fn().mockResolvedValue(okResult)
    const current = vi.fn().mockResolvedValue(okResult)
    const activated = vi.fn()
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [
        async () => ({ model: makeFakeLanguageModel('model', retired), isCredentialCurrent: () => valid }),
        fallbackOf(makeFakeLanguageModel('model', current))
      ],
      onRetryEvent: () => {
        valid = false
      },
      onFallbackActivated: activated,
      fallbacks: [],
      retryPolicy: policy(true)
    })!
    const model = wrap(makeFakeLanguageModel('model', vi.fn().mockRejectedValue(makeApiError(401))))
    await model.doGenerate({ prompt: [] })
    expect(retired).not.toHaveBeenCalled()
    expect(activated).toHaveBeenCalledOnce()
    expect(current).toHaveBeenCalledOnce()
  })

  it.each([401, 429, 503])(
    'respects a provider refusal on HTTP %s before attempting any fallback',
    async (statusCode) => {
      const refusal = new APICallError({
        message: 'do not repeat',
        statusCode,
        isRetryable: true,
        requestBodyValues: {},
        url: 'https://fixture.invalid',
        responseHeaders: { 'X-Should-Retry': 'False', 'retry-after-ms': '1' }
      })
      const primary = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue(okResult)
      const resolve = vi.fn(fallbackOf(makeFakeLanguageModel('model', vi.fn().mockResolvedValue(okResult))))
      const wrap = createRetryableWrap({ apiKeyFallbacks: [resolve], fallbacks: [resolve], retryPolicy: policy(true) })!
      await expect(wrap(makeFakeLanguageModel('model', primary)).doGenerate({ prompt: [] })).rejects.toBe(refusal)
      expect(primary).toHaveBeenCalledOnce()
      expect(resolve).not.toHaveBeenCalled()
    }
  )

  it('does not repair a rejected budget after an explicit no-retry instruction', async () => {
    const refusal = new APICallError({
      message: 'max_tokens must be at most 4096',
      statusCode: 400,
      requestBodyValues: { max_tokens: 8192 },
      url: 'https://fixture.invalid',
      responseHeaders: { 'x-should-retry': 'false' }
    })
    const primary = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue(okResult)
    const wrap = createRetryableWrap({ fallbacks: [], requestRepairRetries: 2, retryPolicy: policy(true) })!
    await expect(
      wrap(makeFakeLanguageModel('model', primary)).doGenerate({ prompt: [], maxOutputTokens: 8192 })
    ).rejects.toBe(refusal)
    expect(primary).toHaveBeenCalledOnce()
  })

  it('stops selection when cancelled during lazy resolution', async () => {
    const controller = new AbortController()
    const next = vi.fn(async () => null)
    const cause = new Error('cancelled locally')
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [
        async () => {
          controller.abort(cause)
          return null
        },
        next
      ],
      fallbacks: [next],
      retryPolicy: policy(true)
    })!
    const model = wrap(makeFakeLanguageModel('model', vi.fn().mockRejectedValue(makeApiError(401))))
    await expect(model.doGenerate({ prompt: [], abortSignal: controller.signal })).rejects.toBe(cause)
    expect(next).not.toHaveBeenCalled()
  })

  it('never sends an opaque tool continuation to another credential', async () => {
    const next = vi.fn(fallbackOf(makeFakeLanguageModel('model', vi.fn().mockResolvedValue(okResult))))
    const wrap = createRetryableWrap({
      primaryReplayRouteId: 'bound',
      apiKeyFallbacks: [next],
      fallbacks: [],
      retryPolicy: policy(true)
    })!
    const failure = makeApiError(401)
    const model = wrap(makeFakeLanguageModel('model', vi.fn().mockRejectedValue(failure)))
    await expect(
      model.doGenerate({
        prompt: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolCallId: 'one',
                toolName: 'lookup',
                input: {},
                providerOptions: { cherry: { replayRouteId: 'bound', replayBinding: 'opaque-state' } }
              }
            ]
          },
          {
            role: 'tool',
            content: [
              { type: 'tool-result', toolCallId: 'one', toolName: 'lookup', output: { type: 'text', value: 'done' } }
            ]
          }
        ]
      })
    ).rejects.toBe(failure)
    expect(next).not.toHaveBeenCalled()
  })

  it('cannot manufacture a stale-selection signal with a provider message', async () => {
    const refusal = Object.assign(new Error('The selected credential is no longer available.'), {
      name: 'StaleCredentialError',
      index: 0
    })
    const resolver = vi.fn(async () => null)
    const wrap = createRetryableWrap({ apiKeyFallbacks: [resolver], fallbacks: [], retryPolicy: policy(true) })!
    await expect(
      wrap(makeFakeLanguageModel('model', vi.fn().mockRejectedValue(refusal))).doGenerate({ prompt: [] })
    ).rejects.toBe(refusal)
    expect(resolver).not.toHaveBeenCalled()
  })

  it('does not reactivate the original key on a later step after exhausting unavailable candidates', async () => {
    const primary = vi.fn().mockRejectedValue(makeApiError(401))
    const gone = vi.fn(async () => null)
    const wrap = createRetryableWrap({ apiKeyFallbacks: [gone], fallbacks: [], retryPolicy: policy(false) })!
    const model = wrap(makeFakeLanguageModel('model', primary))
    for (let i = 0; i < 2; i++)
      await expect(model.doGenerate({ prompt: [] })).rejects.toMatchObject({ statusCode: 401 })
    expect(primary).toHaveBeenCalledOnce()
    expect(gone).toHaveBeenCalledOnce()
  })

  it.each([429, 503])('keeps the longest advertised cooldown for HTTP %s, beyond the SDK cap', async (statusCode) => {
    vi.useFakeTimers()
    try {
      const failure = new APICallError({
        message: 'temporary',
        statusCode,
        requestBodyValues: {},
        url: 'https://fixture.invalid',
        isRetryable: true,
        responseHeaders: { 'retry-after': '90', 'retry-after-ms': '1500' }
      })
      const first = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(okResult)
      const second = vi.fn().mockResolvedValue(okResult)
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('model', second))],
        fallbacks: [],
        retryPolicy: policy(true)
      })!
      const result = wrap(makeFakeLanguageModel('model', first)).doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(89999)
      expect(first).toHaveBeenCalledOnce()
      expect(second).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await expect(result).resolves.toMatchObject({ content: okResult.content })
      expect(first.mock.calls.length + second.mock.calls.length).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails over 401 and 429 across API keys even when model retry is disabled', async () => {
    const attempts: string[] = []
    const secondKeyGenerate = vi.fn(async () => {
      attempts.push('key-2')
      throw makeApiError(429)
    })
    const thirdKeyGenerate = vi.fn(async () => {
      attempts.push('key-3')
      return okResult
    })
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [
        fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate)),
        fallbackOf(makeFakeLanguageModel('same-model', thirdKeyGenerate))
      ],
      fallbacks: [],
      retryPolicy: policy(false)
    })
    const primaryGenerate = vi.fn(async () => {
      attempts.push('key-1')
      throw makeApiError(401)
    })

    const result = await wrap!(makeFakeLanguageModel('same-model', primaryGenerate)).doGenerate({ prompt: [] })

    expect(attempts).toEqual(['key-1', 'key-2', 'key-3'])
    expect(result.content).toEqual(okResult.content)
  })

  it('keeps the active key across tool-loop operations and advances only after another auth failure', async () => {
    const attempts: string[] = []
    const secondKeyGenerate = vi
      .fn<() => Promise<typeof okResult | typeof toolCallResult>>()
      .mockImplementationOnce(async () => {
        attempts.push('key-2')
        return toolCallResult
      })
      .mockImplementationOnce(async () => {
        attempts.push('key-2')
        throw makeApiError(429)
      })
    const thirdKeyGenerate = vi.fn(async () => {
      attempts.push('key-3')
      return okResult
    })
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [
        fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate)),
        fallbackOf(makeFakeLanguageModel('same-model', thirdKeyGenerate))
      ],
      fallbacks: [],
      retryPolicy: policy(false)
    })
    const primaryGenerate = vi.fn(async () => {
      attempts.push('key-1')
      throw makeApiError(401)
    })
    const wrapped = wrap!(makeFakeLanguageModel('same-model', primaryGenerate))

    const firstStep = await wrapped.doGenerate({ prompt: [] })
    const secondStep = await wrapped.doGenerate({ prompt: [] })

    expect(firstStep.content).toEqual(toolCallResult.content)
    expect(secondStep.content).toEqual(okResult.content)
    expect(attempts).toEqual(['key-1', 'key-2', 'key-2', 'key-3'])
  })

  it('does not reuse an exhausted last key in later tool-loop operations', async () => {
    const attempts: string[] = []
    const secondKeyGenerate = vi
      .fn<() => Promise<typeof okResult | typeof toolCallResult>>()
      .mockImplementationOnce(async () => {
        attempts.push('key-2')
        return toolCallResult
      })
      .mockImplementationOnce(async () => {
        attempts.push('key-2')
        throw makeApiError(429)
      })
      .mockImplementation(async () => {
        attempts.push('key-2')
        return okResult
      })
    const fallbackGenerate = vi
      .fn<() => Promise<typeof okResult | typeof toolCallResult>>()
      .mockImplementationOnce(async () => {
        attempts.push('fallback-model')
        return toolCallResult
      })
      .mockImplementationOnce(async () => {
        attempts.push('fallback-model')
        return okResult
      })
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
      fallbacks: [fallbackOf(makeFakeLanguageModel('fallback-model', fallbackGenerate))],
      retryPolicy: policy(true)
    })
    const primaryGenerate = vi.fn(async () => {
      attempts.push('key-1')
      throw makeApiError(401)
    })
    const wrapped = wrap!(makeFakeLanguageModel('same-model', primaryGenerate))

    const firstStep = await wrapped.doGenerate({ prompt: [] })
    const secondStep = await wrapped.doGenerate({ prompt: [] })
    const thirdStep = await wrapped.doGenerate({ prompt: [] })

    expect(firstStep.content).toEqual(toolCallResult.content)
    expect(secondStep.content).toEqual(toolCallResult.content)
    expect(thirdStep.content).toEqual(okResult.content)
    expect(attempts).toEqual(['key-1', 'key-2', 'key-2', 'fallback-model', 'fallback-model'])
  })

  it('tries each API key once before cross-model fallback without same-key backoff', async () => {
    const attempts: string[] = []
    const secondKeyGenerate = vi.fn(async () => {
      attempts.push('key-2')
      throw makeApiError(429)
    })
    const fallbackGenerate = vi.fn(async () => {
      attempts.push('fallback-model')
      return okResult
    })
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
      fallbacks: [fallbackOf(makeFakeLanguageModel('fallback-model', fallbackGenerate))],
      retryPolicy: policy(true)
    })
    const primaryGenerate = vi.fn(async () => {
      attempts.push('key-1')
      throw makeApiError(429)
    })

    await wrap!(makeFakeLanguageModel('same-model', primaryGenerate)).doGenerate({ prompt: [] })

    expect(attempts).toEqual(['key-1', 'key-2', 'fallback-model'])
  })

  it.each([
    { first: 400, second: 503, maxAttempts: 1, expected: [8192, 4096] },
    { first: 503, second: 400, maxAttempts: 3, expected: [8192, 8192, 4096] }
  ])(
    'shares replacement-key retries between budget and transient failures ($first then $second)',
    async ({ first, second, maxAttempts, expected }) => {
      const budgets: number[] = []
      const providerFetch: typeof fetch = async (_url, init) => {
        budgets.push(JSON.parse(String(init?.body)).max_tokens)
        const status = [first, second][budgets.length - 1]
        if (status) {
          const message = status === 400 ? 'max_tokens must be at most 4096' : 'temporary failure'
          return Response.json({ error: { message } }, { status, headers: { 'retry-after': '0.001' } })
        }
        return Response.json({
          id: 'answer',
          created: 0,
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop'
            }
          ]
        })
      }
      const primary = createOpenAI({
        apiKey: 'primary',
        fetch: async () => Response.json({ error: { message: 'invalid key' } }, { status: 401 })
      }).chat('gpt-4o')
      const replacement = createOpenAI({ apiKey: 'replacement', fetch: providerFetch }).chat('gpt-4o')
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(replacement)],
        retryPolicy: { ...policy(true), maxAttempts },
        requestRepairRetries: maxAttempts,
        fallbacks: []
      })!
      const result = wrap(primary).doGenerate({ prompt: [], maxOutputTokens: 8192 })
      if (maxAttempts === 1) await expect(result).rejects.toThrow()
      else await expect(result).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
      expect(budgets).toEqual(expected)
    }
  )

  it('retries a replacement key for transient errors before cross-model fallback', async () => {
    vi.useFakeTimers()
    try {
      const attempts: string[] = []
      const onRetryEvent = vi.fn()
      const secondKeyGenerate = vi
        .fn<() => Promise<typeof okResult>>()
        .mockImplementationOnce(async () => {
          attempts.push('key-2')
          throw makeApiError(503)
        })
        .mockImplementation(async () => {
          attempts.push('key-2')
          return okResult
        })
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        onRetryEvent,
        retryPolicy: policy(true)
      })
      const primaryGenerate = vi.fn(async () => {
        attempts.push('key-1')
        throw makeApiError(401)
      })

      const model = wrap!(makeFakeLanguageModel('same-model', primaryGenerate))
      const pending = model.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(2_000)
      await pending

      await model.doGenerate({ prompt: [] })
      expect(attempts).toEqual(['key-1', 'key-2', 'key-2', 'key-2'])
      expect(onRetryEvent).toHaveBeenCalledTimes(3)
      expect(onRetryEvent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ state: 'retrying', modelId: 'same-model', attempt: 2, reason: 'http 401' })
      )
      expect(onRetryEvent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ state: 'retrying', modelId: 'same-model', attempt: 2, reason: 'http 503' })
      )
      expect(onRetryEvent).toHaveBeenLastCalledWith({ state: 'settled' })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([401, 429])('continues key failover when replacement-key retry ends with HTTP %s', async (statusCode) => {
    vi.useFakeTimers()
    try {
      const attempts: string[] = []
      const secondKeyGenerate = vi
        .fn<() => Promise<typeof okResult>>()
        .mockImplementationOnce(async () => {
          attempts.push('key-2')
          throw makeApiError(503)
        })
        .mockImplementationOnce(async () => {
          attempts.push('key-2')
          throw makeApiError(statusCode)
        })
      const thirdKeyGenerate = vi.fn(async () => {
        attempts.push('key-3')
        return okResult
      })
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [
          fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate)),
          fallbackOf(makeFakeLanguageModel('same-model', thirdKeyGenerate))
        ],
        fallbacks: [],
        retryPolicy: policy(true)
      })
      const primaryGenerate = vi.fn(async () => {
        attempts.push('key-1')
        throw makeApiError(401)
      })

      const pending = wrap!(makeFakeLanguageModel('same-model', primaryGenerate)).doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(2_000)
      await pending

      expect(attempts).toEqual(['key-1', 'key-2', 'key-2', 'key-3'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves API key errors in order when every key fails', async () => {
    const firstError = makeApiError(401)
    const lastError = makeApiError(429)
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', vi.fn().mockRejectedValue(lastError)))],
      fallbacks: [],
      retryPolicy: policy(false)
    })
    const wrapped = wrap!(makeFakeLanguageModel('same-model', vi.fn().mockRejectedValue(firstError)))

    await expect(wrapped.doGenerate({ prompt: [] })).rejects.toMatchObject({ errors: [firstError, lastError] })
  })

  it.each([400, 503])('does not fail over API keys for HTTP %s', async (statusCode) => {
    const keyFallback = vi.fn(fallbackOf(makeFakeLanguageModel('same-model', vi.fn().mockResolvedValue(okResult))))
    const error = makeApiError(statusCode)
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [keyFallback],
      fallbacks: [],
      retryPolicy: policy(false)
    })
    const wrapped = wrap!(makeFakeLanguageModel('same-model', vi.fn().mockRejectedValue(error)))

    await expect(wrapped.doGenerate({ prompt: [] })).rejects.toBe(error)
    expect(keyFallback).not.toHaveBeenCalled()
  })

  it('fails over a stream error before content is emitted', async () => {
    const streamError = makeApiError(401)
    const fallbackStream = vi.fn().mockResolvedValue(
      streamResult([
        { type: 'text-delta', id: 'text', delta: 'ok' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: okResult.usage }
      ])
    )
    const primaryStream = vi.fn().mockResolvedValue(
      streamResult([
        { type: 'stream-start', warnings: [] },
        { type: 'error', error: streamError }
      ])
    )
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', vi.fn(), fallbackStream))],
      fallbacks: [],
      retryPolicy: policy(false)
    })

    const result = await wrap!(makeFakeLanguageModel('same-model', vi.fn(), primaryStream)).doStream({
      prompt: []
    })

    expect(await collectStream(result.stream)).toContainEqual(
      expect.objectContaining({ type: 'text-delta', delta: 'ok' })
    )
    expect(primaryStream).toHaveBeenCalledOnce()
    expect(fallbackStream).toHaveBeenCalledOnce()
  })

  it('does not fail over API keys after stream content has been emitted', async () => {
    const streamError = makeApiError(429)
    const fallbackStream = vi.fn().mockResolvedValue(streamResult([]))
    const primaryStream = vi.fn().mockResolvedValue(
      streamResult([
        { type: 'text-delta', id: 'text', delta: 'partial' },
        { type: 'error', error: streamError }
      ])
    )
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', vi.fn(), fallbackStream))],
      fallbacks: [],
      retryPolicy: policy(false)
    })
    const result = await wrap!(makeFakeLanguageModel('same-model', vi.fn(), primaryStream)).doStream({
      prompt: []
    })

    expect(await collectStream(result.stream)).toEqual([
      expect.objectContaining({ type: 'text-delta', delta: 'partial' }),
      { type: 'error', error: streamError }
    ])
    expect(fallbackStream).not.toHaveBeenCalled()
  })
})
