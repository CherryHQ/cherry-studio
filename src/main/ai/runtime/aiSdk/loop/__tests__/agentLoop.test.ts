import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, InvalidResponseDataError, type ModelMessage, RetryError, tool, type UIMessageChunk } from 'ai'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import type * as AiCore from '@cherrystudio/ai-core'
import {
  clearOutboundMediaVariantCacheForTest,
  hardOutboundPayloadCapFor,
  outboundMediaBudgetFor,
  RADEON_CLOUD_BODY_LIMIT
} from '@main/ai/messages/outboundMediaBudget'
import { PersistenceListener } from '@main/ai/streamManager/listeners/PersistenceListener'
import { pipeStreamLoop } from '@main/ai/streamManager/pipeStreamLoop'
import { serializeError } from '@main/ai/utils/serializeError'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { getSentryLogContext } from '@shared/utils/sentry'

import { createCustomParamsFetch } from '../../params/customParamsFetch'
import { markTrustedLocalToolTerminalFailure } from '../localToolTerminalOutcome'
import { createToolCallLimitStopCondition, trackSteerYieldStopCondition } from '../toolLoopTermination'
import type { AgentLoopParams } from '../types'

const mockCreateAgent = vi.fn()
const TEST_USAGE = {
  inputTokens: 1,
  outputTokens: 2,
  totalTokens: 3,
  inputTokenDetails: {},
  outputTokenDetails: {}
}

vi.mock('@cherrystudio/ai-core', async (importOriginal) => ({
  ...(await importOriginal<typeof AiCore>()),
  createExecutor: async () => {
    const mocked = await mockCreateAgent()
    return { streamText: mocked.stream, generateText: mocked.generate }
  },
  createAgent: (...args: unknown[]) => mockCreateAgent(...args)
}))

async function makeAgent(overrides: Partial<AgentLoopParams> = {}) {
  const { Agent } = await import('../../Agent')
  return new Agent({
    providerId: 'openai',
    providerSettings: {},
    modelId: 'test-model',
    ...overrides
  })
}

function mockStream(
  chunks: UIMessageChunk[],
  { steps = [], finishReason = 'stop' }: { steps?: unknown[]; finishReason?: string } = {}
): void {
  mockCreateAgent.mockResolvedValue({
    stream: vi.fn().mockResolvedValue({
      toUIMessageStream: () =>
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk)
            controller.close()
          }
        }),
      steps: Promise.resolve(steps),
      finishReason: Promise.resolve(finishReason)
    })
  })
}

