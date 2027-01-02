import { createAnthropic } from '@ai-sdk/anthropic'
import { defaultServiceInstances } from '@test-mocks/main/application'
import { APICallError, InvalidResponseDataError, ToolLoopAgent, type UIMessageChunk } from 'ai'
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle/BaseService'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

import { markTrustedLocalToolTerminalFailure } from '../runtime/aiSdk/loop/localToolTerminalOutcome'
import type { WrapLanguageModel } from '../runtime/aiSdk/retry/createRetryableWrap'
import { makeModel, makeProvider } from './fixtures'

const resolveLanguageModel = vi.fn()
const mockCreateAgent = vi.fn()
const sharedCache = new Map<string, unknown>()
const cacheWrites: Array<{ key: string; value: unknown }> = []

const fakeCacheService = {
  getShared: vi.fn((key: string) => sharedCache.get(key)),
  setShared: vi.fn((key: string, value: unknown) => {
    sharedCache.set(key, value)
    cacheWrites.push({ key, value })
  })
}

const fakeApplicationGet = vi.fn()
const fakeProvider = makeProvider({ id: 'test-provider', name: 'Test provider' })
const fakeModel = makeModel({
  id: 'test-provider::test-model',
  providerId: 'test-provider',
  apiModelId: 'test-model',
  name: 'Test model'
})

vi.mock('@application', () => ({
  application: { get: (name: string) => fakeApplicationGet(name) }
}))

vi.mock('@cherrystudio/ai-core', () => ({
  resolveLanguageModel: (...args: unknown[]) => resolveLanguageModel(...args),
  createAgent: (...args: unknown[]) => mockCreateAgent(...args),
  definePlugin: (plugin: unknown) => plugin
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: (id: string) => (id === 'backup' ? makeProvider({ id }) : fakeProvider),
    resolveApiKey: () => ({
      value: 'test-key',
      apiKeySelection: { attribution: 'unknown' }
    }),
    getRotatedApiKey: () => 'test-key'
  }
}))

vi.mock('@main/data/services/ModelService', () => ({
  modelService: {
    getByKey: (providerId: string) =>
      providerId === 'backup'
        ? makeModel({
            id: 'backup::local',
            capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
            providerId,
            apiModelId: 'vllm',
            customParameters: [{ name: 'tool_choice', type: 'string', value: 'auto' }]
          })
        : fakeModel
  }
}))

vi.mock('@data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    resolveReasoningProfile: () => ({ support: undefined, wire: undefined }),
    resolveServiceTierControl: () => undefined,
    isRegistryProvider: () => false
  },
  projectRuntimeReasoning: vi.fn()
}))

class FakeListener {
  readonly id = 'integration-listener'
  readonly chunks: UIMessageChunk[] = []
  readonly sources: Array<string | undefined> = []
  readonly doneResults: any[] = []
  readonly errorResults: any[] = []
  onDoneImpl?: () => void

  onChunk(chunk: UIMessageChunk, sourceModelId?: string): void {
    this.chunks.push(chunk)
    this.sources.push(sourceModelId)
  }

  onDone(result: any): void {
    this.doneResults.push(result)
    this.onDoneImpl?.()
  }

  onPaused(): void {}

  onError(result: any): void {
    this.errorResults.push(result)
  }

  isAlive(): boolean {
    return true
  }
}

function sdkStream(chunks: UIMessageChunk[], steps: unknown[] = []) {
  return {
    toUIMessageStream: () =>
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
          controller.close()
        }
      }),
    steps: Promise.resolve(steps),
    finishReason: Promise.resolve('stop')
  }
}

function sdkErrorStream(chunks: UIMessageChunk[], error: Error) {
  return {
    toUIMessageStream: ({ onError }: { onError: (error: unknown) => string }) =>
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
          controller.enqueue({ type: 'error', errorText: onError(error) })
          controller.close()
        }
      }),
    steps: Promise.resolve([]),
    finishReason: Promise.resolve('error')
  }
}

function anthropicStreamAgent(secondMessageId: string) {
  const messageStart = (id: string) => ({
    type: 'message_start',
    message: {
      id,
      model: 'claude-opus-4-6',
      role: 'assistant',
      usage: { input_tokens: 1, output_tokens: 0 },
      content: [],
      stop_reason: null
    }
  })
  const events = [
    messageStart('msg_A'),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'before' } },
    messageStart(secondMessageId),
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' after' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' }
  ]
  const anthropic = createAnthropic({
    apiKey: 'test',
    fetch: async () =>
      new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' }
      })
  })
  return new ToolLoopAgent({ model: anthropic('claude-opus-4-6') })
}

