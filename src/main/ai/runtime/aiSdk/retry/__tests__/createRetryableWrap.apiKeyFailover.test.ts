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
})
