import type { Fixture, FixtureMatch, FixtureOpts, JournalEntry } from '@copilotkit/aimock'
import type { LanguageModelUsage, StepResult, ToolSet, UIMessage, UIMessageChunk } from 'ai'
import { net } from 'electron'
import { afterAll, afterEach, beforeAll, beforeEach, type MockInstance, vi } from 'vitest'

// Register Cherry app-specific provider extensions (open-responses, newapi, etc.).
import '@main/ai/provider/factory'
import { resolveProviderAiSdkConfig } from '@main/ai/provider/config'
import { Agent } from '@main/ai/runtime/aiSdk/Agent'
import type { AgentLoopParams, AgentOptions } from '@main/ai/runtime/aiSdk/loop/types'
import { pipeStreamLoop, type PipeStreamLoopResult } from '@main/ai/streamManager/pipeStreamLoop'
import type { ContextOwner } from '@main/ai/types'
import { providerService } from '@main/data/services/ProviderService'
import {
  OpenAiResponsesMessageConverter,
  type ResponsesCreateParams
} from '@main/features/apiGateway/adapters/converters/OpenAiResponsesMessageConverter'
import { OpenAiResponsesSseFormatter } from '@main/features/apiGateway/adapters/formatters/OpenAiResponsesSseFormatter'
import { AiSdkToOpenAiResponsesSse } from '@main/features/apiGateway/adapters/stream/AiSdkToOpenAiResponsesSse'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import { DEFAULT_PROVIDER_SETTINGS, type Provider } from '@shared/data/types/provider'

import {
  type AimockResponseInput,
  type AimockServer,
  type AimockServerOptions,
  type CapturedWireRequest,
  type RawHttpHandler,
  startAimockServer
} from './aimockServer'

type ResponseStreamEvent =
  ReturnType<AiSdkToOpenAiResponsesSse['transform']> extends ReadableStream<infer E> ? E : never

export interface SetupAiPipelineOptions extends AimockServerOptions {
  /** API key injected via `providerService.resolveApiKey` spy. Default: `'aimock-key'`. */
  apiKey?: string
}

export interface PipelineCallOptions {
  modelId: string
  endpoint?: EndpointType
  adapterFamily?: string
  providerId?: string
  prompt?: string
  messages?: UIMessage[]
  tools?: ToolSet
  contextOwner?: ContextOwner
  options?: AgentOptions
  /** Route requests to `/raw` instead of `/v1` for malformed raw SSE/JSON fixtures. */
  raw?: boolean
  /** Override baseUrl completely (defaults to `aimock.baseUrl` or `aimock.rawBaseUrl`). */
  baseUrl?: string
}

export interface PipelineStreamRun {
  readonly chunks: UIMessageChunk[]
  readonly result: PipeStreamLoopResult
  readonly text: string
  readonly reasoning: string
  readonly toolCalls: Array<{ toolCallId: string; toolName: string; input: unknown }>
  readonly sources: Array<{ sourceId: string; url: string; title?: string }>
  readonly stats: Record<string, unknown> | undefined
  readonly error: unknown
  readonly streamErrorText: string | undefined
  readonly threw: unknown
}

export interface PipelineGenerateRun {
  readonly text: string
  readonly usage: LanguageModelUsage
  readonly finishReason: string
  readonly rawFinishReason?: string
  readonly steps: StepResult<ToolSet>[]
}

export interface GatewayResponsesRun {
  readonly events: ResponseStreamEvent[]
  readonly rawSse: string
  readonly chunks: UIMessageChunk[]
  readonly upstreamRequests: JournalEntry[]
}