function createManager() {
  BaseService.resetInstances()
  const Ctor = AiStreamManager as unknown as new (config: {
    gracePeriodMs: number
  }) => InstanceType<typeof AiStreamManager>
  return new Ctor({ gracePeriodMs: 0 })
}

const retryPolicy = await import('../runtime/aiSdk/retry/retryPolicy')
const { AiService } = await import('../AiService')
const { AiStreamManager } = await import('../streamManager/AiStreamManager')

describe('chat turn integration trajectory', () => {
  const sleepHolds = new Set<symbol>()

  afterEach(async () => {
    await vi.waitFor(() => expect(sleepHolds.size).toBe(0))
    vi.restoreAllMocks()
  })
  beforeEach(() => {
    vi.clearAllMocks()
    sleepHolds.clear()
    vi.spyOn(defaultServiceInstances.RuntimeActivityService, 'begin').mockImplementation(() => {
      const token = Symbol()
      sleepHolds.add(token)
      return {
        dispose: vi.fn(() => {
          sleepHolds.delete(token)
        })
      }
    })
    sharedCache.clear()
    cacheWrites.length = 0
    const aiService = new (AiService as any)()
    fakeApplicationGet.mockImplementation((name: string) => {
      if (name === 'AiService') return aiService
      if (name === 'RuntimeActivityService') return defaultServiceInstances.RuntimeActivityService
      if (name === 'CacheService') return fakeCacheService
      if (name === 'PreferenceService') return { get: () => false }
      if (name === 'AgentSessionRuntimeService') return { willContinueTopic: () => false }
      if (name === 'TraceStorageService') return { saveSpans: async () => undefined }
      if (name === 'AnalyticsService') return { trackTokenUsage: vi.fn() }
      throw new Error(`Unexpected application service: ${name}`)
    })
  })

  it.each(['primary', 'rejection', 'missing finish', 'tool failure'] as const)(
    'preserves chat failure attribution for %s',
    async (scenario) => {
      const detail = '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'
      const reject = (message: string) =>
        new APICallError({
          statusCode: 400,
          message,
          url: 'https://fixture.invalid',
          requestBodyValues: {}
        })
      vi.spyOn(retryPolicy, 'readRetryPolicy').mockReturnValue({
        enabled: scenario !== 'primary',
        maxAttempts: 1,
        backoffEnabled: false,
        fallbackModelIds: ['backup::local']
      })
      const primary = new MockLanguageModelV3({
        provider: 'test-provider',
        modelId: 'test-model',
        doStream: async () => {
          throw reject('Primary bad request')
        }
      })
      resolveLanguageModel.mockResolvedValue(
        new MockLanguageModelV3({
          provider: 'backup',
          modelId: 'vllm',
          doStream: async () => {
            if (scenario === 'rejection') throw reject(detail)
            return { stream: convertArrayToReadableStream([]) }
          }
        })
      )
      mockCreateAgent.mockImplementationOnce(({ wrapModel }: { wrapModel: WrapLanguageModel }) => ({
        stream: async () => {
          const result = await wrapModel(primary).doStream({ prompt: [] })
          await result.stream.pipeTo(new WritableStream())
          if (scenario === 'missing finish')
            return sdkErrorStream(
              [],
              new InvalidResponseDataError({
                data: undefined,
                message: 'Response stream ended without a finish reason.'
              })
            )
          const output = markTrustedLocalToolTerminalFailure({
            error: 'Search unavailable',
            retryable: false,
            terminal: true,
            i18nKey: 'web_search_provider_unavailable'
          })
          return sdkStream([], [{ toolResults: [{ toolCallId: 'call-1', toolName: 'search', output }] }])
        }
      }))
      const manager = createManager()
      const topicId = 'chat-attribution'
      const listener = new FakeListener()
      const modelId = 'test-provider::test-model'
      manager.send({
        topicId,
        listeners: [listener],
        models: [
          {
            modelId,
            request: {
              conversation: { id: topicId, topicId },
              trigger: 'submit-message',
              messageId: 'assistant-1',
              uniqueModelId: modelId,
              messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }]
            }
          }
        ]
      })
      await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))
      const { error } = listener.errorResults[0]
      if (scenario === 'tool failure') {
        expect(error).toMatchObject({ name: 'ToolLoopTerminalError', i18nKey: 'web_search_provider_unavailable' })
        expect(error).not.toHaveProperty('providerId')
        return
      }
      if (scenario === 'primary') {
        expect(error).toMatchObject({ statusCode: 400, message: 'Primary bad request' })
        expect(error).not.toHaveProperty('providerId')
      } else if (scenario === 'rejection') {
        expect(error).toMatchObject({ statusCode: 400, message: detail, providerId: 'backup', modelId: 'vllm' })
      } else {
        expect(error).toMatchObject({ name: 'MissingFinishReasonError', providerId: 'backup', modelId: 'vllm' })
      }
      expect(toExecutionFailure(error, modelId).failure.context).toMatchObject(
        scenario === 'primary' ? { providerId: 'test-provider', modelId } : { providerId: 'backup', modelId: 'vllm' }
      )
    }
  )

  it('runs a complete SDK chat trajectory through AiService and the stream manager', async () => {
    const chunks = [
      { type: 'start', messageId: 'assistant-1' },
      { type: 'start-step' },
      { type: 'text-start', id: 'text-1' },
      { type: 'text-delta', id: 'text-1', delta: 'Hello' },
      { type: 'text-delta', id: 'text-1', delta: ' world' },
      { type: 'text-end', id: 'text-1' },
      { type: 'finish-step' },
      { type: 'finish', finishReason: 'stop' }
    ] as UIMessageChunk[]
    mockCreateAgent.mockResolvedValue({ stream: vi.fn().mockResolvedValue(sdkStream(chunks)) })

    const manager = createManager()
    const topicId = 'chat-integration-1'
    const listener = new FakeListener()
    const modelId = 'test-provider::test-model' as const
    let terminalSnapshot: ReturnType<typeof manager.inspect> | undefined
    listener.onDoneImpl = () => {
      terminalSnapshot = manager.inspect(topicId)
    }

    manager.send({
      topicId,
      models: [
        {
          modelId,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            messageId: 'assistant-1',
            uniqueModelId: modelId,
            messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Say hello' }] }]
          }
        }
      ],
      listeners: [listener]
    })

    expect(sleepHolds.size).toBe(1)
    await vi.waitFor(() => expect(listener.doneResults).toHaveLength(1))

    expect(listener.chunks.map((chunk) => chunk.type)).toEqual(chunks.map((chunk) => chunk.type))
    expect(listener.sources).toEqual(chunks.map(() => modelId))
    expect(listener.errorResults).toEqual([])

    if (!terminalSnapshot) {
      throw new Error('Expected the terminal snapshot to be available during onDone')
    }
    const snapshot = terminalSnapshot
    expect(snapshot.status).toBe('done')
    expect(listener.doneResults[0].finalMessage).toEqual(snapshot.executions[0].finalMessage)

    expect(cacheWrites.map(({ value }) => (value as { status: string }).status)).toEqual([
      'pending',
      'streaming',
      'done'
    ])
  })

  it('forwards a tool call and a second completion step through the same chat turn', async () => {
    const chunks = [
      { type: 'start', messageId: 'assistant-tool-1' },
      { type: 'start-step' },
      { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'search' },
      { type: 'tool-input-available', toolCallId: 'call-1', toolName: 'search', input: { query: 'Cherry Studio' } },
      { type: 'tool-output-available', toolCallId: 'call-1', output: { result: 'found' } },
      { type: 'finish-step' },
      { type: 'start-step' },
      { type: 'text-start', id: 'text-1' },
      { type: 'text-delta', id: 'text-1', delta: 'I found it.' },
      { type: 'text-end', id: 'text-1' },
      { type: 'finish-step' },
      { type: 'finish', finishReason: 'stop' }
    ] as UIMessageChunk[]
    mockCreateAgent.mockResolvedValue({ stream: vi.fn().mockResolvedValue(sdkStream(chunks)) })

    const manager = createManager()
    const topicId = 'chat-integration-tool-1'
    const listener = new FakeListener()
    const modelId = 'test-provider::test-model' as const

    manager.send({
      topicId,
      models: [
        {
          modelId,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            messageId: 'assistant-tool-1',
            uniqueModelId: modelId,
            messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Search the project' }] }]
          }
        }
      ],
      listeners: [listener]
    })

    expect(sleepHolds.size).toBe(1)
    await vi.waitFor(() => expect(listener.doneResults).toHaveLength(1))

    expect(listener.chunks.map((chunk) => chunk.type)).toEqual(chunks.map((chunk) => chunk.type))
    expect(listener.chunks.filter((chunk) => chunk.type === 'finish-step')).toHaveLength(2)
    expect(listener.chunks.find((chunk) => chunk.type === 'tool-output-available')).toMatchObject({
      toolCallId: 'call-1',
      output: { result: 'found' }
    })
    expect(listener.doneResults[0].finalMessage.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'tool-search' })])
    )
  })

  it('classifies a terminal local-tool failure as an error instead of forwarding finish', async () => {
    const terminalOutput = markTrustedLocalToolTerminalFailure({
      error: 'The configured search provider is unavailable.',
      retryable: false,
      terminal: true,
      userMessage: 'Configure a search provider and try again.',
      i18nKey: 'web_search_provider_unavailable'
    })
    const chunks = [
      { type: 'start', messageId: 'assistant-error-1' },
      { type: 'start-step' },
      { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'search' },
      {
        type: 'tool-output-error',
        toolCallId: 'call-1',
        toolName: 'search',
        input: { query: 'Cherry Studio' },
        errorText: 'The configured search provider is unavailable.'
      },
      { type: 'finish-step' },
      { type: 'finish', finishReason: 'stop' }
    ] as UIMessageChunk[]
    mockCreateAgent.mockResolvedValue({
      stream: vi
        .fn()
        .mockResolvedValue(
          sdkStream(chunks, [{ toolResults: [{ toolCallId: 'call-1', toolName: 'search', output: terminalOutput }] }])
        )
    })

    const manager = createManager()
    const topicId = 'chat-integration-error-1'
    const listener = new FakeListener()
    const modelId = 'test-provider::test-model' as const

    manager.send({
      topicId,
      models: [
        {
          modelId,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            messageId: 'assistant-error-1',
            uniqueModelId: modelId,
            messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Search the project' }] }]
          }
        }
      ],
      listeners: [listener]
    })

    expect(sleepHolds.size).toBe(1)
    await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

    expect(listener.doneResults).toEqual([])
    expect(listener.chunks.map((chunk) => chunk.type)).not.toContain('finish')
    expect(listener.errorResults[0].error).toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'web_search_provider_unavailable'
    })
  })

  it('preserves partial content and identifies a stream that ends without a finish reason', async () => {
    const chunks = [
      { type: 'start', messageId: 'assistant-missing-finish-1' },
      { type: 'start-step' },
      { type: 'text-start', id: 'text-1' },
      { type: 'text-delta', id: 'text-1', delta: 'Partial response' },
      { type: 'text-end', id: 'text-1' }
    ] as UIMessageChunk[]
    const error = new InvalidResponseDataError({
      data: undefined,
      message: 'Response stream ended without a finish reason.'
    })
    mockCreateAgent.mockResolvedValue({ stream: vi.fn().mockResolvedValue(sdkErrorStream(chunks, error)) })

    const manager = createManager()
    const topicId = 'chat-integration-missing-finish-1'
    const listener = new FakeListener()
    const modelId = 'test-provider::test-model' as const

    manager.send({
      topicId,
      models: [
        {
          modelId,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            messageId: 'assistant-missing-finish-1',
            uniqueModelId: modelId,
            messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Reply partially' }] }]
          }
        }
      ],
      listeners: [listener]
    })

    expect(sleepHolds.size).toBe(1)
    await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

    expect(listener.doneResults).toEqual([])
    expect(listener.errorResults[0].error).toMatchObject({
      name: 'MissingFinishReasonError',
      i18nKey: 'missing_finish_reason',
      providerId: 'test-provider',
      modelId: 'test-model'
    })
    expect(listener.errorResults[0].finalMessage.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Partial response' })])
    )
  })
  it('localizes an overlapping Anthropic message_start and keeps only the partial response', async () => {
    mockCreateAgent.mockResolvedValue(anthropicStreamAgent('msg_B'))
    const manager = createManager()
    const topicId = 'chat-integration-overlapping-start'
    const listener = new FakeListener()

    manager.send({
      topicId,
      models: [
        {
          modelId: fakeModel.id,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            messageId: 'assistant-overlapping-start',
            uniqueModelId: fakeModel.id,
            messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Reply partially' }] }]
          }
        }
      ],
      listeners: [listener]
    })

    await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

    expect(listener.doneResults).toEqual([])
    const diagnostic = 'Received message_start for message "msg_B" while message "msg_A" is still open.'
    expect(listener.errorResults[0].error).toMatchObject({
      name: 'MissingFinishReasonError',
      i18nKey: 'missing_finish_reason',
      providerId: 'test-provider',
      modelId: 'test-model',
      message: diagnostic,
      cause: `AI_InvalidResponseDataError: ${diagnostic}`
    })
    expect(listener.errorResults[0].finalMessage.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'before' })])
    )
    expect(listener.chunks.map((chunk) => chunk.type)).not.toContain('finish')
    expect(
      listener.chunks
        .filter((chunk) => chunk.type === 'text-delta')
        .map((chunk) => chunk.delta)
        .join('')
    ).toBe('before')
  })

  it('completes an Anthropic stream with an equal-ID message_start', async () => {
    mockCreateAgent.mockResolvedValue(anthropicStreamAgent('msg_A'))
    const manager = createManager()
    const topicId = 'chat-integration-equal-start'
    const listener = new FakeListener()

    manager.send({
      topicId,
      models: [
        {
          modelId: fakeModel.id,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            messageId: 'assistant-equal-start',
            uniqueModelId: fakeModel.id,
            messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Reply fully' }] }]
          }
        }
      ],
      listeners: [listener]
    })

    await vi.waitFor(() => expect(listener.doneResults).toHaveLength(1))

    expect(listener.errorResults).toEqual([])
    expect(listener.doneResults[0].finalMessage.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'before after' })])
    )
    expect(listener.chunks.map((chunk) => chunk.type)).toContain('finish')
  })

  it.each([
    {
      label: 'message_start with an unrelated diagnostic',
      error: new InvalidResponseDataError({ data: { type: 'message_start' }, message: 'Unexpected message start.' })
    },
    {
      label: 'overlapping diagnostic with different event data',
      error: new InvalidResponseDataError({
        data: { type: 'content_block_delta' },
        message: 'Received message_start for message "msg_B" while message "msg_A" is still open.'
      })
    },
    {
      label: 'a plain Error with the overlapping diagnostic',
      error: new Error('Received message_start for message "msg_B" while message "msg_A" is still open.')
    }
  ])('does not classify $label as a missing finish reason', async ({ error }) => {
    mockCreateAgent.mockResolvedValue({ stream: vi.fn().mockResolvedValue(sdkErrorStream([], error)) })
    const manager = createManager()
    const topicId = 'chat-integration-unrelated-stream-error'
    const listener = new FakeListener()

    manager.send({
      topicId,
      models: [
        {
          modelId: fakeModel.id,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            uniqueModelId: fakeModel.id,
            messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Reply' }] }]
          }
        }
      ],
      listeners: [listener]
    })

    await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

    expect(listener.doneResults).toEqual([])
    expect(listener.errorResults[0].error).toMatchObject({ name: error.name, message: error.message })
    expect(listener.errorResults[0].error.name).not.toBe('MissingFinishReasonError')
    expect(listener.errorResults[0].error.i18nKey).toBeUndefined()
  })

  it('keeps background streams awake until completion or cancellation without releasing sibling holds', async () => {
    const streams: ReadableStreamDefaultController<UIMessageChunk>[] = []
    mockCreateAgent.mockResolvedValue({
      stream: async ({ abortSignal }: { abortSignal: AbortSignal }) => ({
        toUIMessageStream: () =>
          new ReadableStream<UIMessageChunk>({
            start(controller) {
              streams.push(controller)
              abortSignal.addEventListener('abort', () => controller.close(), { once: true })
              controller.enqueue({ type: 'start', messageId: `assistant-${streams.length}` })
            }
          }),
        steps: Promise.resolve([])
      })
    })
    const manager = createManager()
    for (const topicId of ['first', 'second']) {
      manager.send({
        topicId,
        models: [
          {
            modelId: fakeModel.id,
            request: {
              conversation: { id: topicId, topicId },
              trigger: 'submit-message',
              uniqueModelId: fakeModel.id,
              messages: []
            }
          }
        ],
        listeners: []
      })
    }
    await vi.waitFor(() => expect(streams).toHaveLength(2))
    expect(sleepHolds.size).toBe(2)
    streams[0].enqueue({ type: 'finish', finishReason: 'stop' })
    streams[0].close()
    await vi.waitFor(() => expect(sleepHolds.size).toBe(1))
    expect(manager.inspect('second')?.status).toBe('streaming')
    await manager.abortAndDrain('second', 'user-requested')
    expect(sleepHolds.size).toBe(0)
  })

  it('releases the hold when stream preparation rejects', async () => {
    const aiService = fakeApplicationGet('AiService') as InstanceType<typeof AiService>
    vi.spyOn(aiService, 'streamText').mockRejectedValue(new Error('Cannot resolve model'))
    const manager = createManager()
    const listener = new FakeListener()
    manager.send({
      topicId: 'setup-failure',
      models: [
        {
          modelId: fakeModel.id,
          request: {
            conversation: { id: 'setup-failure', topicId: 'setup-failure' },
            trigger: 'submit-message',
            messages: []
          }
        }
      ],
      listeners: [listener]
    })
    expect(sleepHolds.size).toBe(1)
    await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))
    expect(listener.errorResults[0].error.message).toBe('Cannot resolve model')
  })
})
