import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV3 } from '@ai-sdk/provider'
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

function makeRateLimited(headers: Record<string, string>): APICallError {
  return new APICallError({
    message: 'rate limited',
    url: 'https://api.test/v1',
    requestBodyValues: {},
    statusCode: 429,
    isRetryable: true,
    responseHeaders: headers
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
        expect.objectContaining({ state: 'retrying', modelId: 'same-model', attempt: 2, reason: 'http 401: http 401' })
      )
      expect(onRetryEvent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ state: 'retrying', modelId: 'same-model', attempt: 2, reason: 'http 503: http 503' })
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

  it('waits the advertised Retry-After before reusing the last rate-limited key', async () => {
    vi.useFakeTimers()
    try {
      const started = Date.now()
      const attempts: string[] = []
      const record = (name: string) => attempts.push(`${name}@${Date.now() - started}`)
      const primaryGenerate = vi.fn(async () => {
        record('key-1')
        throw makeRateLimited({ 'retry-after': '120' })
      })
      const secondKeyGenerate = vi
        .fn<() => Promise<typeof okResult>>()
        .mockImplementationOnce(async () => {
          record('key-2')
          throw makeRateLimited({ 'retry-after': '120' })
        })
        .mockImplementationOnce(async () => {
          record('key-2')
          return okResult
        })
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const pending = wrap(makeFakeLanguageModel('same-model', primaryGenerate)).doGenerate({ prompt: [] })

      await vi.advanceTimersByTimeAsync(119_999)
      expect(attempts).toEqual(['key-1@0', 'key-2@0'])

      await vi.advanceTimersByTimeAsync(1)
      const result = await pending

      expect(attempts).toEqual(['key-1@0', 'key-2@0', 'key-2@120000'])
      expect(result.content).toEqual(okResult.content)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['retry-after-ms', 1_500],
    ['retry-after as an HTTP date', 3_000]
  ])('honours %s from the last rate-limited key', async (header, expectedDelayMs) => {
    vi.useFakeTimers({ now: new Date('2026-12-13T00:00:00.000Z') })
    try {
      const started = Date.now()
      const attempts: string[] = []
      const record = (name: string) => attempts.push(`${name}@${Date.now() - started}`)
      const headers = (): Record<string, string> =>
        header === 'retry-after-ms'
          ? { 'retry-after-ms': String(expectedDelayMs) }
          : { 'retry-after': new Date(Date.now() + expectedDelayMs).toUTCString() }
      const primaryGenerate = vi.fn(async () => {
        record('key-1')
        throw makeRateLimited(headers())
      })
      const secondKeyGenerate = vi
        .fn<() => Promise<unknown>>()
        .mockImplementationOnce(async () => {
          record('key-2')
          throw makeRateLimited(headers())
        })
        .mockImplementationOnce(async () => {
          record('key-2')
          return okResult
        })
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const pending = wrap(makeFakeLanguageModel('same-model', primaryGenerate)).doGenerate({ prompt: [] })

      await vi.advanceTimersByTimeAsync(expectedDelayMs - 1)
      expect(attempts).toEqual(['key-1@0', 'key-2@0'])

      await vi.advanceTimersByTimeAsync(1)
      await pending

      expect(attempts).toEqual(['key-1@0', 'key-2@0', `key-2@${expectedDelayMs}`])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not wait when every key fails without a Retry-After hint', async () => {
    const primaryGenerate = vi.fn().mockRejectedValue(makeApiError(429))
    const secondKeyGenerate = vi.fn().mockRejectedValue(makeApiError(429))
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
      fallbacks: [],
      retryPolicy: policy(false)
    })!

    await expect(
      wrap(makeFakeLanguageModel('same-model', primaryGenerate)).doGenerate({ prompt: [] })
    ).rejects.toMatchObject({
      errors: [expect.anything(), expect.anything()]
    })
    expect(primaryGenerate).toHaveBeenCalledTimes(1)
    expect(secondKeyGenerate).toHaveBeenCalledTimes(1)
  })

  function makeQuotaRateLimited(headers: Record<string, string>) {
    return new APICallError({
      message: 'quota exhausted',
      url: 'https://api.test/v1',
      requestBodyValues: {},
      statusCode: 429,
      isRetryable: false,
      responseHeaders: headers
    })
  }

  async function settledOutcome<T>(pending: PromiseLike<T>) {
    let outcome: { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown } | undefined
    pending.then(
      (value) => {
        outcome = { status: 'fulfilled', value }
      },
      (reason) => {
        outcome = { status: 'rejected', reason }
      }
    )
    for (let index = 0; index < 20 && outcome === undefined; index += 1) {
      await vi.advanceTimersByTimeAsync(0)
    }
    return outcome
  }

  it.each([
    ['retry-after over five minutes', { 'retry-after': '300.001' }],
    ['retry-after-ms over five minutes', { 'retry-after-ms': '300001' }],
    ['malformed retry-after numeric prefix', { 'retry-after': '120seconds' }],
    ['malformed retry-after list', { 'retry-after': '1, 120' }],
    ['malformed retry-after-ms suffix', { 'retry-after-ms': '1500ms' }],
    ['malformed retry-after-ms with a valid fallback', { 'retry-after-ms': '1500ms', 'retry-after': '1' }],
    ['conflicting hints where milliseconds exceed the cap', { 'retry-after-ms': '600000', 'retry-after': '1' }]
  ])('fails fast on %s from the last rate-limited key', async (_label, headers) => {
    vi.useFakeTimers()
    try {
      const secondKeyGenerate = vi.fn().mockRejectedValue(makeRateLimited(headers))
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const outcome = await settledOutcome(
        wrap(makeFakeLanguageModel('same-model', vi.fn().mockRejectedValue(makeApiError(401)))).doGenerate({
          prompt: []
        })
      )

      expect(outcome).toMatchObject({ status: 'rejected' })
      expect(secondKeyGenerate).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails fast when an HTTP-date hint exceeds five minutes', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-13T00:00:00.000Z') })
    try {
      const secondKeyGenerate = vi
        .fn()
        .mockRejectedValue(makeRateLimited({ 'retry-after': new Date(Date.now() + 301_000).toUTCString() }))
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const outcome = await settledOutcome(
        wrap(makeFakeLanguageModel('same-model', vi.fn().mockRejectedValue(makeApiError(401)))).doGenerate({
          prompt: []
        })
      )

      expect(outcome).toMatchObject({ status: 'rejected' })
      expect(secondKeyGenerate).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('accepts a Retry-After exactly at the five-minute cap', async () => {
    vi.useFakeTimers()
    try {
      const started = Date.now()
      const attempts: string[] = []
      const record = (name: string) => attempts.push(`${name}@${Date.now() - started}`)
      const secondKeyGenerate = vi
        .fn<() => Promise<typeof okResult>>()
        .mockImplementationOnce(async () => {
          record('key-2')
          throw makeRateLimited({ 'retry-after': '300' })
        })
        .mockImplementationOnce(async () => {
          record('key-2')
          return okResult
        })
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const pending = wrap(
        makeFakeLanguageModel(
          'same-model',
          vi.fn(async () => {
            record('key-1')
            throw makeApiError(401)
          })
        )
      ).doGenerate({ prompt: [] })

      await vi.advanceTimersByTimeAsync(299_999)
      expect(attempts).toEqual(['key-1@0', 'key-2@0'])

      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(attempts).toEqual(['key-1@0', 'key-2@0', 'key-2@300000'])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['retry-after-ms', 300_000, () => ({ 'retry-after-ms': '300000' })],
    ['retry-after as an HTTP date', 300_000, () => ({ 'retry-after': new Date(Date.now() + 300_000).toUTCString() })]
  ])('accepts %s exactly at the five-minute cap', async (_label, expectedDelayMs, headers) => {
    vi.useFakeTimers({ now: new Date('2026-12-13T00:00:00.000Z') })
    try {
      const started = Date.now()
      const attempts: string[] = []
      const record = (name: string) => attempts.push(`${name}@${Date.now() - started}`)
      const secondKeyGenerate = vi
        .fn<() => Promise<typeof okResult>>()
        .mockImplementationOnce(async () => {
          record('key-2')
          throw makeRateLimited(headers())
        })
        .mockImplementationOnce(async () => {
          record('key-2')
          return okResult
        })
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const pending = wrap(
        makeFakeLanguageModel(
          'same-model',
          vi.fn(async () => {
            record('key-1')
            throw makeApiError(401)
          })
        )
      ).doGenerate({ prompt: [] })

      await vi.advanceTimersByTimeAsync(expectedDelayMs - 1)
      expect(attempts).toEqual(['key-1@0', 'key-2@0'])

      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(attempts).toEqual(['key-1@0', 'key-2@0', `key-2@${expectedDelayMs}`])
    } finally {
      vi.useRealTimers()
    }
  })

  it('prefers retry-after-ms over a conflicting retry-after value', async () => {
    vi.useFakeTimers()
    try {
      const started = Date.now()
      const attempts: string[] = []
      const record = (name: string) => attempts.push(`${name}@${Date.now() - started}`)
      const secondKeyGenerate = vi
        .fn<() => Promise<typeof okResult>>()
        .mockImplementationOnce(async () => {
          record('key-2')
          throw makeRateLimited({ 'retry-after-ms': '1500', 'retry-after': '600' })
        })
        .mockImplementationOnce(async () => {
          record('key-2')
          return okResult
        })
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const pending = wrap(
        makeFakeLanguageModel(
          'same-model',
          vi.fn(async () => {
            record('key-1')
            throw makeApiError(401)
          })
        )
      ).doGenerate({ prompt: [] })

      await vi.advanceTimersByTimeAsync(1499)
      expect(attempts).toEqual(['key-1@0', 'key-2@0'])

      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(attempts).toEqual(['key-1@0', 'key-2@0', 'key-2@1500'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not wait again for a cached exhausted key on a later tool step', async () => {
    vi.useFakeTimers()
    try {
      const attempts: string[] = []
      const secondKeyGenerate = vi.fn(async () => {
        attempts.push('key-2')
        throw makeRateLimited({ 'retry-after': '120' })
      })
      const fallbackGenerate = vi
        .fn<() => Promise<typeof okResult | typeof toolCallResult>>()
        .mockImplementationOnce(async () => {
          attempts.push('fallback')
          return toolCallResult
        })
        .mockImplementationOnce(async () => {
          attempts.push('fallback')
          return okResult
        })
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [fallbackOf(makeFakeLanguageModel('fallback-model', fallbackGenerate))],
        retryPolicy: policy(true)
      })!
      const primaryGenerate = vi.fn(async () => {
        attempts.push('key-1')
        throw makeApiError(401)
      })
      const wrapped = wrap(makeFakeLanguageModel('same-model', primaryGenerate))

      const first = wrapped.doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(120_000)
      await expect(first).resolves.toMatchObject({ content: toolCallResult.content })
      expect(attempts).toEqual(['key-1', 'key-2', 'key-2', 'fallback'])

      const outcome = await settledOutcome(wrapped.doGenerate({ prompt: [] }))
      expect(outcome).toMatchObject({ status: 'fulfilled', value: { content: okResult.content } })
      expect(attempts).toEqual(['key-1', 'key-2', 'key-2', 'fallback', 'fallback'])
      expect(secondKeyGenerate).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the replacement key transient budget when spending the delayed attempt', async () => {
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
          throw makeRateLimited({ 'retry-after': '120' })
        })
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
        retryPolicy: { ...policy(true), maxAttempts: 1 }
      })!
      const primaryGenerate = vi.fn(async () => {
        attempts.push('key-1')
        throw makeApiError(401)
      })
      const outcome = wrap(makeFakeLanguageModel('same-model', primaryGenerate))
        .doGenerate({ prompt: [] })
        .then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (error) => ({ status: 'rejected' as const, error })
        )

      await vi.advanceTimersByTimeAsync(122_000)
      const result = await outcome

      expect(result.status).toBe('rejected')
      expect(attempts).toEqual(['key-1', 'key-2', 'key-2', 'key-2'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps repaired request options when spending the delayed attempt on a replacement key', async () => {
    const budgets: number[] = []
    const replacementFetch: typeof fetch = async (_url, init) => {
      budgets.push(JSON.parse(String(init?.body)).max_tokens)
      const status = [400, 429, 503][budgets.length - 1]
      if (status === 400) {
        return Response.json({ error: { message: 'max_tokens must be at most 4096' } }, { status })
      }
      if (status === 429) {
        return Response.json({ error: { message: 'rate limited' } }, { status, headers: { 'retry-after': '0.01' } })
      }
      if (status === 503) {
        return Response.json(
          { error: { message: 'temporary failure' } },
          { status, headers: { 'retry-after': '0.001' } }
        )
      }
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const primary = createOpenAI({
      apiKey: 'primary',
      fetch: async () => Response.json({ error: { message: 'invalid key' } }, { status: 401 })
    }).chat('gpt-4o')
    const replacement = createOpenAI({ apiKey: 'replacement', fetch: replacementFetch }).chat('gpt-4o')
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [fallbackOf(replacement)],
      retryPolicy: { ...policy(true), maxAttempts: 1 },
      requestRepairRetries: 1,
      fallbacks: []
    })!

    await expect(wrap(primary).doGenerate({ prompt: [], maxOutputTokens: 8192 })).rejects.toThrow()
    expect(budgets).toEqual([8192, 4096, 4096])
  })

  it('does not wait to reuse a key after an explicitly non-retryable 429', async () => {
    vi.useFakeTimers()
    try {
      const secondKeyGenerate = vi.fn().mockRejectedValue(makeQuotaRateLimited({ 'retry-after': '120' }))
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const outcome = await settledOutcome(
        wrap(makeFakeLanguageModel('same-model', vi.fn().mockRejectedValue(makeApiError(401)))).doGenerate({
          prompt: []
        })
      )

      expect(outcome).toMatchObject({
        status: 'rejected',
        reason: {
          errors: [expect.anything(), expect.objectContaining({ statusCode: 429, isRetryable: false })]
        }
      })
      expect(secondKeyGenerate).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still rotates away from a non-retryable 429 to another key without waiting', async () => {
    vi.useFakeTimers()
    try {
      const secondKeyGenerate = vi.fn().mockResolvedValue(okResult)
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        retryPolicy: policy(false)
      })!
      const outcome = await settledOutcome(
        wrap(
          makeFakeLanguageModel('same-model', vi.fn().mockRejectedValue(makeQuotaRateLimited({ 'retry-after': '120' })))
        ).doGenerate({ prompt: [] })
      )

      expect(outcome).toMatchObject({ status: 'fulfilled', value: { content: okResult.content } })
      expect(secondKeyGenerate).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('emits retryFrom and retryAt before waiting on a pool-wide Retry-After 429', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(50_000)
      const onRetryEvent = vi.fn()
      const secondKeyGenerate = vi
        .fn()
        .mockRejectedValueOnce(makeRateLimited({ 'retry-after': '5' }))
        .mockResolvedValueOnce(okResult)
      const wrap = createRetryableWrap({
        apiKeyFallbacks: [fallbackOf(makeFakeLanguageModel('same-model', secondKeyGenerate))],
        fallbacks: [],
        onRetryEvent,
        retryPolicy: policy(false)
      })!
      const primaryGenerate = vi.fn().mockRejectedValueOnce(makeApiError(429))

      const pending = wrap(makeFakeLanguageModel('same-model', primaryGenerate)).doGenerate({ prompt: [] })
      await vi.advanceTimersByTimeAsync(0)

      expect(onRetryEvent).toHaveBeenCalledTimes(2)
      expect(onRetryEvent).toHaveBeenNthCalledWith(1, {
        state: 'retrying',
        modelId: 'same-model',
        attempt: 2,
        reason: 'http 429: http 429'
      })
      expect(onRetryEvent).toHaveBeenNthCalledWith(2, {
        state: 'retrying',
        modelId: 'same-model',
        attempt: 3,
        reason: 'http 429: rate limited',
        retryFrom: 50_000,
        retryAt: 55_000
      })

      await vi.advanceTimersByTimeAsync(5_000)
      const result = await pending
      expect(result.content).toEqual(okResult.content)
      expect(onRetryEvent).toHaveBeenCalledTimes(3)
      expect(onRetryEvent).toHaveBeenNthCalledWith(3, { state: 'settled' })
    } finally {
      vi.useRealTimers()
    }
  })
})