export interface AiPipelineHandle {
  /** Underlying live `AimockServer` instance (available inside tests). */
  readonly server: AimockServer
  readonly url: string
  readonly baseUrl: string
  readonly rawBaseUrl: string
  readonly wireRequests: CapturedWireRequest[]
  readonly requests: JournalEntry[]
  on(match: FixtureMatch, response: AimockResponseInput, opts?: FixtureOpts): this
  addFixture(fixture: Fixture): this
  nextRequestError(status: number, errorBody?: { message?: string; type?: string; code?: string }): this
  onResponses(modelId: string, events: Record<string, unknown>[], opts?: FixtureOpts): this
  onResponsesJson(modelId: string, json: Record<string, unknown>, status?: number, opts?: FixtureOpts): this
  onRawSse(
    modelOrPath: string,
    bodyOrHandler: string | RawHttpHandler,
    opts?: { status?: number; headers?: Record<string, string> }
  ): this
  onRawJson(modelOrPath: string, payload: unknown, status?: number): this
  /**
   * Executes the real Cherry streaming chain:
   * `resolveProviderAiSdkConfig -> Agent.stream -> pipeStreamLoop` over live HTTP to aimock.
   */
  stream(options: PipelineCallOptions & Pick<AgentLoopParams, 'wrapModel'>): Promise<PipelineStreamRun>
  /**
   * Executes the real Cherry non-streaming chain:
   * `resolveProviderAiSdkConfig -> Agent.generate` over live HTTP to aimock.
   */
  generate(options: PipelineCallOptions): Promise<PipelineGenerateRun>
  /**
   * Executes the real local `/v1/responses` gateway pipeline end-to-end against aimock:
   * `OpenAiResponsesMessageConverter -> resolveProviderAiSdkConfig -> Agent.stream -> AiSdkToOpenAiResponsesSse`.
   */
  gatewayResponses(
    params: ResponsesCreateParams,
    options?: Partial<Pick<PipelineCallOptions, 'modelId' | 'adapterFamily' | 'providerId' | 'raw'>>
  ): Promise<GatewayResponsesRun>
}

let activeHarnessCount = 0

function makeAimockProviderAndModel(
  opts: Pick<PipelineCallOptions, 'modelId' | 'endpoint' | 'adapterFamily' | 'providerId' | 'baseUrl'>,
  defaultBaseUrl: string
): { provider: Provider; model: Model } {
  const endpoint = opts.endpoint ?? ENDPOINT_TYPE.OPENAI_RESPONSES
  const providerId = opts.providerId ?? 'aimock-provider'
  const baseUrl = opts.baseUrl ?? defaultBaseUrl
  const provider: Provider = {
    id: providerId,
    name: 'AIMock',
    apiKeys: [],
    authType: 'api-key',
    reportsActualCost: false,
    settings: { ...DEFAULT_PROVIDER_SETTINGS },
    isEnabled: true,
    defaultChatEndpoint: endpoint,
    endpointConfigs: {
      [endpoint]: {
        baseUrl,
        ...(opts.adapterFamily ? { adapterFamily: opts.adapterFamily } : {})
      }
    }
  }
  const model: Model = {
    id: `${providerId}::${opts.modelId}`,
    providerId,
    apiModelId: opts.modelId,
    name: opts.modelId,
    capabilities: [],
    endpointTypes: [endpoint],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }
  return { provider, model }
}

/**
 * Registers a per-suite Vitest harness backed by a real `@copilotkit/aimock` HTTP server.
 *
 * - `beforeAll` / `afterAll`: starts and cleanly stops the loopback aimock server.
 * - `beforeEach` / `afterEach`: clears fixtures and recorded requests, restores Electron's
 *   stubbed `net.fetch` to Node's real `globalThis.fetch`, and spies on `providerService.resolveApiKey`
 *   so test files need zero `vi.mock(...)` boilerplate.
 *
 * Mirrors `setupTestDatabase()` in `@test-helpers/db`.
 */
