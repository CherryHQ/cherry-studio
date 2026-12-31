import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, InvalidResponseDataError } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AiCore from '@cherrystudio/model-runtime/runtime'
import { getSentryLogContext } from '@shared/utils/sentry'

import type { SingleStepTextParams } from '../runSingleStepText'

const mockCreateExecutor = vi.fn()
const mockCreateAgent = vi.fn()
const TEST_USAGE = {
  inputTokens: 1,
  outputTokens: 2,
  totalTokens: 3,
  inputTokenDetails: {},
  outputTokenDetails: {}
}

vi.mock('@main/ai/runtime/aiSdk/createAgent', () => ({
  createAgent: (...args: unknown[]) => mockCreateAgent(...args)
}))

vi.mock('@cherrystudio/model-runtime/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof AiCore>()),
  createExecutor: (...args: unknown[]) => mockCreateExecutor(...args)
}))

function baseParams(overrides: Partial<SingleStepTextParams> = {}): SingleStepTextParams {
  return {
    providerId: 'openai',
    providerSettings: {},
    modelId: 'test-model',
    ...overrides
  }
}

describe('runSingleStepText', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('classifies provider rejections vs internal defects and never constructs Agent', async () => {
    const { runSingleStepText } = await import('../runSingleStepText')

    for (const [error, reportable] of [
      [
        new APICallError({
          message: 'Unauthorized',
          url: 'https://provider.invalid',
          requestBodyValues: { prompt: 'private prompt' },
          statusCode: 401
        }),
        false
      ],
      [new TypeError('Cannot read network state'), true]
    ] as const) {
      mockMainLoggerService.error.mockClear()
      mockCreateExecutor.mockResolvedValue({ generateText: vi.fn().mockRejectedValue(error), streamText: vi.fn() })
      await expect(runSingleStepText(baseParams(), { prompt: 'hello' })).rejects.toBe(error)
      const entries = mockMainLoggerService.error.mock.calls.map(([, entry]) => entry)
      const reports = entries.map((entry) => getSentryLogContext({ ...entry, level: 'error' })).filter(Boolean)
      expect(reports).toHaveLength(reportable ? 1 : 0)
      expect(error).toHaveProperty('reportingHandled', true)
      expect(JSON.stringify(entries)).not.toContain('private prompt')
    }
    expect(mockCreateAgent).not.toHaveBeenCalled()
  })

  it('calls only onFinish and returns rawFinishReason when generation succeeds', async () => {
    const { runSingleStepText } = await import('../runSingleStepText')
    mockCreateExecutor.mockResolvedValue({
      generateText: vi.fn().mockResolvedValue({
        text: 'done',
        usage: TEST_USAGE,
        finishReason: 'stop',
        rawFinishReason: 'end_turn'
      }),
      streamText: vi.fn()
    })

    const calls: string[] = []
    const onFinish = vi.fn(() => void calls.push('finish'))
    const onError = vi.fn(() => {
      calls.push('error')
      return 'abort' as const
    })

    await expect(
      runSingleStepText(baseParams({ hookParts: [{ onFinish, onError }] }), { prompt: 'hello' })
    ).resolves.toEqual({
      text: 'done',
      usage: TEST_USAGE,
      finishReason: 'stop',
      rawFinishReason: 'end_turn'
    })
    expect(onFinish).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
    expect(calls).toEqual(['finish'])
  })

  it('routes a clean cancellation through onAbort even when generation resolves during the abort', async () => {
    const { runSingleStepText } = await import('../runSingleStepText')
    const abortError = Object.assign(new Error('cancelled'), { name: 'AbortError' })
    const controller = new AbortController()
    mockCreateExecutor.mockResolvedValue({
      generateText: vi.fn().mockImplementation(async () => {
        controller.abort(abortError)
        return { text: 'ignored', usage: TEST_USAGE, finishReason: 'stop' }
      }),
      streamText: vi.fn()
    })

    const calls: string[] = []
    const onAbort = vi.fn(() => void calls.push('abort'))
    const onFinish = vi.fn(() => void calls.push('finish'))
    const onError = vi.fn(() => {
      calls.push('error')
      return 'abort' as const
    })

    await expect(
      runSingleStepText(
        baseParams({ hookParts: [{ onAbort, onFinish, onError }] }),
        { prompt: 'hello' },
        controller.signal
      )
    ).rejects.toBe(abortError)
    expect(onAbort).toHaveBeenCalledOnce()
    expect(onFinish).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(calls).toEqual(['abort'])
  })

  it('streams text deltas and rejects incomplete or empty stream responses via onError', async () => {
    const { runSingleStepText } = await import('../runSingleStepText')
    const deltas: string[] = []
    mockCreateExecutor.mockResolvedValue({
      generateText: vi.fn(),
      streamText: vi.fn().mockResolvedValue({
        fullStream: (async function* () {
          yield { type: 'text-delta', text: 'hel' }
          yield { type: 'text-delta', text: 'lo' }
          yield { type: 'finish' }
        })(),
        text: Promise.resolve('hello'),
        usage: Promise.resolve(TEST_USAGE),
        finishReason: Promise.resolve('stop'),
        rawFinishReason: Promise.resolve(undefined)
      })
    })

    await expect(
      runSingleStepText(baseParams(), { prompt: 'hi' }, undefined, 'stream', (d) => deltas.push(d))
    ).resolves.toEqual({
      text: 'hello',
      usage: TEST_USAGE,
      finishReason: 'stop'
    })
    expect(deltas).toEqual(['hel', 'lo'])

    const onError = vi.fn()
    mockCreateExecutor.mockResolvedValue({
      generateText: vi.fn(),
      streamText: vi.fn().mockResolvedValue({
        fullStream: (async function* () {
          yield { type: 'text-delta', text: '   ' }
          yield { type: 'finish' }
        })(),
        text: Promise.resolve('   '),
        usage: Promise.resolve(TEST_USAGE),
        finishReason: Promise.resolve('stop'),
        rawFinishReason: Promise.resolve(undefined)
      })
    })

    await expect(
      runSingleStepText(baseParams({ hookParts: [{ onError }] }), { prompt: 'hi' }, undefined, 'stream')
    ).rejects.toBeInstanceOf(InvalidResponseDataError)
    expect(onError).toHaveBeenCalledOnce()
  })
})