it.each([false, true])('keeps the working API key and resolver across streaming steps (retry=%s)', async (enabled) => {
  const primary = vi.fn(async () => {
    throw makeApiError(429)
  })
  const keyB = vi.fn(async () =>
    streamResult([
      { type: 'text-start', id: 'a' },
      { type: 'text-delta', id: 'a', delta: 'ok' },
      { type: 'text-end', id: 'a' }
    ])
  )
  const resolve = vi.fn(async () => ({ model: makeFakeLanguageModel('same-model', vi.fn(), keyB) }))
  const model = createRetryableWrap({ retryPolicy: policy(enabled), fallbacks: [], apiKeyFallbacks: [resolve] })!(
    makeFakeLanguageModel('same-model', vi.fn(), primary)
  )
  for (let i = 0; i < 3; i++) await collectStream((await model.doStream({ prompt: [] })).stream)
  expect(primary).toHaveBeenCalledOnce()
  expect(resolve).toHaveBeenCalledOnce()
  expect(keyB).toHaveBeenCalledTimes(3)
})

it('preserves exhausted-key stickiness and memoized model fallback across streaming steps', async () => {
  const primary = vi.fn(async () => {
    throw makeApiError(429)
  })
  const keyB = vi.fn(async () => {
    throw makeApiError(429)
  })
  const fallback = vi.fn(async () =>
    streamResult([
      { type: 'text-start', id: 'a' },
      { type: 'text-delta', id: 'a', delta: 'ok' },
      { type: 'text-end', id: 'a' }
    ])
  )
  const resolveKey = vi.fn(async () => ({ model: makeFakeLanguageModel('same-model', vi.fn(), keyB) }))
  const resolveModel = vi.fn(async () => ({ model: makeFakeLanguageModel('fallback-model', vi.fn(), fallback) }))
  const model = createRetryableWrap({
    retryPolicy: policy(true),
    fallbacks: [resolveModel],
    apiKeyFallbacks: [resolveKey]
  })!(makeFakeLanguageModel('same-model', vi.fn(), primary))
  for (let i = 0; i < 3; i++) await collectStream((await model.doStream({ prompt: [] })).stream)
  expect(primary).toHaveBeenCalledOnce()
  expect(keyB).toHaveBeenCalledOnce()
  expect(resolveKey).toHaveBeenCalledOnce()
  expect(resolveModel).toHaveBeenCalledOnce()
  expect(fallback).toHaveBeenCalledTimes(3)
})