export function setupAiPipeline(options: SetupAiPipelineOptions = {}): AiPipelineHandle {
  const { apiKey = 'aimock-key', ...serverOptions } = options
  let server: AimockServer | undefined
  let apiKeySpy: MockInstance | undefined

  const requireServer = (): AimockServer => {
    if (!server) {
      throw new Error('setupAiPipeline() server is not active yet — access it inside an it() / beforeEach() block.')
    }
    return server
  }

  beforeAll(async () => {
    if (activeHarnessCount > 0) {
      throw new Error('Nested setupAiPipeline() calls in the same test file are not supported.')
    }
    activeHarnessCount++
    server = await startAimockServer(serverOptions)
  })

  beforeEach(() => {
    requireServer().clear()
    vi.mocked(net.fetch).mockImplementation(globalThis.fetch)
    apiKeySpy = vi
      .spyOn(providerService, 'resolveApiKey')
      .mockReturnValue({ value: apiKey, apiKeySelection: { attribution: 'unknown' } })
  })

  afterEach(() => {
    apiKeySpy?.mockRestore()
    apiKeySpy = undefined
    vi.mocked(net.fetch).mockReset()
  })

  afterAll(async () => {
    activeHarnessCount = Math.max(0, activeHarnessCount - 1)
    if (server) {
      await server.close()
      server = undefined
    }
  })

  const handle: AiPipelineHandle = {
    get server() {
      return requireServer()
    },
    get url() {
      return requireServer().url
    },
    get baseUrl() {
      return requireServer().baseUrl
    },
    get rawBaseUrl() {
      return requireServer().rawBaseUrl
    },
    get wireRequests() {
      return requireServer().wireRequests
    },
    get requests() {
      return requireServer().requests
    },
    on(match, response, opts) {
      requireServer().on(match, response, opts)
      return handle
    },
    addFixture(fixture) {
      requireServer().addFixture(fixture)
      return handle
    },
    nextRequestError(status, errorBody) {
      requireServer().nextRequestError(status, errorBody)
      return handle
    },
    onResponses(modelId, events, opts) {
      requireServer().onResponses(modelId, events, opts)
      return handle
    },
    onResponsesJson(modelId, json, status, opts) {
      requireServer().onResponsesJson(modelId, json, status, opts)
      return handle
    },
    onRawSse(modelOrPath, bodyOrHandler, opts) {
      requireServer().onRawSse(modelOrPath, bodyOrHandler, opts)
      return handle
    },
    onRawJson(modelOrPath, payload, status) {
      requireServer().onRawJson(modelOrPath, payload, status)
      return handle
    },
    async stream(callOptions) {
      const srv = requireServer()
      const defaultBaseUrl = callOptions.raw ? srv.rawBaseUrl : srv.baseUrl
      const { provider, model } = makeAimockProviderAndModel(
        { adapterFamily: 'openai', ...callOptions },
        defaultBaseUrl
      )
      const { config } = await resolveProviderAiSdkConfig(provider, model)

      let capturedError: unknown
      const agent = new Agent({
        ...config,
        modelId: callOptions.modelId,
        messageId: 'assistant-msg',
        wrapModel: callOptions.wrapModel,
        ...(callOptions.tools ? { tools: callOptions.tools } : {}),
        ...(callOptions.contextOwner ? { contextOwner: callOptions.contextOwner } : {}),
        options: { maxRetries: 0, ...callOptions.options },
        hookParts: [
          {
            onError: ({ error }) => {
              capturedError = error
              return 'abort'
            }
          }
        ]
      })

      const uiMessages: UIMessage[] = callOptions.messages ?? [
        { id: 'user-msg', role: 'user', parts: [{ type: 'text', text: callOptions.prompt ?? 'Run test' }] }
      ]
      const signal = new AbortController().signal
      const chunks: UIMessageChunk[] = []
      const result = await pipeStreamLoop(agent.stream(uiMessages, signal), signal, {
        onChunk(chunk) {
          chunks.push(chunk)
        }
      })

      const text = chunks
        .filter((c): c is Extract<UIMessageChunk, { type: 'text-delta' }> => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('')
      const reasoning = chunks
        .filter((c): c is Extract<UIMessageChunk, { type: 'reasoning-delta' }> => c.type === 'reasoning-delta')
        .map((c) => c.delta)
        .join('')
      const toolCalls = chunks
        .filter(
          (c): c is Extract<UIMessageChunk, { type: 'tool-input-available' }> => c.type === 'tool-input-available'
        )
        .map((c) => ({ toolCallId: c.toolCallId, toolName: c.toolName, input: c.input }))
      const sources = chunks
        .filter((c): c is Extract<UIMessageChunk, { type: 'source-url' }> => c.type === 'source-url')
        .map((c) => ({ sourceId: c.sourceId, url: c.url, ...(c.title !== undefined ? { title: c.title } : {}) }))

      return {
        chunks,
        result,
        text,
        reasoning,
        toolCalls,
        sources,
        stats: result.finalMessage?.metadata?.stats as Record<string, unknown> | undefined,
        error: capturedError,
        streamErrorText: result.streamErrorText,
        threw: result.threw
      }
    },
    async generate(callOptions) {
      const srv = requireServer()
      const defaultBaseUrl = callOptions.raw ? srv.rawBaseUrl : srv.baseUrl
      const { provider, model } = makeAimockProviderAndModel(
        { adapterFamily: 'openai', ...callOptions },
        defaultBaseUrl
      )
      const { config } = await resolveProviderAiSdkConfig(provider, model)

      const steps: StepResult<ToolSet>[] = []
      const agent = new Agent({
        ...config,
        modelId: callOptions.modelId,
        messageId: 'assistant-msg',
        ...(callOptions.tools ? { tools: callOptions.tools } : {}),
        ...(callOptions.contextOwner ? { contextOwner: callOptions.contextOwner } : {}),
        options: { maxRetries: 0, ...callOptions.options },
        hookParts: [
          {
            onStepFinish: (step) => {
              steps.push(step)
            }
          }
        ]
      })

      const signal = new AbortController().signal
      const res = await agent.generate({ prompt: callOptions.prompt ?? 'Run test' }, signal, 'generate')
      return { ...res, steps }
    },
    async gatewayResponses(params, callOptions = {}) {
      const srv = requireServer()
      const requestedModel = typeof params.model === 'string' && params.model ? params.model : 'openai:aimock'
      const modelId = callOptions.modelId ?? requestedModel.split(':').pop() ?? requestedModel
      const defaultBaseUrl = callOptions.raw ? srv.rawBaseUrl : srv.baseUrl
      const { provider, model } = makeAimockProviderAndModel(
        {
          modelId,
          endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
          adapterFamily: callOptions.adapterFamily ?? 'openai',
          providerId: callOptions.providerId ?? 'openai'
        },
        defaultBaseUrl
      )
      const converter = new OpenAiResponsesMessageConverter()
      const uiMessages = converter.toUIMessages(params)
      const streamOpts = converter.extractStreamOptions(params)
      const providerOptions = converter.extractProviderOptions(provider, model, params)
      const tools = converter.toAiSdkTools(params)
      const { config } = await resolveProviderAiSdkConfig(provider, model)

      const agent = new Agent({
        ...config,
        modelId,
        messageId: 'gateway-msg',
        contextOwner: 'caller',
        ...(tools ? { tools } : {}),
        options: {
          maxRetries: 0,
          ...streamOpts,
          ...(providerOptions ? { providerOptions } : {})
        }
      })

      const signal = new AbortController().signal
      const rawChunks: UIMessageChunk[] = []
      const chunkStream = agent.stream(uiMessages, signal).pipeThrough(
        new TransformStream<UIMessageChunk, UIMessageChunk>({
          transform(chunk, controller) {
            rawChunks.push(chunk)
            controller.enqueue(chunk)
          }
        })
      )

      const adapter = new AiSdkToOpenAiResponsesSse({
        model: requestedModel,
        resolveClientToolCall: (name) => converter.resolveClientToolCall(name)
      })
      const formatter = new OpenAiResponsesSseFormatter()
      const events: ResponseStreamEvent[] = []
      const sseLines: string[] = []
      const reader = adapter.transform(chunkStream).getReader()
      try {
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          events.push(next.value)
          sseLines.push(formatter.formatEvent(next.value))
        }
      } finally {
        reader.releaseLock()
      }

      return {
        events,
        rawSse: sseLines.join(''),
        chunks: rawChunks,
        upstreamRequests: srv.requests
      }
    }
  }

  return handle
}
