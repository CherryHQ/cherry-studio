import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, InvalidResponseDataError, RetryError, type Tool } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AiCore from '@cherrystudio/model-runtime/runtime'
import { getSentryLogContext } from '@shared/utils/sentry'

import { MissingFinishReasonError } from '../failureFacts'
import type { SingleStepStreamParams } from '../runSingleStepStream'

const mockCreateExecutor = vi.fn()
const mockCreateAgent = vi.fn()

vi.mock('@main/ai/runtime/aiSdk/createAgent', () => ({
  createAgent: (...args: unknown[]) => mockCreateAgent(...args)
}))

vi.mock('@cherrystudio/model-runtime/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof AiCore>()),
  createExecutor: (...args: unknown[]) => mockCreateExecutor(...args)
}))

function baseParams(overrides: Partial<SingleStepStreamParams> = {}): SingleStepStreamParams {
  return {
    providerId: 'openai',
    providerSettings: {},
    modelId: 'test-model',
    ...overrides
  }
}

describe('runSingleStepStream', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('strips tool execute, emits all fullStream parts, and invokes onStart/onFinish without Agent', async () => {
    const { runSingleStepStream } = await import('../runSingleStepStream')
    const streamText = vi.fn().mockResolvedValue({
      fullStream: (async function* () {
        yield { type: 'start' }
        yield { type: 'text-start', id: 't1' }
        yield { type: 'text-delta', id: 't1', text: 'hello' }
        yield { type: 'text-end', id: 't1' }
        yield {
          type: 'finish',
          finishReason: 'stop',
          rawFinishReason: 'stop',
          totalUsage: { inputTokens: 2, outputTokens: 3, totalTokens: 5, inputTokenDetails: {}, outputTokenDetails: {} }
        }
      })()
    })
    mockCreateExecutor.mockResolvedValue({ generateText: vi.fn(), streamText })

    const calls: string[] = []
    const onStart = vi.fn(() => void calls.push('start'))
    const onFinish = vi.fn(() => void calls.push('finish'))
    const onError = vi.fn(() => {
      calls.push('error')
      return 'abort' as const
    })
    const execute = vi.fn()
    const readTool = { description: 'Read', inputSchema: {}, execute } as unknown as Tool

    const { fullStream } = await runSingleStepStream(
      baseParams({
        tools: { read: readTool },
        hookParts: [{ onStart, onFinish, onError }]
      }),
      { messages: [{ role: 'user', content: 'hi' }] }
    )
    const parts = await Array.fromAsync(fullStream)

    expect(parts.map((part) => part.type)).toEqual(['start', 'text-start', 'text-delta', 'text-end', 'finish'])
    expect(streamText.mock.calls[0][0].tools.read.execute).toBeUndefined()
    expect(mockCreateAgent).not.toHaveBeenCalled()
    expect(calls).toEqual(['start', 'finish'])
    expect(onError).not.toHaveBeenCalled()
  })

  it('invokes hooks.onError once per failure when fullStream yields an error part', async () => {
    const { runSingleStepStream } = await import('../runSingleStepStream')
    const rootError = new APICallError({
      message: 'Rate limited',
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 429
    })
    const wrapped = new RetryError({
      message: 'Failed after retry',
      reason: 'maxRetriesExceeded',
      errors: [rootError]
    })
    mockCreateExecutor.mockResolvedValue({
      generateText: vi.fn(),
      streamText: vi.fn().mockResolvedValue({
        fullStream: (async function* () {
          yield { type: 'error', error: wrapped }
        })()
      })
    })

    const onFinish = vi.fn()
    const onError = vi.fn()
    const { fullStream } = await runSingleStepStream(baseParams({ hookParts: [{ onFinish, onError }] }), {
      messages: [{ role: 'user', content: 'hi' }]
    })
    const parts = await Array.fromAsync(fullStream)

    expect(parts).toEqual([{ type: 'error', error: rootError }])
    expect(onError).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledWith({ error: rootError })
    expect(onFinish).not.toHaveBeenCalled()
  })

  it('normalizes thrown MissingFinishReasonError and separates defects from provider errors', async () => {
    const { runSingleStepStream } = await import('../runSingleStepStream')
    const missingFinish = new InvalidResponseDataError({
      message: 'Response stream ended without a finish reason.',
      data: undefined
    })
    mockCreateExecutor.mockResolvedValue({
      generateText: vi.fn(),
      streamText: vi.fn().mockResolvedValue({
        fullStream: (async function* () {
          yield { type: 'start' }
          throw missingFinish
        })()
      })
    })

    const onError = vi.fn()
    const { fullStream } = await runSingleStepStream(
      baseParams({
        errorContext: { providerId: 'cherryin', modelId: 'claude-4' },
        hookParts: [{ onError }]
      }),
      { messages: [{ role: 'user', content: 'hi' }] }
    )
    const caught = await Array.fromAsync(fullStream).catch((error) => error)

    expect(caught).toBeInstanceOf(MissingFinishReasonError)
    expect((caught as MissingFinishReasonError).providerId).toBe('cherryin')
    expect((caught as MissingFinishReasonError).modelId).toBe('claude-4')
    expect(onError).toHaveBeenCalledOnce()

    mockMainLoggerService.error.mockClear()
    mockCreateExecutor.mockResolvedValue({
      generateText: vi.fn(),
      streamText: vi.fn().mockRejectedValue(new TypeError('Broken socket'))
    })
    await expect(runSingleStepStream(baseParams(), { messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      'Broken socket'
    )
    const reports = mockMainLoggerService.error.mock.calls
      .map(([, entry]) => getSentryLogContext({ ...entry, level: 'error' }))
      .filter(Boolean)
    expect(reports).toHaveLength(1)
  })

  it('routes signal abort to hooks.onAbort without calling onError or onFinish', async () => {
    const { runSingleStepStream } = await import('../runSingleStepStream')
    const abortReason = Object.assign(new Error('cancelled'), { name: 'AbortError' })
    const controller = new AbortController()
    mockCreateExecutor.mockResolvedValue({
      generateText: vi.fn(),
      streamText: vi.fn().mockResolvedValue({
        fullStream: (async function* () {
          controller.abort(abortReason)
          yield { type: 'abort' }
        })()
      })
    })

    const onAbort = vi.fn()
    const onFinish = vi.fn()
    const onError = vi.fn()
    const { fullStream } = await runSingleStepStream(
      baseParams({ hookParts: [{ onAbort, onFinish, onError }] }),
      { messages: [{ role: 'user', content: 'hi' }] },
      controller.signal
    )
    await Array.fromAsync(fullStream)

    expect(onAbort).toHaveBeenCalledOnce()
    expect(onFinish).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })
})