describe('Agent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    clearOutboundMediaVariantCacheForTest()
  })

  it('fails streaming with the original adaptive-budget diagnostic and no completion when fallback is disabled', async () => {
    const actual = await vi.importActual<typeof AiCore>('@cherrystudio/ai-core')
    mockCreateAgent.mockImplementationOnce(actual.createAgent)
    const innerFetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}))
    const wrapped = createCustomParamsFetch(
      innerFetch,
      { thinking: { type: 'adaptive', budget_tokens: 2048 } },
      false,
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    )
    let original: unknown
    const fetch: typeof globalThis.fetch = async (input, init) => {
      try {
        return await wrapped(input, init)
      } catch (error) {
        original = error
        throw error
      }
    }
    const onFinish = vi.fn()
    const errors: Error[] = []
    const agent = await makeAgent({
      providerId: 'anthropic',
      modelId: 'claude-opus-4-6',
      providerSettings: { apiKey: 'dummy-key', fetch },
      options: { maxRetries: 0 },
      hookParts: [
        {
          onFinish,
          onError: ({ error }) => {
            errors.push(error)
            return 'abort'
          }
        }
      ]
    })
    const chunks: UIMessageChunk[] = []
    const consume = async () => {
      for await (const chunk of agent.stream(
        [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'probe' }] }],
        new AbortController().signal
      ))
        chunks.push(chunk)
    }
    const failure = await consume().catch((error: unknown) => error)
    expect(failure).toBe(original)
    expect(failure).toMatchObject({
      name: 'InvalidAdaptiveThinkingBudgetError',
      message:
        'Adaptive thinking does not accept budget_tokens. Remove thinking.budget_tokens, or use enabled thinking if the model supports it.'
    })
    expect(errors).toEqual([original])
    expect(chunks.some((chunk) => chunk.type === 'finish')).toBe(false)
    expect(onFinish).not.toHaveBeenCalled()
    expect(innerFetch).not.toHaveBeenCalled()
  })

  it('forwards provider-native URL sources to the UI stream', async () => {
    const source = {
      type: 'source-url' as const,
      sourceId: 'citation-0',
      url: 'https://example.com/source',
      title: 'Example source'
    }
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: ({ sendSources }: { sendSources?: boolean }) =>
          new ReadableStream({
            start(controller) {
              if (sendSources) controller.enqueue(source)
              controller.close()
            }
          }),
        steps: Promise.resolve([])
      })
    })

    const agent = await makeAgent()
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toEqual({ value: source, done: false })
    await expect(reader.read()).resolves.toEqual({ value: undefined, done: true })
  })

  it.each(['generate', 'stream'] as const)(
    'classifies provider rejections and internal defects at the %s boundary',
    async (mode) => {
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
        mockCreateAgent.mockResolvedValue({ [mode]: vi.fn().mockRejectedValue(error) })
        const agent = await makeAgent()
        const result =
          mode === 'generate'
            ? agent.generate({ prompt: 'hello' })
            : agent.stream([], new AbortController().signal).getReader().read()
        await expect(result).rejects.toBe(error)
        const entries = mockMainLoggerService.error.mock.calls.map(([, entry]) => entry)
        const reports = entries.map((entry) => getSentryLogContext({ ...entry, level: 'error' })).filter(Boolean)
        expect(reports).toHaveLength(reportable ? 1 : 0)
        expect(error).toHaveProperty('reportingHandled', true)
        expect(JSON.stringify(entries)).not.toContain('private prompt')
      }
    }
  )

  describe('generate', () => {
    it('routes a trusted terminal tool failure through onError without calling onFinish', async () => {
      const output = markTrustedLocalToolTerminalFailure({
        error: 'terminal failure',
        retryable: false,
        terminal: true,
        userMessage: 'Fix the configuration.',
        i18nKey: 'web_search_provider_unavailable'
      })
      mockCreateAgent.mockResolvedValue({
        generate: vi.fn().mockResolvedValue({
          text: '',
          usage: TEST_USAGE,
          steps: [
            {
              toolResults: [{ type: 'tool-result', toolCallId: 'tool-1', toolName: 'local_lookup', output }]
            }
          ]
        })
      })

      const calls: string[] = []
      const onFinish = vi.fn(() => void calls.push('finish'))
      const onError = vi.fn(() => {
        calls.push('error')
        return 'abort' as const
      })
      const agent = await makeAgent({ hookParts: [{ onFinish, onError }] })

      await expect(agent.generate({ prompt: 'hello' })).rejects.toMatchObject({
        name: 'ToolLoopTerminalError',
        message: 'Fix the configuration.',
        i18nKey: 'web_search_provider_unavailable'
      })
      expect(onFinish).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledOnce()
      expect(calls).toEqual(['error'])
    })

    it('routes an actually-triggered cap through onError without calling onFinish', async () => {
      const steps = [
        { toolResults: [] },
        { toolResults: [{ type: 'tool-result', toolCallId: 'tool-2', toolName: 'local_lookup', output: [] }] }
      ]
      const stopWhen = createToolCallLimitStopCondition(2)
      await stopWhen({ steps: steps as never })
      mockCreateAgent.mockResolvedValue({
        generate: vi.fn().mockResolvedValue({ text: '', usage: TEST_USAGE, steps })
      })

      const calls: string[] = []
      const onFinish = vi.fn(() => void calls.push('finish'))
      const onError = vi.fn(() => {
        calls.push('error')
        return 'abort' as const
      })
      const agent = await makeAgent({ options: { stopWhen }, hookParts: [{ onFinish, onError }] })

      await expect(agent.generate({ prompt: 'hello' })).rejects.toMatchObject({
        name: 'ToolLoopTerminalError',
        i18nKey: 'tool_call_limit_reached'
      })
      expect(onFinish).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledOnce()
      expect(calls).toEqual(['error'])
    })

    it('calls only onFinish when generation completes without a terminal outcome', async () => {
      const stopWhen = createToolCallLimitStopCondition(2)
      const steps = [{ toolResults: [] }]
      await expect(stopWhen({ steps: steps as never })).resolves.toBe(false)
      mockCreateAgent.mockResolvedValue({
        generate: vi.fn().mockResolvedValue({
          text: 'done',
          usage: TEST_USAGE,
          steps,
          finishReason: 'stop',
          rawFinishReason: 'end_turn'
        })
      })

      const calls: string[] = []
      const onFinish = vi.fn(() => void calls.push('finish'))
      const onError = vi.fn(() => {
        calls.push('error')
        return 'abort' as const
      })
      const agent = await makeAgent({ options: { stopWhen }, hookParts: [{ onFinish, onError }] })

      await expect(agent.generate({ prompt: 'hello' })).resolves.toEqual({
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
      const abortError = Object.assign(new Error('cancelled'), { name: 'AbortError' })
      const controller = new AbortController()
      mockCreateAgent.mockResolvedValue({
        generate: vi.fn().mockImplementation(async () => {
          controller.abort(abortError)
          return { text: 'ignored', usage: TEST_USAGE, steps: [] }
        })
      })

      const calls: string[] = []
      const onAbort = vi.fn(() => void calls.push('abort'))
      const onFinish = vi.fn(() => void calls.push('finish'))
      const onError = vi.fn(() => {
        calls.push('error')
        return 'abort' as const
      })
      const agent = await makeAgent({ hookParts: [{ onAbort, onFinish, onError }] })

      await expect(agent.generate({ prompt: 'hello' }, controller.signal)).rejects.toBe(abortError)
      expect(onAbort).toHaveBeenCalledOnce()
      expect(onFinish).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(calls).toEqual(['abort'])
    })
  })

  it('pairs a terminal API error with its original after an earlier tool error', async () => {
    const toolError = new Error('Invalid tool input')
    const apiError = new APICallError({
      message: 'Upstream unavailable',
      url: 'https://api.example.com/chat/completions',
      requestBodyValues: {},
      statusCode: 503,
      responseHeaders: {},
      responseBody: '',
      isRetryable: true
    })
    const uiOnError = vi.fn((onError: (error: unknown) => string, error: unknown) => onError(error))
    const cancelUiStream = vi.fn()

    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: (options: { onError: (error: unknown) => string }) => {
          const toolErrorText = uiOnError(options.onError, toolError)
          const apiErrorText = uiOnError(options.onError, apiError)
          return new ReadableStream({
            start(controller) {
              controller.enqueue({
                type: 'tool-input-error',
                toolCallId: 'tool-1',
                toolName: 'search',
                input: {},
                errorText: toolErrorText
              })
              controller.enqueue({ type: 'error', errorText: apiErrorText })
            },
            cancel: cancelUiStream
          })
        }
      })
    })

    const agent = await makeAgent()
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'tool-input-error' }, done: false })
    await expect(reader.read()).rejects.toBe(apiError)
    expect(uiOnError).toHaveBeenCalledTimes(2)
    expect(cancelUiStream).toHaveBeenCalledWith(apiError)
  })

  it('preserves an arrived provider error when the signal aborts after the error chunk is queued', async () => {
    const providerError = new APICallError({
      message: 'Upstream unavailable',
      url: 'https://api.example.com/chat/completions',
      requestBodyValues: {},
      statusCode: 503,
      responseHeaders: {},
      responseBody: '',
      isRetryable: true
    })
    const controller = new AbortController()

    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: (options: { onError: (error: unknown) => string }) =>
          new ReadableStream({
            start(streamController) {
              const errorText = options.onError(providerError)
              streamController.enqueue({ type: 'error', errorText })
              controller.abort(new Error('cancelled'))
            }
          })
      })
    })

    const onAbort = vi.fn()
    const onError = vi.fn()
    const agent = await makeAgent({ hookParts: [{ onAbort, onError }] })

    await expect(agent.stream([], controller.signal).getReader().read()).rejects.toBe(providerError)
    expect(onError).toHaveBeenCalledWith({ error: providerError })
    expect(onAbort).not.toHaveBeenCalled()
  })

  it('turns a terminal tool output into an error instead of forwarding a success finish', async () => {
    const output = markTrustedLocalToolTerminalFailure({
      error: 'Unsafe remote url',
      retryable: false,
      terminal: true,
      userMessage: 'Check the network connection.',
      i18nKey: 'web_lookup_network_error'
    })

    mockStream(
      [
        { type: 'tool-output-available', toolCallId: 'tool-1', output },
        { type: 'finish', finishReason: 'tool-calls' }
      ],
      {
        steps: [
          {
            toolResults: [{ type: 'tool-result', toolCallId: 'tool-1', toolName: 'web_fetch', output }]
          }
        ],
        finishReason: 'tool-calls'
      }
    )

    const agent = await makeAgent()
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'tool-output-available' }, done: false })
    await expect(reader.read()).rejects.toMatchObject({
      name: 'ToolLoopTerminalError',
      message: 'Check the network connection.',
      i18nKey: 'web_lookup_network_error'
    })
  })

  it('turns cap-triggered tool-loop completion into an explicit error', async () => {
    const steps = [
      { toolResults: [] },
      { toolResults: [{ type: 'tool-result', toolCallId: 'tool-2', toolName: 'web_fetch', output: [] }] }
    ]
    const stopWhen = createToolCallLimitStopCondition(2)
    await stopWhen({ steps: steps as never })

    mockStream([{ type: 'finish', finishReason: 'tool-calls' }], { steps, finishReason: 'tool-calls' })

    const agent = await makeAgent({ options: { stopWhen } })

    await expect(agent.stream([], new AbortController().signal).getReader().read()).rejects.toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'tool_call_limit_reached'
    })
  })

  it.each(['length', 'stop'] as const)(
    'persists streamed text with the correct %s outcome without SDK steps',
    async (finishReason) => {
      mockStream(
        [
          { type: 'text-start', id: 'a' },
          { type: 'text-delta', id: 'a', delta: 'Answer' },
          { type: 'text-end', id: 'a' },
          { type: 'finish', finishReason }
        ],
        { finishReason }
      )
      const onFinish = vi.fn()
      const agent = await makeAgent({ hookParts: [{ onFinish }] })
      const signal = new AbortController().signal
      const { finalMessage, threw } = await pipeStreamLoop(agent.stream([], signal), signal, { onChunk: vi.fn() })
      const persistAssistant = vi.fn()
      const listener = new PersistenceListener({
        topicId: 'topic',
        backend: { kind: 'sqlite', persistAssistant },
        onPersistFailed: vi.fn()
      })
      if (threw) await listener.onError({ status: 'error', finalMessage, error: serializeError(threw.error) })
      else await listener.onDone({ status: 'success', finalMessage })

      const text = { type: 'text', text: 'Answer' }
      if (finishReason === 'length') {
        const data = { name: 'OutputTokenLimitTerminalError', finishReason, i18nKey: 'output_token_limit_reached' }
        expect(persistAssistant.mock.calls[0][0]).toMatchObject({
          status: 'error',
          finalMessage: { parts: [text, { type: 'data-error', data }] }
        })
        expect(onFinish).not.toHaveBeenCalled()
      } else {
        expect(persistAssistant.mock.calls[0][0]).toMatchObject({ status: 'success', finalMessage: { parts: [text] } })
        expect(onFinish).toHaveBeenCalledOnce()
      }
    }
  )

  it('forwards length to the caller that owns the loop', async () => {
    const finish = { type: 'finish', finishReason: 'length' } as const
    mockStream([finish], { steps: [{ finishReason: 'length', toolResults: [] }], finishReason: 'length' })
    const agent = await makeAgent({ contextOwner: 'caller' })
    await expect(agent.stream([], new AbortController().signal).getReader().read()).resolves.toEqual({
      value: finish,
      done: false
    })
  })

  it('turns a content-filtered turn with no output into an error instead of an empty success', async () => {
    const steps = [{ finishReason: 'content-filter', text: '', toolCalls: [], toolResults: [] }]
    mockStream([{ type: 'finish', finishReason: 'content-filter' }], { steps, finishReason: 'content-filter' })

    const onFinish = vi.fn()
    const agent = await makeAgent({ hookParts: [{ onFinish }] })

    await expect(agent.stream([], new AbortController().signal).getReader().read()).rejects.toMatchObject({
      name: 'ContentFilterTerminalError',
      finishReason: 'content-filter'
    })
    expect(onFinish).not.toHaveBeenCalled()
  })

  it('keeps a content-filtered turn that already produced text as a completed reply', async () => {
    const steps = [{ finishReason: 'content-filter', text: 'Partial answer', toolCalls: [], toolResults: [] }]
    mockStream([{ type: 'finish', finishReason: 'content-filter' }], { steps, finishReason: 'content-filter' })

    const agent = await makeAgent()
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'finish' }, done: false })
    await expect(reader.read()).resolves.toEqual({ value: undefined, done: true })
  })

  it('commits a length finish cleanly when the final tool step yields to a queued steer', async () => {
    const finish = { type: 'finish', finishReason: 'length' } as const
    const steps = [{ finishReason: 'length', toolResults: [{ toolCallId: 'lookup', output: 'done' }] }]
    const stopWhen = trackSteerYieldStopCondition(() => true)
    await stopWhen({ steps: steps as never })
    mockStream([finish], { steps, finishReason: 'length' })
    const onFinish = vi.fn()
    const onError = vi.fn(() => 'abort' as const)
    const agent = await makeAgent({ options: { stopWhen }, hookParts: [{ onFinish, onError }] })
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toEqual({ value: finish, done: false })
    await expect(reader.read()).resolves.toEqual({ value: undefined, done: true })
    expect(onFinish).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it('forwards an approval finish at maxToolCalls=1 when the cap condition was not evaluated', async () => {
    const stopWhen = createToolCallLimitStopCondition(1)
    const steps = [{ toolResults: [] }]

    mockStream([{ type: 'finish', finishReason: 'tool-calls' }], { steps, finishReason: 'tool-calls' })

    const agent = await makeAgent({ options: { stopWhen } })
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'finish' }, done: false })
    await expect(reader.read()).resolves.toEqual({ value: undefined, done: true })
  })

  it('swallows hooks.onError exceptions so they do not become unhandled rejections', async () => {
    const apiError = new APICallError({
      message: 'Insufficient balance',
      url: 'https://api.example.com/chat/completions',
      requestBodyValues: {},
      statusCode: 402,
      responseHeaders: {},
      responseBody: '',
      isRetryable: false
    })

    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.error(apiError)
            }
          }),
        totalUsage: Promise.resolve({
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          inputTokenDetails: {},
          outputTokenDetails: {}
        }),
        steps: Promise.resolve([]),
        finishReason: Promise.resolve('error'),
        response: Promise.resolve({ id: 'r', modelId: 'p::m', timestamp: new Date(), messages: [] }),
        sources: Promise.resolve([])
      })
    })

    const unhandledErrors: unknown[] = []
    const onUnhandled = (err: unknown) => unhandledErrors.push(err)
    process.on('unhandledRejection', onUnhandled)

    try {
      const agent = await makeAgent({
        hookParts: [
          {
            onError: () => {
              throw new Error('hook bug — must not escape')
            }
          }
        ]
      })
      const stream = agent.stream([], new AbortController().signal)

      // The stream still aborts with the original error; the hook's throw
      // should be swallowed inside `invokeOnError`.
      await expect(stream.getReader().read()).rejects.toBe(apiError)

      // Give the event loop a tick to surface any unhandled rejections.
      await new Promise((resolve) => setImmediate(resolve))

      expect(unhandledErrors).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('usage observer emits a message-metadata chunk for each step.usage', async () => {
    const fakeStep1 = {
      stepType: 'tool-call',
      content: [],
      toolResults: [],
      finishReason: 'stop',
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 }
    }
    const fakeStep2 = {
      stepType: 'tool-call',
      content: [],
      toolResults: [],
      finishReason: 'stop',
      usage: { inputTokens: 2, outputTokens: 4, totalTokens: 6 }
    }

    mockCreateAgent.mockImplementation(
      async ({ agentSettings }: { agentSettings: { onStepFinish?: (s: unknown) => void | Promise<void> } }) => ({
        stream: vi.fn().mockImplementation(async () => {
          // AI SDK fires onStepFinish for each step from inside the stream.
          await agentSettings.onStepFinish?.(fakeStep1)
          await agentSettings.onStepFinish?.(fakeStep2)
          return {
            toUIMessageStream: () =>
              new ReadableStream({
                start(controller) {
                  controller.close()
                }
              }),
            totalUsage: Promise.resolve({
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              inputTokenDetails: {},
              outputTokenDetails: {}
            }),
            steps: Promise.resolve([fakeStep1, fakeStep2]),
            finishReason: Promise.resolve('stop'),
            response: Promise.resolve({ id: 'r', modelId: 'p::m', timestamp: new Date(), messages: [] }),
            sources: Promise.resolve([])
          }
        })
      })
    )

    const agent = await makeAgent()

    const stream = agent.stream([], new AbortController().signal)
    const reader = stream.getReader()
    const collectedMetadata: Array<Record<string, unknown>> = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.type === 'message-metadata') {
        collectedMetadata.push(value.messageMetadata as Record<string, unknown>)
      }
    }

    // Expect TWO metadata chunks (one per onStepFinish), with running cumulative sums.
    // contextTokens = last step's totalTokens (anchor for context-build truncation).
    expect(collectedMetadata).toEqual([
      { stats: { inputTokens: 3, outputTokens: 5, totalTokens: 8, contextTokens: 8 } },
      { stats: { inputTokens: 5, outputTokens: 9, totalTokens: 14, contextTokens: 6 } }
    ])
  })

  it('usage observer sums reasoningTokens (thoughtsTokens) across steps, not just the last', async () => {
    const fakeStep1 = {
      stepType: 'tool-call',
      content: [],
      toolResults: [],
      finishReason: 'stop',
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8, outputTokenDetails: { reasoningTokens: 10 } }
    }
    const fakeStep2 = {
      stepType: 'tool-call',
      content: [],
      toolResults: [],
      finishReason: 'stop',
      usage: { inputTokens: 2, outputTokens: 4, totalTokens: 6, outputTokenDetails: { reasoningTokens: 15 } }
    }

    mockCreateAgent.mockImplementation(
      async ({ agentSettings }: { agentSettings: { onStepFinish?: (s: unknown) => void | Promise<void> } }) => ({
        stream: vi.fn().mockImplementation(async () => {
          await agentSettings.onStepFinish?.(fakeStep1)
          await agentSettings.onStepFinish?.(fakeStep2)
          return {
            toUIMessageStream: () =>
              new ReadableStream({
                start(controller) {
                  controller.close()
                }
              }),
            totalUsage: Promise.resolve({
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              inputTokenDetails: {},
              outputTokenDetails: {}
            }),
            steps: Promise.resolve([fakeStep1, fakeStep2]),
            finishReason: Promise.resolve('stop'),
            response: Promise.resolve({ id: 'r', modelId: 'p::m', timestamp: new Date(), messages: [] }),
            sources: Promise.resolve([])
          }
        })
      })
    )

    const agent = await makeAgent()

    const stream = agent.stream([], new AbortController().signal)
    const reader = stream.getReader()
    const collectedMetadata: Array<Record<string, unknown>> = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.type === 'message-metadata') {
        collectedMetadata.push(value.messageMetadata as Record<string, unknown>)
      }
    }

    // reasoningTokens must accumulate alongside the summed output tokens.
    // contextTokens = last step's totalTokens (anchor for context-build truncation).
    expect(collectedMetadata).toEqual([
      {
        stats: {
          inputTokens: 3,
          outputTokens: 5,
          totalTokens: 8,
          contextTokens: 8,
          outputTokenDetails: { reasoningTokens: 10 }
        }
      },
      {
        stats: {
          inputTokens: 5,
          outputTokens: 9,
          totalTokens: 14,
          contextTokens: 6,
          outputTokenDetails: { reasoningTokens: 25 }
        }
      }
    ])
  })

  it('uses configured tools when converting replayed tool results', async () => {
    const aiSdkStream = vi.fn().mockResolvedValue({
      toUIMessageStream: () =>
        new ReadableStream({
          start(controller) {
            controller.close()
          }
        })
    })
    mockCreateAgent.mockResolvedValue({ stream: aiSdkStream })

    const imageData = 'A'.repeat(1024)
    const screenshot = tool({
      inputSchema: z.object({}),
      toModelOutput: () => ({ type: 'text', value: '[Image: image/png, delivered to user]' })
    })
    const agent = await makeAgent({ tools: { screenshot } })
    const reader = agent
      .stream(
        [
          {
            id: 'a1',
            role: 'assistant',
            parts: [
              {
                type: 'tool-screenshot',
                toolCallId: 'call-1',
                state: 'output-available',
                input: {},
                output: { content: [{ type: 'image', data: imageData, mimeType: 'image/png' }] }
              }
            ]
          },
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'continue' }] }
        ],
        new AbortController().signal
      )
      .getReader()
    while (!(await reader.read()).done) {
      /* drain to completion */
    }

    const modelMessages = aiSdkStream.mock.calls[0][0].messages
    expect(modelMessages[1].content[0].output).toEqual({
      type: 'text',
      value: '[Image: image/png, delivered to user]'
    })
    expect(JSON.stringify(modelMessages)).not.toContain(imageData)
  })

  it('relocates a new in-loop tool-result image before the next OpenAI-wire step', async () => {
    mockStream([])
    const agent = await makeAgent({
      mediaCapabilities: { image: true, video: false, audio: false },
      toolResultMediaCapabilities: { image: false, video: false, audio: false }
    })
    const reader = agent.stream([], new AbortController().signal).getReader()
    while (!(await reader.read()).done) {
      /* drain to completion */
    }

    const prepareStep = mockCreateAgent.mock.calls[0][0].agentSettings.prepareStep as (options: {
      messages: ModelMessage[]
    }) => Promise<{ messages?: ModelMessage[] } | undefined>
    const result = await prepareStep({
      messages: [
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'mcp_resource_read',
              output: {
                type: 'content',
                value: [{ type: 'image-data', data: 'BASE64', mediaType: 'image/png' }]
              }
            }
          ]
        }
      ]
    })

    expect(result?.messages?.map((message) => message.role)).toEqual(['tool', 'user'])
    expect(result?.messages?.[1]).toEqual({
      role: 'user',
      providerOptions: { cherry: { toolResultMedia: true } },
      content: [
        { type: 'text', text: '[tool-result attachment call_id="call-1" image=1]' },
        { type: 'image', image: 'BASE64', mediaType: 'image/png' }
      ]
    })
  })

  it('fits routed automation screenshots at exact 2600x1600 geometry in both prepareStep and Agent.generate under hardBodyLimit', async () => {
    const raw = Buffer.alloc(2600 * 1600 * 3)
    let seed = 12345
    for (let pixel = 0; pixel < 2600 * 1600; pixel++) {
      const x = pixel % 2600
      const y = Math.floor(pixel / 2600)
      const vals = [(x * 255) / 2600, (y * 255) / 1600, 128]
      for (let c = 0; c < 3; c++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff
        raw[pixel * 3 + c] = Math.max(0, Math.min(255, Math.round(vals[c]) + ((seed >> 16) % 24) - 12))
      }
    }
    const widePngB64 = (
      await sharp(raw, { raw: { width: 2600, height: 1600, channels: 3 } })
        .png()
        .toBuffer()
    ).toString('base64')
    const hardCap = hardOutboundPayloadCapFor(RADEON_CLOUD_BODY_LIMIT)
    expect(widePngB64.length).toBeGreaterThan(hardCap)

    const generateSpy = vi.fn().mockResolvedValue({
      text: 'clicked button',
      usage: TEST_USAGE,
      finishReason: 'stop',
      steps: []
    })
    mockCreateAgent.mockResolvedValue({
      generate: generateSpy,
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(c) {
              c.close()
            }
          }),
        steps: Promise.resolve([]),
        finishReason: Promise.resolve('stop')
      })
    })

    const radeonBudget = {
      bodyLimit: RADEON_CLOUD_BODY_LIMIT,
      hardBodyLimit: RADEON_CLOUD_BODY_LIMIT,
      budget: outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT)
    }
    const agent = await makeAgent({
      mediaCapabilities: { image: true, video: false, audio: false },
      toolResultMediaCapabilities: { image: false, video: false, audio: false },
      mediaBudget: radeonBudget
    })

    const inputMessages: ModelMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-obs-wide',
            toolName: 'automation_repl',
            output: {
              type: 'content',
              value: [
                {
                  type: 'text',
                  text: '1 earlier observations were OMITTED; only the latest 32 are retained.\nOBSERVATION obs-2\n{"width":2600,"height":1600}'
                },
                { type: 'image-data', data: widePngB64, mediaType: 'image/png' }
              ]
            }
          }
        ]
      }
    ]

    // 1. Non-streaming Agent.generate pre-fits messages before dispatching to execution.generate.
    await agent.generate({ messages: inputMessages })
    expect(generateSpy).toHaveBeenCalledOnce()
    const generatedMessages = generateSpy.mock.calls[0][0].messages as ModelMessage[]
    expect(Buffer.byteLength(JSON.stringify(generatedMessages), 'utf8')).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)
    const genUserParts = generatedMessages[1].content as Array<{ type: string; image?: string }>
    const genImage = genUserParts.find((part) => part.type === 'image')!
    const genMeta = await sharp(Buffer.from(genImage.image!, 'base64')).metadata()
    expect([genMeta.width, genMeta.height]).toEqual([2600, 1600])

    // 2. Streaming tool-loop prepareStep enforces the exact same geometry-preserving hard cap.
    const prepareStep = mockCreateAgent.mock.calls[0][0].agentSettings.prepareStep as (options: {
      messages: ModelMessage[]
    }) => Promise<{ messages?: ModelMessage[] } | undefined>
    const stepPrepared = await prepareStep({ messages: inputMessages })
    const stepUserParts = stepPrepared!.messages![1].content as Array<{ type: string; image?: string }>
    const stepImage = stepUserParts.find((part) => part.type === 'image')!
    const stepMeta = await sharp(Buffer.from(stepImage.image!, 'base64')).metadata()
    expect([stepMeta.width, stepMeta.height]).toEqual([2600, 1600])
  })

  // ── Abort mid-stream: remaining chunks are dropped and the writer closes cleanly ──
  it('stops forwarding and closes (not errors) when the signal aborts mid-stream', async () => {
    let srcController!: ReadableStreamDefaultController<unknown>
    const source = new ReadableStream({
      start(c) {
        srcController = c
      }
    })
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({ toUIMessageStream: () => source })
    })

    const onAbort = vi.fn()
    const onError = vi.fn()
    const controller = new AbortController()
    const agent = await makeAgent({ hookParts: [{ onAbort, onError }] })
    const reader = agent.stream([], controller.signal).getReader()

    // First chunk forwards normally.
    const chunk1 = { type: 'text-delta', id: 't1', delta: 'hello' }
    srcController.enqueue(chunk1)
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(first.value).toEqual(chunk1)

    // Abort, then push another chunk: the loop must drop it and close the stream.
    controller.abort()
    srcController.enqueue({ type: 'text-delta', id: 't1', delta: 'dropped' })

    const next = await reader.read()
    expect(next.done).toBe(true)
    // Abort is not an error: onError must not fire on the abort path.
    expect(onAbort).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it('lets abort beat a final finish suspended by downstream backpressure', async () => {
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'finish', finishReason: 'stop' })
              controller.close()
            }
          }),
        steps: Promise.resolve([])
      })
    })

    const controller = new AbortController()
    const onAbort = vi.fn()
    const onError = vi.fn()
    const onFinish = vi.fn()
    const writeSpy = vi.spyOn(WritableStreamDefaultWriter.prototype, 'write')
    try {
      const agent = await makeAgent({ hookParts: [{ onAbort, onError, onFinish }] })
      const stream = agent.stream([], controller.signal)

      // Do not read yet: the TransformStream's readable high-water mark is
      // zero, so the final finish write remains suspended by backpressure.
      await vi.waitFor(() =>
        expect(writeSpy.mock.calls.some(([chunk]) => (chunk as { type?: string }).type === 'finish')).toBe(true)
      )
      controller.abort(new Error('cancelled'))

      await expect(stream.getReader().read()).resolves.toEqual({ value: undefined, done: true })
      await vi.waitFor(() => expect(onAbort).toHaveBeenCalledOnce())
      expect(onFinish).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
    } finally {
      writeSpy.mockRestore()
    }
  })

  it('closes cleanly when abort rejects SDK metadata after the UI stream drains', async () => {
    const abortError = new Error('cancelled')
    let rejectSteps!: (error: unknown) => void
    let metadataAccessed!: () => void
    const didAccessMetadata = new Promise<void>((resolve) => {
      metadataAccessed = resolve
    })
    const steps = new Promise<never>((_resolve, reject) => {
      rejectSteps = reject
    })

    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.close()
            }
          }),
        get steps() {
          metadataAccessed()
          return steps
        }
      })
    })

    const onAbort = vi.fn()
    const onError = vi.fn()
    const controller = new AbortController()
    const agent = await makeAgent({ hookParts: [{ onAbort, onError }] })
    const reader = agent.stream([], controller.signal).getReader()
    const read = reader.read()

    await didAccessMetadata
    controller.abort(abortError)
    rejectSteps(abortError)

    await expect(read).resolves.toEqual({ value: undefined, done: true })
    expect(onAbort).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it('preserves a real metadata error when cancellation races with that failure', async () => {
    const providerError = new Error('provider failed')
    let rejectSteps!: (error: unknown) => void
    let metadataAccessed!: () => void
    const didAccessMetadata = new Promise<void>((resolve) => {
      metadataAccessed = resolve
    })
    const steps = new Promise<never>((_resolve, reject) => {
      rejectSteps = reject
    })

    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.close()
            }
          }),
        get steps() {
          metadataAccessed()
          return steps
        }
      })
    })

    const onError = vi.fn()
    const controller = new AbortController()
    const agent = await makeAgent({ hookParts: [{ onError }] })
    const read = agent.stream([], controller.signal).getReader().read()

    await didAccessMetadata
    controller.abort(new Error('cancelled'))
    rejectSteps(providerError)

    await expect(read).rejects.toBe(providerError)
    expect(onError).toHaveBeenCalledWith({ error: providerError })
  })

  // ── writerSettled guard: the terminal signal is emitted exactly once per outcome ──
  it('settles the writer exactly once (close, never abort) on a clean drain', async () => {
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(c) {
              c.close()
            }
          })
      })
    })

    const closeSpy = vi.spyOn(WritableStreamDefaultWriter.prototype, 'close')
    const abortSpy = vi.spyOn(WritableStreamDefaultWriter.prototype, 'abort')
    try {
      const agent = await makeAgent()
      const reader = agent.stream([], new AbortController().signal).getReader()
      while (!(await reader.read()).done) {
        /* drain to completion */
      }

      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(abortSpy).not.toHaveBeenCalled()
    } finally {
      closeSpy.mockRestore()
      abortSpy.mockRestore()
    }
  })

  it('settles the writer exactly once (abort, never close) when the read loop errors', async () => {
    const err = new Error('stream blew up')
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(c) {
              c.error(err)
            }
          })
      })
    })

    const onError = vi.fn()
    const closeSpy = vi.spyOn(WritableStreamDefaultWriter.prototype, 'close')
    const abortSpy = vi.spyOn(WritableStreamDefaultWriter.prototype, 'abort')
    try {
      const agent = await makeAgent({ hookParts: [{ onError }] })
      const reader = agent.stream([], new AbortController().signal).getReader()

      await expect(reader.read()).rejects.toBe(err)
      // Let the IIFE's catch (invokeOnError + settleWriter) run.
      await new Promise((resolve) => setImmediate(resolve))

      expect(onError).toHaveBeenCalledTimes(1)
      expect(abortSpy).toHaveBeenCalledTimes(1)
      expect(closeSpy).not.toHaveBeenCalled()
    } finally {
      closeSpy.mockRestore()
      abortSpy.mockRestore()
    }
  })

  it('keeps a structured stream failure raw internally but projects it for hooks and error logs', async () => {
    const structuredError = {
      type: 'error',
      error: { message: 'You have no credits remaining.' },
      apiKey: 'object-secret',
      prompt: 'private prompt'
    }
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.error(structuredError)
            }
          })
      })
    })

    const onError = vi.fn().mockReturnValue('abort')
    const agent = await makeAgent({ hookParts: [{ onError }] })
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).rejects.toBe(structuredError)
    await new Promise((resolve) => setImmediate(resolve))

    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0][0].error).toBeInstanceOf(Error)
    expect(onError.mock.calls[0][0].error).toMatchObject({ message: 'You have no credits remaining.' })
    expect(mockMainLoggerService.error).toHaveBeenCalledWith(
      'agentLoop error',
      expect.objectContaining({
        errorMessage: 'You have no credits remaining.',
        operation: 'agent.ai_sdk.stream'
      })
    )
    expect(JSON.stringify(mockMainLoggerService.error.mock.calls)).not.toMatch(/object-secret|private prompt/)
  })

  // ── onError returning 'retry' is not implemented: warn (not error) then abort the writer ──
  it('aborts rather than closes when the read loop throws undefined', async () => {
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.error(undefined)
            }
          })
      })
    })

    const closeSpy = vi.spyOn(WritableStreamDefaultWriter.prototype, 'close')
    const abortSpy = vi.spyOn(WritableStreamDefaultWriter.prototype, 'abort')
    try {
      const agent = await makeAgent()

      await expect(agent.stream([], new AbortController().signal).getReader().read()).rejects.toBeUndefined()
      await new Promise((resolve) => setImmediate(resolve))

      expect(abortSpy).toHaveBeenCalledWith(undefined)
      expect(closeSpy).not.toHaveBeenCalled()
    } finally {
      closeSpy.mockRestore()
      abortSpy.mockRestore()
    }
  })

  it('aborts when the composed onError returns "retry"', async () => {
    const err = new Error('stream blew up')
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(c) {
              c.error(err)
            }
          })
      })
    })

    const onError = vi.fn().mockReturnValue('retry')
    const agent = await makeAgent({ hookParts: [{ onError }] })
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).rejects.toBe(err)
    // Let the IIFE's catch (invokeOnError → 'retry' branch + settleWriter) run.
    await new Promise((resolve) => setImmediate(resolve))

    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('projects a structured stream failure before logging an unimplemented retry', async () => {
    const structuredError = {
      type: 'error',
      error: { message: 'You have no credits remaining.' },
      apiKey: 'object-secret',
      prompt: 'private prompt'
    }
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.error(structuredError)
            }
          })
      })
    })

    const onError = vi.fn().mockReturnValue('retry')
    const agent = await makeAgent({ hookParts: [{ onError }] })
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).rejects.toBe(structuredError)
    await new Promise((resolve) => setImmediate(resolve))

    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'agentLoop onError returned retry; retry not implemented — aborting',
      expect.objectContaining({ errorMessage: 'You have no credits remaining.', operation: 'agent.ai_sdk.stream' })
    )
    expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toMatch(/object-secret|private prompt/)
  })

  it('retries once when start is followed by an upstream HTTP/2 failure and preserves the response ID', async () => {
    const upstreamError = new Error('Upstream HTTP/2 stream failed')
    const seenIds: Array<string | undefined> = []
    let calls = 0
    const streamMock = vi.fn().mockImplementation(async () => {
      calls += 1
      if (calls === 1) {
        return {
          toUIMessageStream: (options: { generateMessageId?: () => string }) => {
            const id = options.generateMessageId?.()
            seenIds.push(id)
            let pulled = false
            return new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'start', messageId: id })
              },
              pull(controller) {
                if (!pulled) {
                  pulled = true
                  controller.error(upstreamError)
                }
              }
            })
          },
          steps: Promise.resolve([])
        }
      }
      return {
        toUIMessageStream: (options: { generateMessageId?: () => string }) => {
          const id = options.generateMessageId?.()
          seenIds.push(id)
          return new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'start', messageId: id })
              controller.enqueue({ type: 'text-delta', id: 't1', delta: 'hello' })
              controller.enqueue({ type: 'finish', finishReason: 'stop' })
              controller.close()
            }
          })
        },
        steps: Promise.resolve([])
      }
    })
    mockCreateAgent.mockResolvedValue({ stream: streamMock })

    const agent = await makeAgent({ messageId: 'response-1' })
    const reader = agent.stream([], new AbortController().signal).getReader()
    const chunks: UIMessageChunk[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }

    expect(calls).toBe(2)
    // Both attempts reuse the first response ID so the second `start` does not fork a duplicate message.
    expect(seenIds).toEqual(['response-1', 'response-1'])
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'hello' }))
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'data-retry' }))
  })

  it('does not retry a missing-finish-reason failure before any semantic output', async () => {
    // An empty/keepalive-only SSE stream ends without a finish reason. That
    // failure is recoverable for transport-aware callers, but this loop must
    // not issue a second identical request for a deterministic empty stream.
    const missingFinish = new InvalidResponseDataError({
      data: {},
      message: 'Response stream ended without a finish reason.'
    })
    let calls = 0
    const streamMock = vi.fn().mockImplementation(async () => {
      calls += 1
      let pulled = false
      return {
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'start', messageId: 'response-1' })
            },
            pull(controller) {
              if (!pulled) {
                pulled = true
                controller.error(missingFinish)
              }
            }
          }),
        steps: Promise.resolve([])
      }
    })
    mockCreateAgent.mockResolvedValue({ stream: streamMock })

    const agent = await makeAgent()
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await expect(reader.read()).rejects.toMatchObject({ name: 'MissingFinishReasonError' })
    expect(calls).toBe(1)
  })

  it('does not retry a RetryError-exhausted HTTP/2 failure (budget already spent)', async () => {
    // With chat retry enabled (`max_attempts = 1`) the model retry wrapper
    // makes two requests and exhausts in a `RetryError`. This loop must not
    // re-run the execution and spend that budget a second time.
    const exhausted = new RetryError({
      message: 'Failed after 2 attempts. Last error: Upstream HTTP/2 stream failed',
      reason: 'maxRetriesExceeded',
      errors: [
        new APICallError({
          message: 'Upstream HTTP/2 stream failed',
          url: 'https://provider.invalid',
          requestBodyValues: {},
          statusCode: 503
        }),
        new APICallError({
          message: 'Upstream HTTP/2 stream failed',
          url: 'https://provider.invalid',
          requestBodyValues: {},
          statusCode: 503
        })
      ]
    })
    let calls = 0
    const streamMock = vi.fn().mockImplementation(async () => {
      calls += 1
      let pulled = false
      return {
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'start', messageId: 'response-1' })
            },
            pull(controller) {
              if (!pulled) {
                pulled = true
                controller.error(exhausted)
              }
            }
          }),
        steps: Promise.resolve([])
      }
    })
    mockCreateAgent.mockResolvedValue({ stream: streamMock })

    const agent = await makeAgent()
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await expect(reader.read()).rejects.toMatchObject({
      message: 'Connection interrupted while receiving the response. Retry the turn.'
    })
    expect(calls).toBe(1)
  })

  it('surfaces the unwrapped terminal error when a RetryError exhausts on a non-transport failure', async () => {
    // The repair/fallback wrapper can exhaust a `RetryError` on a definitive
    // provider rejection (e.g. a vLLM HTTP 400). The loop must surface that
    // terminal error — status, message, attribution — not the wrapper.
    const terminal = new APICallError({
      message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 400
    })
    const exhausted = new RetryError({
      message:
        'Failed after 2 attempts. Last error: "auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
      reason: 'maxRetriesExceeded',
      errors: [terminal, terminal]
    })
    let calls = 0
    const streamMock = vi.fn().mockImplementation(async () => {
      calls += 1
      let pulled = false
      return {
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'start', messageId: 'response-1' })
            },
            pull(controller) {
              if (!pulled) {
                pulled = true
                controller.error(exhausted)
              }
            }
          }),
        steps: Promise.resolve([])
      }
    })
    mockCreateAgent.mockResolvedValue({ stream: streamMock })

    const onError = vi.fn().mockReturnValue('abort')
    const agent = await makeAgent({ hookParts: [{ onError }] })
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await expect(reader.read()).rejects.toBe(terminal)
    expect(calls).toBe(1)
    expect(onError.mock.calls[0][0].error).toBe(terminal)
  })

  it('keeps the terminal failure when an HTTP/2 strike is followed by a definitive terminal error', async () => {
    // Mixed attempts: the first attempt fails with an upstream HTTP/2
    // interruption, the terminal attempt is rejected with HTTP 400. The
    // terminal error wins — it must not be relabelled as a stream
    // interruption just because an earlier attempt saw one.
    const terminal = new APICallError({
      message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 400
    })
    const exhausted = new RetryError({
      message:
        'Failed after 2 attempts. Last error: "auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
      reason: 'maxRetriesExceeded',
      errors: [
        new APICallError({
          message: 'Upstream HTTP/2 stream failed',
          url: 'https://provider.invalid',
          requestBodyValues: {},
          statusCode: 503
        }),
        terminal
      ]
    })
    let calls = 0
    const streamMock = vi.fn().mockImplementation(async () => {
      calls += 1
      let pulled = false
      return {
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'start', messageId: 'response-1' })
            },
            pull(controller) {
              if (!pulled) {
                pulled = true
                controller.error(exhausted)
              }
            }
          }),
        steps: Promise.resolve([])
      }
    })
    mockCreateAgent.mockResolvedValue({ stream: streamMock })

    const onError = vi.fn().mockReturnValue('abort')
    const agent = await makeAgent({ hookParts: [{ onError }] })
    const reader = agent.stream([], new AbortController().signal).getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await expect(reader.read()).rejects.toBe(terminal)
    expect(calls).toBe(1)
    expect(onError.mock.calls[0][0].error).toBe(terminal)
  })

  it('retries a plain-object upstream HTTP/2 stream error before semantic output', async () => {
    // OpenAI-compatible providers surface an SSE `data: {"error":{...}}`
    // frame as a plain object, not an `Error`; the loop must still retry it.
    const plainError = { error: { message: 'Upstream HTTP/2 stream failed' } }
    let calls = 0
    const streamMock = vi.fn().mockImplementation(async () => {
      calls += 1
      if (calls === 1) {
        let pulled = false
        return {
          toUIMessageStream: () =>
            new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'start', messageId: 'response-1' })
              },
              pull(controller) {
                if (!pulled) {
                  pulled = true
                  controller.error(plainError)
                }
              }
            }),
          steps: Promise.resolve([])
        }
      }
      return {
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'start', messageId: 'response-1' })
              controller.enqueue({ type: 'text-delta', id: 't1', delta: 'hello' })
              controller.enqueue({ type: 'finish', finishReason: 'stop' })
              controller.close()
            }
          }),
        steps: Promise.resolve([])
      }
    })
    mockCreateAgent.mockResolvedValue({ stream: streamMock })

    const agent = await makeAgent()
    const reader = agent.stream([], new AbortController().signal).getReader()
    const chunks: UIMessageChunk[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }

    expect(calls).toBe(2)
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'hello' }))
  })

  it('does not retry after semantic output was already forwarded', async () => {
    const upstreamError = new Error('Upstream HTTP/2 stream failed')
    let calls = 0
    const streamMock = vi.fn().mockImplementation(async () => {
      calls += 1
      let pulled = false
      return {
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-delta', id: 't1', delta: 'partial' })
            },
            pull(controller) {
              if (!pulled) {
                pulled = true
                controller.error(upstreamError)
              }
            }
          }),
        steps: Promise.resolve([])
      }
    })
    mockCreateAgent.mockResolvedValue({ stream: streamMock })

    const agent = await makeAgent()
    const reader = agent.stream([], new AbortController().signal).getReader()

    // First chunk forwards, then the transport error aborts without a retry.
    // The terminal error is normalized to the actionable interruption message.
    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'text-delta' }, done: false })
    await expect(reader.read()).rejects.toMatchObject({
      message: 'Connection interrupted while receiving the response. Retry the turn.'
    })
    expect(calls).toBe(1)
  })
})
