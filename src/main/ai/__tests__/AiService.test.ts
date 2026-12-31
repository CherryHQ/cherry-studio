import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'

import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { FetchFunction } from '@ai-sdk/provider-utils'
import type { CreateMessageRequestParamsBase } from '@modelcontextprotocol/client'
import { trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { startAimockServer } from '@test-helpers/ai/aimockServer'
import { defaultServiceInstances } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import {
  APICallError,
  generateImage,
  generateText,
  modelMessageSchema,
  NoImageGeneratedError,
  RetryError,
  streamText,
  type UIMessageChunk
} from 'ai'
import { net, session } from 'electron'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import type * as AiCoreModule from '@cherrystudio/ai-core'
import { ImageResponseContractError } from '@main/ai/imageResponseContractError'
import { serializeError } from '@main/ai/utils/serializeError'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { t } from '@main/i18n'
import type * as ImageDownloadModule from '@main/utils/downloadAsBase64'
import { sanitizeSeedreamImageParams, validateSeedreamImageParams } from '@shared/ai/seedreamImageContract'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import { FileEntrySchema } from '@shared/data/types/file'
import { createUniqueModelId, ENDPOINT_TYPE, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import { isGatewayRoutableModel } from '@shared/utils/model'

import type * as ImageTransportRegistryModule from '../provider/custom/imageTransportRegistry'
import type * as ListModelsModule from '../provider/listModels'
import { composeHooks } from '../runtime/aiSdk/params/composeHooks'
import { canRepairAutoToolChoice } from '../runtime/aiSdk/retry/chatAutoToolChoiceRetry'
import type { createRetryableWrap } from '../runtime/aiSdk/retry/createRetryableWrap'
import type { readRetryPolicy } from '../runtime/aiSdk/retry/retryPolicy'
import type { AiStreamRequest } from '../types/requests'
import type * as CustomFetchModule from '../utils/customFetch'
import { normalizeImageEditInputs } from '../utils/normalizeImageEditInputs'
import { makeModel } from './fixtures/model'
import { makeProvider } from './fixtures/provider'

type AiServicePrivate = {
  generateTextWithMode: (...args: never[]) => Promise<unknown>
  buildAgentParamsFor: (...args: never[]) => Promise<unknown>
  resolveTransportFor: (...args: never[]) => Promise<unknown>
  trackUsage: (...args: never[]) => void
}

const mockGenerateImage = vi.fn()
const mockAgentGenerate = vi.fn()
const mockCreateAgent = vi.fn()
const mockRerank = vi.fn()
const mockEmbedMany = vi.fn()
const mockDownloadImageAsBase64 = vi.fn()
const mockDownloadPublicImageAsBase64 = vi.fn()
const mockApplicationGet = vi.fn()
const mockAssistantGetById = vi.fn()
const mockMessageGetById = vi.fn()
const mockMessageUpdate = vi.fn()
const mockMessageApplyApproval = vi.fn()
const mockMessageRevertApproval = vi.fn()
const mockProviderGetByProviderId = vi.fn()
const mockProviderGetRotatedApiKey = vi.fn()
const mockProviderResolveApiKey = vi.fn()
const mockModelGetByKey = vi.fn()
const mockCreateRetryableWrap = vi.fn<typeof createRetryableWrap>(() => undefined)
const mockRouteAutoTurn = vi.fn()
const mockResolveServersForAssistant = vi.fn<(...args: unknown[]) => unknown[]>(() => [])
const mockBuildFallbackModels = vi.fn((_options?: unknown) => {
  return [] as unknown[]
})
const mockBuildApiKeyFallbackModels = vi.fn((_options?: unknown) => {
  return [] as unknown[]
})
const mockReadRetryPolicy = vi.fn<typeof readRetryPolicy>(() => ({
  enabled: true,
  maxAttempts: 3,
  backoffEnabled: true,
  fallbackModelIds: ['fallback::model']
}))
const mockReadImageMaxRetries = vi.fn(() => 2)
const mockGetImageGenerationSupport = vi.fn()
const mockResolveImageTransport = vi.fn()
const mockListProviderRegistryModels = vi.fn()
const mockIsRegistryProvider = vi.fn()
const mockListModelsFromProvider = vi.fn()
const mockInstallBuiltinSkills = vi.fn()
const mockReconcileSkills = vi.fn()
const mockSyncExternalExports = vi.fn()
const mockRegisterBuiltinTools = vi.fn()
const mockInstallProviderUserAgentInterceptor = vi.fn(() => vi.fn())
const mockRecordRequest = vi.fn()
const mockAddFileRefsTx = vi.fn()

vi.mock('../messages/attachmentWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  return {
    default: (options: ConstructorParameters<typeof Worker>[1]) =>
      new Worker('./src/main/ai/messages/attachmentWorker.ts', {
        ...options,
        execArgv: ['--require', 'tsx/cjs'],
        env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.node.json' }
      })
  }
})

vi.mock('@application', () => ({
  application: {
    get: (name: string) =>
      name === 'RuntimeActivityService' ? defaultServiceInstances.RuntimeActivityService : mockApplicationGet(name),
    getPath: vi.fn((key: string, filename?: string) => (filename ? `/mock/${key}/${filename}` : `/mock/${key}`))
  }
}))

vi.mock('@data/services/AssistantService', () => ({
  assistantDataService: {
    getById: (...args: unknown[]) => mockAssistantGetById(...args)
  }
}))

vi.mock('@data/services/JobService', () => ({
  jobService: {
    addFileRefsTx: (...args: unknown[]) => mockAddFileRefsTx(...args)
  }
}))

vi.mock('@main/utils/builtinSkills', () => ({
  installBuiltinSkills: (...args: unknown[]) => mockInstallBuiltinSkills(...args)
}))

vi.mock('../skills/SkillService', () => ({
  skillService: {
    reconcileSkills: (...args: unknown[]) => mockReconcileSkills(...args),
    syncExternalExports: (...args: unknown[]) => mockSyncExternalExports(...args)
  }
}))

vi.mock('../tools/adapters/aiSdk/builtin/registerBuiltinTools', () => ({
  registerBuiltinTools: (...args: unknown[]) => mockRegisterBuiltinTools(...args)
}))

vi.mock('../utils/customFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof CustomFetchModule>()),
  installProviderUserAgentInterceptor: () => mockInstallProviderUserAgentInterceptor(),
  // The inline health-check probe resolves the real provider config, which
  // defaults providerSettings.fetch to customFetch — a stub keeps it inert.
  // Model listing issues its HTTP through the same fetch, so tests that exercise the
  // real listing path stub this mock with the response they expect.
  customFetch: vi.fn()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: (...args: unknown[]) => mockProviderGetByProviderId(...args),
    getRotatedApiKey: (...args: unknown[]) => mockProviderGetRotatedApiKey(...args),
    resolveApiKey: (...args: unknown[]) => mockProviderResolveApiKey(...args)
  }
}))

vi.mock('@main/data/services/ModelService', () => ({
  modelService: {
    getByKey: (...args: unknown[]) => mockModelGetByKey(...args)
  }
}))

vi.mock('@data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    resolveReasoningProfile: () => ({ format: 'none', wire: { disabled: true } }),
    resolveServiceTierControl: () => undefined,
    getImageGenerationSupport: (...args: unknown[]) => mockGetImageGenerationSupport(...args),
    listProviderRegistryModels: (...args: unknown[]) => mockListProviderRegistryModels(...args),
    isRegistryProvider: (...args: unknown[]) => mockIsRegistryProvider(...args)
  }
}))

// Inline health-check probes resolve the transport through this module. Keep
// `hasImageTransport` real (routing tests depend on the true registry) and stub
// only the transport resolution so submit never reaches the network.
vi.mock('../provider/custom/imageTransportRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof ImageTransportRegistryModule>()
  return {
    ...actual,
    resolveImageTransport: (...args: unknown[]) => mockResolveImageTransport(...args)
  }
})

vi.mock('../provider/listModels', async (importOriginal) => {
  const actual = await importOriginal<typeof ListModelsModule>()
  return {
    ...actual,
    listModels: (...args: unknown[]) => mockListModelsFromProvider(...args)
  }
})
vi.mock('@main/utils/downloadAsBase64', async (importOriginal) => {
  const actual = await importOriginal<typeof ImageDownloadModule>()
  return {
    ...actual,
    downloadImageAsBase64: (...args: unknown[]) => mockDownloadImageAsBase64(...args),
    downloadPublicImageAsBase64: (...args: unknown[]) => mockDownloadPublicImageAsBase64(...args)
  }
})

vi.mock('@main/data/services/MessageService', () => ({
  messageService: {
    getById: (...args: unknown[]) => mockMessageGetById(...args),
    update: (...args: unknown[]) => mockMessageUpdate(...args),
    applyToolApprovalDecisions: (...args: unknown[]) => mockMessageApplyApproval(...args),
    revertToolApprovalDecisions: (...args: unknown[]) => mockMessageRevertApproval(...args)
  }
}))

vi.mock('@cherrystudio/ai-core', () => ({
  createExecutor: async () => ({ generateText: mockAgentGenerate }),
  createAgent: (...args: unknown[]) => mockCreateAgent(...args),
  definePlugin: (plugin: unknown) => plugin,
  embedMany: async (...args: unknown[]) => {
    const params = args[2] as { onProviderCallStart?: () => (event: unknown) => void }
    const handler = params.onProviderCallStart?.()
    const result = await mockEmbedMany(...args)
    handler?.({
      modality: 'embedding',
      requestId: 'ai-core:embedding:test',
      providerId: args[0],
      modelId: 'test-embedding-model',
      usage: result.usage,
      metrics: { timeCompletionMs: 10 },
      completedAt: 100
    })
    return result
  },
  generateImage: async (...args: unknown[]) => {
    const params = args[2] as { onProviderCallStart?: () => (event: unknown) => void }
    const handler = params.onProviderCallStart?.()
    const result = await mockGenerateImage(...args)
    handler?.({
      modality: 'image',
      requestId: 'ai-core:image:test',
      providerId: args[0],
      modelId: 'test-model',
      imageCount: result.images?.length ?? 0,
      metrics: { timeCompletionMs: 10 },
      completedAt: 100
    })
    return result
  },
  rerank: async (...args: unknown[]) => {
    const params = args[2] as { onProviderCallStart?: () => (event: unknown) => void }
    const handler = params.onProviderCallStart?.()
    const result = await mockRerank(...args)
    handler?.({
      modality: 'rerank',
      requestId: 'ai-core:rerank:test',
      providerId: args[0],
      modelId: 'test-reranker',
      metrics: { timeCompletionMs: 10 },
      completedAt: 100
    })
    return result
  }
}))

vi.mock('@main/data/services/AiUsageRecordService', async (importActual) => {
  const actual = await importActual<object>()
  return {
    ...actual,
    aiUsageRecordService: {
      recordInvocation: (...args: unknown[]) => mockRecordRequest(...args)
    }
  }
})

vi.mock(import('../runtime/aiSdk/retry/createRetryableWrap'), async (importOriginal) => ({
  ...(await importOriginal()),
  createRetryableWrap: mockCreateRetryableWrap
}))

vi.mock(import('../tools/adapters/aiSdk/mcp/resolveAssistantMcpTools'), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveServersForAssistant: (...args: unknown[]) => mockResolveServersForAssistant(...args) as never
}))

vi.mock('../runtime/aiSdk/retry/buildFallbackModels', () => ({
  buildFallbackModels: (options: unknown) => mockBuildFallbackModels(options)
}))

vi.mock('../runtime/aiSdk/retry/buildApiKeyFallbackModels', () => ({
  buildApiKeyFallbackModels: (options: unknown) => mockBuildApiKeyFallbackModels(options)
}))

vi.mock(import('../runtime/aiSdk/retry/retryPolicy'), async (importOriginal) => ({
  ...(await importOriginal()),
  readImageMaxRetries: () => mockReadImageMaxRetries(),
  readRetryPolicy: () => mockReadRetryPolicy()
}))

const { listModels: listModelsFromProviderActual } =
  await vi.importActual<typeof ListModelsModule>('../provider/listModels')
const {
  AiService,
  imageInputEntryParams,
  mergeProviderModelsWithRegistry,
  resolveGeneratedImageMediaType,
  resolveRequiredNativeFileSupport
} = await import('../AiService')
const { Agent } = await import('../runtime/aiSdk')
const { measureTurnMessages, modelRouterRegistry } = await import('../routing')
const { CHERRY_CLOUD_AUTO_MODEL_ID } = await import('@shared/data/presets/cherryai')
const routing = await import('../messages/attachmentRouting')
const extraction = await import('../messages/attachmentTextExtraction')
const { messageService } = await import('@main/data/services/MessageService')
const { AiStreamAdmissionError } = await import('../streamManager')

/**
 * Instantiate `AiService` directly (without going through the lifecycle
 * container) so unit tests can drive its methods in isolation.
 */
function createService(): InstanceType<typeof AiService> {
  BaseService.resetInstances()
  return new (AiService as any)()
}

describe('AiService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    modelRouterRegistry.clearForTest()
    modelRouterRegistry.register({
      modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
      agentConversationId: (sessionId: string) => `agent-session:${sessionId}`,
      route: mockRouteAutoTurn
    })
    mockCreateAgent.mockReset()
    mockAssistantGetById.mockReturnValue(undefined)
    mockReadRetryPolicy.mockReturnValue({
      enabled: true,
      maxAttempts: 3,
      backoffEnabled: true,
      fallbackModelIds: ['fallback::model']
    })
    mockAgentGenerate.mockResolvedValue({
      text: 'ok',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokenDetails: {}, outputTokenDetails: {} },
      finishReason: 'stop',
      rawFinishReason: 'end_turn',
      steps: []
    })
    mockCreateAgent.mockResolvedValue({ generate: mockAgentGenerate })
    mockProviderGetRotatedApiKey.mockReturnValue('test-key')
    mockIsRegistryProvider.mockReturnValue(false)
    mockProviderResolveApiKey.mockImplementation((_id: string, override?: string) => ({
      value: override ?? 'test-key',
      apiKeySelection: { attribution: override ? ('matched' as const) : ('unknown' as const) }
    }))
    mockProviderGetByProviderId.mockReturnValue({
      id: 'test-provider',
      name: 'Test Provider',
      apiKeys: [],
      authType: 'api-key',
      reportsActualCost: false,
      settings: {},
      isEnabled: true
    })
    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-model',
      providerId: 'test-provider',
      apiModelId: 'test-model',
      name: 'Test Model',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })
    // Default: resolve, like the real usage-record store's best-effort contract. Individual
    // tests override with mockRejectedValueOnce to exercise the failure path.
    mockRecordRequest.mockResolvedValue(undefined)
  })

  it('checks Codex over sticky SSE before the deadline even when upgraded sockets stay silent', async () => {
    const { customFetch } = await import('../utils/customFetch')
    const { OAuthRuntimeService } = await import('@main/services/oauth/runtime/OAuthRuntimeService')
    const oauth = new OAuthRuntimeService()
    const token = vi.spyOn(oauth, 'getValidAccessToken').mockResolvedValue({ accessToken: 'test', accountId: 'acct' })
    mockApplicationGet.mockImplementation(
      (name: keyof typeof defaultServiceInstances) =>
        ({
          ...defaultServiceInstances,
          OAuthRuntimeService: oauth,
          ProxyService: { appliedProxyKey: 'direct' },
          CacheService: { getPersist: () => ({ checkedAt: Date.now() }) }
        })[name]
    )
    const received = vi.fn()
    const server = createServer((req, res) => {
      received(req.headers)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const item = { type: 'message', id: 'msg' }
      for (const event of [
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_text.delta', item_id: item.id, delta: 'OK' },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: { id: 'r', status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } }
        }
      ])
        res.write('data: ' + JSON.stringify(event) + '\n\n')
      res.end()
    })
    const ws = new WebSocketServer({ server })
    const upgraded = vi.fn()
    ws.on('connection', upgraded)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const id = 'openai-codex'
    const endpoint = ENDPOINT_TYPE.OPENAI_RESPONSES
    const model = makeModel({
      id: 'openai-codex::gpt-6.3-astra',
      providerId: id,
      apiModelId: 'gpt-6.3-astra',
      endpointTypes: [endpoint]
    })
    mockModelGetByKey.mockReturnValue(model)
    mockProviderGetByProviderId.mockReturnValue(
      makeProvider({
        id,
        presetProviderId: id,
        authType: 'oauth',
        defaultChatEndpoint: endpoint,
        endpointConfigs: { [endpoint]: { baseUrl } },
        settings: { ...makeProvider().settings, extraHeaders: { 'Session-Id': 'configured' } }
      })
    )
    const previousProxy = session.defaultSession.resolveProxy
    Object.assign(session.defaultSession, { resolveProxy: vi.fn().mockResolvedValue('DIRECT') })
    vi.mocked(customFetch).mockImplementationOnce((input, init) => fetch(input, init))
    mockCreateAgent.mockImplementationOnce(({ providerSettings, modelId }) => ({
      stream: (options: Parameters<typeof streamText>[0]) =>
        streamText({
          ...options,
          model: createOpenAI(providerSettings).responses(modelId),
          maxRetries: 0,
          onError: () => {}
        })
    }))
    try {
      const result = createService().checkModel({ uniqueModelId: model.id, requestOptions: { maxRetries: 0 } })
      await expect(result).resolves.toEqual({ latency: expect.any(Number) })
      expect((await result).latency).toBeLessThan(15000)
      expect(upgraded).not.toHaveBeenCalled()
      expect(ws.clients.size).toBe(0)
      expect(received).toHaveBeenCalledTimes(1)
      const headers = received.mock.calls[0][0]
      expect(headers['session-id']).toBe('configured')
      expect(headers['x-cherry-codex-topic']).toBeUndefined()
      expect(headers['x-client-request-id']).toBe(headers['session-id'])
    } finally {
      session.defaultSession.resolveProxy = previousProxy
      token.mockRestore()
      vi.mocked(customFetch).mockReset()
      for (const client of ws.clients) client.terminate()
      ws.close()
      server.close()
    }
  }, 20000)

  it.each([
    ['ordinary chat', undefined, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, [], true, 2],
    ['disabled retries', undefined, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, [], false, 0],
    ['caller', 'caller', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, [], false, 2],
    ['Responses', undefined, ENDPOINT_TYPE.OPENAI_RESPONSES, [], false, 2],
    [
      'custom choice',
      undefined,
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      [{ name: 'tool_choice', type: 'string', value: 'auto' }],
      false,
      2
    ]
  ] as const)(
    'gates auto tool choice repair for %s in both text paths',
    async (_case, contextOwner, endpointType, customParameters, enabled, maxRetries) => {
      const service = createService()
      vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
        sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'test-model' },
        credentialReceipt: { attribution: 'unknown' },
        provider: makeProvider(),
        model: { ...makeModel(), customParameters },
        endpointType,
        plugins: [],
        options: {},
        hookParts: [],
        nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
        fileAttachments: []
      })
      const stream = vi.spyOn(Agent.prototype, 'stream').mockReturnValueOnce(new ReadableStream())
      const request = {
        contextOwner,
        conversation: { id: 'conversation-1', topicId: 'topic-1' },
        requestOptions: { maxRetries, signal: new AbortController().signal }
      }
      await service.streamText({ ...request, trigger: 'submit-message', messages: [] })
      stream.mockRestore()
      await service.generateText({ ...request, uniqueModelId: 'test-provider::test-model', prompt: 'hello' })
      expect(mockCreateRetryableWrap).toHaveBeenCalledTimes(2)
      for (const [options] of mockCreateRetryableWrap.mock.calls) {
        const primary = options.primaryToolChoice
        expect(!!primary && canRepairAutoToolChoice(primary.endpointType, primary.model)).toBe(enabled)
        if (maxRetries === 0) expect(options.requestRepairRetries).toBe(0)
      }
    }
  )

  it.each(['stream', 'generate'] as const)(
    'starts a Cherry Cloud Auto %s turn on the routed model and falls back only to the routed models',
    async (path) => {
      const service = createService()
      const buildAgentParamsFor = vi
        .spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor')
        .mockResolvedValue({
          sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'flash' },
          credentialReceipt: { attribution: 'unknown' },
          provider: makeProvider(),
          model: makeModel(),
          endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          plugins: [],
          options: {},
          hookParts: [],
          nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
          fileAttachments: []
        })
      const route = {
        uniqueModelId: 'cherryai-subscription::flash',
        fallbackModelIds: ['cherryai-subscription::reserve'],
        shouldSwitchModel: vi.fn(() => true),
        wrapAttempt: vi.fn((model: unknown) => model)
      }
      mockRouteAutoTurn.mockResolvedValueOnce(route)
      mockReadRetryPolicy.mockReturnValue({
        enabled: false,
        maxAttempts: 3,
        backoffEnabled: false,
        fallbackModelIds: ['test-provider::user-fallback']
      })
      const request = {
        uniqueModelId: CHERRY_CLOUD_AUTO_MODEL_ID,
        conversation: { id: 'conversation-1', topicId: 'topic-1' },
        requestOptions: { signal: new AbortController().signal }
      }

      if (path === 'stream') {
        const stream = vi.spyOn(Agent.prototype, 'stream').mockReturnValueOnce(new ReadableStream())
        await service.streamText({ ...request, trigger: 'submit-message', messages: [] })
        stream.mockRestore()
      } else {
        await service.generateText({ ...request, prompt: 'hello' })
      }

      expect(buildAgentParamsFor.mock.calls[0][0]).toMatchObject({ uniqueModelId: route.uniqueModelId })
      const [options] = mockCreateRetryableWrap.mock.calls[0]
      // The user's own fallbacks and disabled retry never apply to Auto's routed attempts.
      expect(options.retryPolicy).toMatchObject({
        enabled: true,
        maxAttempts: 0,
        fallbackModelIds: route.fallbackModelIds
      })
      expect(options.attemptPolicy?.canSwitchModel).toBe(route.shouldSwitchModel)
    }
  )

  it.each([
    ['records the model that answered', 'cherryai-subscription::reserve'],
    ['records nothing when every attempt failed', null]
  ] as const)('an Auto chat turn %s in the reply metadata', async (_case, answeredModelId) => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'flash' },
      credentialReceipt: { attribution: 'unknown' },
      provider: makeProvider(),
      model: makeModel(),
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      plugins: [],
      options: {},
      hookParts: [],
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
      fileAttachments: []
    })
    let answered: string | null = null
    mockRouteAutoTurn.mockResolvedValueOnce({
      uniqueModelId: 'cherryai-subscription::flash',
      fallbackModelIds: ['cherryai-subscription::reserve'],
      shouldSwitchModel: vi.fn(() => true),
      answeredModelId: () => answered,
      wrapAttempt: vi.fn((model: unknown) => model)
    })
    mockModelGetByKey.mockReturnValue({ name: 'Reserve Pro' })
    const content: UIMessageChunk[] = [
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'hi' },
      { type: 'text-end', id: 't1' }
    ]
    const stream = vi.spyOn(Agent.prototype, 'stream').mockReturnValueOnce(
      new ReadableStream({
        start(controller) {
          controller.enqueue(content[0])
          // The first model failed before content; the attempt that answers locks the turn.
          answered = answeredModelId
          for (const chunk of content.slice(1)) controller.enqueue(chunk)
          controller.close()
        }
      })
    )

    const source = await service.streamText({
      uniqueModelId: CHERRY_CLOUD_AUTO_MODEL_ID,
      conversation: { id: 'conversation-1', topicId: 'topic-1' },
      requestOptions: { signal: new AbortController().signal },
      trigger: 'submit-message',
      messages: []
    })
    stream.mockRestore()
    if (source.kind !== 'chunks') throw new Error('expected a chunk stream')
    const chunks: UIMessageChunk[] = []
    for await (const chunk of source.stream) chunks.push(chunk)

    expect(chunks.filter((chunk) => chunk.type !== 'message-metadata')).toEqual(content)
    expect(chunks.filter((chunk) => chunk.type === 'message-metadata')).toEqual(
      answeredModelId
        ? [
            {
              type: 'message-metadata',
              messageMetadata: {
                answeredModel: { id: 'reserve', name: 'Reserve Pro', provider: 'cherryai-subscription' }
              }
            }
          ]
        : []
    )
  })

  it('routes an Auto turn with the assistant prompt and the servers automatic MCP mode offers', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'flash' },
      credentialReceipt: { attribution: 'unknown' },
      provider: makeProvider(),
      model: makeModel(),
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      plugins: [],
      options: {},
      hookParts: [],
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
      fileAttachments: []
    })
    mockRouteAutoTurn.mockResolvedValueOnce({
      uniqueModelId: 'cherryai-subscription::flash',
      fallbackModelIds: [],
      shouldSwitchModel: vi.fn(() => false),
      answeredModelId: () => null,
      wrapAttempt: vi.fn((model: unknown) => model)
    })
    const assistant = {
      id: 'assistant-1',
      modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
      prompt: 'Answer as a release reviewer.',
      knowledgeBaseIds: [],
      mcpServerIds: [],
      settings: { mcpMode: 'auto' }
    }
    mockAssistantGetById.mockReturnValue(assistant)
    // No server is linked: automatic mode offers the active ones anyway.
    mockResolveServersForAssistant.mockReturnValue([{ id: 'filesystem' }])

    await service.generateText({
      assistantId: assistant.id,
      conversation: { id: 'conversation-1', topicId: 'topic-1' },
      prompt: 'hello',
      requestOptions: { signal: new AbortController().signal }
    })

    expect(mockResolveServersForAssistant).toHaveBeenCalledWith(assistant, 'auto')
    expect(mockRouteAutoTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        content: measureTurnMessages(undefined, 'hello', 'Answer as a release reviewer.'),
        usesTools: true
      })
    )
  })

  it('leaves a caller-owned Auto request to its caller', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'auto' },
      credentialReceipt: { attribution: 'unknown' },
      provider: makeProvider(),
      model: makeModel(),
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      plugins: [],
      options: {},
      hookParts: [],
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
      fileAttachments: []
    })

    await service.generateText({
      uniqueModelId: CHERRY_CLOUD_AUTO_MODEL_ID,
      contextOwner: 'caller',
      conversation: { id: 'conversation-1' },
      prompt: 'hello'
    })

    expect(mockRouteAutoTurn).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'tracks archived outputs across compaction and in-loop offload (retained %s)',
    async (retained) => {
      const service = createService()
      const persistedOutputPaths = new Set<string>()
      vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
        sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'test-model' },
        credentialReceipt: { attribution: 'unknown' },
        provider: makeProvider(),
        model: makeModel(),
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        plugins: [],
        options: { context: { persistedOutputPaths } },
        hookParts: [],
        nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
        fileAttachments: []
      })
      const stream = vi.spyOn(Agent.prototype, 'stream').mockReturnValueOnce(new ReadableStream())
      await service.streamText({
        trigger: 'submit-message',
        messages: [],
        conversation: { id: 'conversation-1', topicId: 'topic-1' },
        retainedContext: { fileAttachments: [], persistedOutputPaths: new Set(retained ? ['/abs/blob'] : []) },
        requestOptions: { maxRetries: 2, signal: new AbortController().signal }
      })
      stream.mockRestore()
      const { hasPersistedOutputs } = mockCreateRetryableWrap.mock.calls[0][0]
      expect(hasPersistedOutputs?.()).toBe(retained)
      persistedOutputPaths.add('/abs/new')
      expect(hasPersistedOutputs?.()).toBe(true)
    }
  )

  it('vetoes Doctor chat probes and saved chat requests for Decisions models only', async () => {
    const service = createService()
    mockApplicationGet.mockImplementation((name: keyof typeof defaultServiceInstances) => defaultServiceInstances[name])
    const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    mockProviderGetByProviderId.mockReturnValue(
      makeProvider({
        id: 'openrouter',
        defaultChatEndpoint: endpoint,
        endpointConfigs: { [endpoint]: { adapterFamily: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1/' } }
      })
    )
    const legacy = makeModel({
      id: 'openrouter::typesafe/jev-1.13',
      providerId: 'openrouter',
      apiModelId: 'typesafe/jev-1.13',
      endpointTypes: [endpoint],
      supportsChat: false,
      isEnabled: false
    })
    mockModelGetByKey.mockReturnValue(legacy)
    expect.soft(service.prepareModelCheck(legacy.id).supportsChat).toBe(false)
    await expect(
      service.generateText({ uniqueModelId: legacy.id, conversation: { id: 'saved' }, prompt: 'hello' })
    ).rejects.toMatchObject({ modelType: 'languageModel', modelId: legacy.apiModelId })
    expect(mockCreateAgent).not.toHaveBeenCalled()
    expect(mockAgentGenerate).not.toHaveBeenCalled()
    const router = makeModel({
      id: 'openrouter::typesafe/jev-router',
      providerId: 'openrouter',
      apiModelId: 'typesafe/jev-router',
      endpointTypes: [endpoint]
    })
    mockModelGetByKey.mockReturnValue(router)
    expect(service.prepareModelCheck(router.id).supportsChat).toBe(true)
    await expect(
      service.generateText({ uniqueModelId: router.id, conversation: { id: 'saved' }, prompt: 'hello' })
    ).resolves.toMatchObject({ text: 'ok' })
  })

  describe('sleep prevention', () => {
    afterEach(() => vi.restoreAllMocks())

    it.each(['text', 'image', 'embedding', 'rerank'] as const)(
      'holds independently for concurrent %s requests and releases on success, error, and abort',
      async (modality) => {
        const holds = new Set<symbol>()
        vi.spyOn(defaultServiceInstances.RuntimeActivityService, 'begin').mockImplementation(() => {
          const token = Symbol()
          holds.add(token)
          return {
            dispose: vi.fn(() => {
              holds.delete(token)
            })
          }
        })
        const imageSave = Promise.withResolvers<unknown>()
        let savingImage = false
        mockApplicationGet.mockImplementation((name: string) =>
          name === 'FileManager'
            ? {
                createInternalEntry: () => {
                  savingImage = true
                  return imageSave.promise
                }
              }
            : defaultServiceInstances[name as keyof typeof defaultServiceInstances]
        )
        const service = createService()
        const transport = {
          sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-model' },
          credentialReceipt: { attribution: 'unknown' },
          provider: mockProviderGetByProviderId(),
          model: mockModelGetByKey(),
          plugins: [],
          options: {},
          hookParts: [],
          nativeFileSupport: { image: false, pdf: false, audio: false, video: false }
        }
        vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue(transport)
        vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue(transport)
        mockResolveImageTransport.mockReturnValue(undefined)
        const pending: Array<ReturnType<typeof Promise.withResolvers<unknown>>> = []
        const providerCall = (...args: unknown[]) => {
          const call = Promise.withResolvers<unknown>()
          const { abortSignal: signal } = (modality === 'text' ? args[0] : args[2]) as { abortSignal?: AbortSignal }
          signal?.addEventListener('abort', () => call.reject(signal.reason), { once: true })
          pending.push(call)
          return call.promise
        }
        const sdkMock = {
          text: mockAgentGenerate,
          image: mockGenerateImage,
          embedding: mockEmbedMany,
          rerank: mockRerank
        }[modality]
        sdkMock.mockImplementation(providerCall)
        const request = { uniqueModelId: 'test-provider::test-model' as const }
        const run = (signal?: AbortSignal) => {
          const input = { ...request, requestOptions: { signal, maxRetries: 0 } }
          switch (modality) {
            case 'text':
              return service.generateText({ ...input, conversation: { id: 'power-test' }, prompt: 'hi' })
            case 'image':
              return service.generateImage({ ...input, prompt: 'a cherry', paramValues: {}, cleanupPolicy: 'manual' })
            case 'embedding':
              return service.embedMany({ ...input, values: ['hi'] })
            case 'rerank':
              return service.rerank({ ...input, query: 'hi', documents: ['hi'] })
          }
        }
        const first = run()
        const second = run()
        await vi.waitFor(() => expect(pending).toHaveLength(2))
        expect(holds.size).toBe(2)
        pending[0].resolve({
          text: 'ok',
          usage: {},
          steps: [],
          images: [{ base64: 'YQ==' }],
          embeddings: [[1]],
          ranking: []
        })
        if (modality === 'image') {
          await vi.waitFor(() => expect(savingImage).toBe(true))
          expect(holds.size).toBe(2)
          imageSave.resolve({ id: 'saved-image' })
        }
        await first
        expect(holds.size).toBe(1)
        const failure = new Error('provider failed')
        const rejected = expect(second).rejects.toThrow('provider failed')
        pending[1].reject(failure)
        await rejected
        expect(holds.size).toBe(0)

        const controller = new AbortController()
        const cancelled = run(controller.signal)
        await vi.waitFor(() => expect(pending).toHaveLength(3))
        expect(holds.size).toBe(1)
        const aborted = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
        controller.abort()
        await aborted
        expect(holds.size).toBe(0)
      }
    )
  })

  it.each(['embedding', 'rerank', 'image'] as const)(
    'preserves developer HTTP traces for direct %s requests without a conversation',
    async (modality) => {
      const service = createService()
      const exporter = new InMemorySpanExporter()
      const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
      vi.spyOn(trace, 'getTracer').mockReturnValue(tracerProvider.getTracer('test'))
      mockApplicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return defaultServiceInstances.PreferenceService
        if (name === 'FileManager') return { createInternalEntry: vi.fn() }
        throw new Error(`Unexpected service: ${name}`)
      })
      mockProviderGetByProviderId.mockReturnValue(makeProvider())
      const { customFetch } = await import('../utils/customFetch')
      vi.mocked(customFetch).mockResolvedValue(new Response(null, { status: 204 }))
      const sdkRequest = async (_providerId: string, settings: { fetch: FetchFunction }) => {
        const response = await settings.fetch(`https://provider.test/${modality}`, { method: 'POST' })
        expect(response.status).toBe(204)
        return { embeddings: [[1]], ranking: [{ originalIndex: 0, score: 1 }], images: [{ base64: 'abc123' }] }
      }
      mockEmbedMany.mockImplementation(sdkRequest)
      mockRerank.mockImplementation(sdkRequest)
      mockGenerateImage.mockImplementation(sdkRequest)
      try {
        for (const enabled of [false, true]) {
          exporter.reset()
          MockMainPreferenceServiceUtils.setPreferenceValue('app.developer_mode.enabled', enabled)
          const request = { uniqueModelId: createUniqueModelId('test-provider', 'test-model') }
          if (modality === 'embedding') await service.embedMany({ ...request, values: ['hello'] })
          else if (modality === 'rerank') await service.rerank({ ...request, query: 'hello', documents: ['hello'] })
          else await service.generateImage({ ...request, prompt: 'a cherry', paramValues: {}, cleanupPolicy: 'manual' })
          const spans = exporter.getFinishedSpans()
          expect(spans).toHaveLength(enabled ? 1 : 0)
          if (enabled) {
            expect(spans[0].name).toBe('http.request')
            expect(spans[0].attributes['http.url']).toBe(`https://provider.test/${modality}`)
            expect(spans[0].attributes['trace.modelName']).toBe('Test Model')
            expect(spans[0].attributes['trace.topicId']).toBeUndefined()
          }
        }
      } finally {
        MockMainPreferenceServiceUtils.resetMocks()
        await tracerProvider.shutdown()
      }
    }
  )

  it('requires one stream topic while allowing a distinct conversation identity', () => {
    expectTypeOf<AiStreamRequest['conversation']>().toExtend<{ id: string; topicId: string }>()
    expectTypeOf<AiStreamRequest>().not.toHaveProperty('chatId')
  })

  it('converts MCP sampling text and media into valid AI SDK messages without enabling tools', async () => {
    const service = createService()
    const signal = new AbortController().signal
    const generate = vi.spyOn(service, 'generateText').mockImplementation(async (request) => {
      expect(request.messages?.map((message) => modelMessageSchema.parse(message))).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Describe these attachments.' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Previous attachments:' },
            { type: 'file', data: 'aW1hZ2U=', mediaType: 'image/png' },
            { type: 'file', data: 'YXVkaW8=', mediaType: 'audio/wav' }
          ]
        },
        {
          role: 'user',
          content: [
            { type: 'image', image: 'aW1hZ2U=', mediaType: 'image/png' },
            { type: 'file', data: 'YXVkaW8=', mediaType: 'audio/wav' }
          ]
        }
      ])
      expect(request).toMatchObject({
        uniqueModelId: 'test-provider::test-model',
        system: 'Be concise.',
        disableTools: true,
        callOverrides: { maxOutputTokens: 100, temperature: 0.2, stopSequences: ['END'] },
        requestOptions: { signal }
      })
      return { text: 'An image and audio.', finishReason: 'stop', rawFinishReason: 'end_turn' }
    })
    try {
      await expect(
        service.generateMcpSampling(
          'test-provider::test-model',
          {
            systemPrompt: 'Be concise.',
            maxTokens: 100,
            temperature: 0.2,
            stopSequences: ['END'],
            messages: [
              { role: 'user', content: { type: 'text', text: 'Describe these attachments.' } },
              {
                role: 'assistant',
                content: [
                  { type: 'text', text: 'Previous attachments:' },
                  { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
                  { type: 'audio', data: 'YXVkaW8=', mimeType: 'audio/wav' }
                ]
              },
              {
                role: 'user',
                content: [
                  { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
                  { type: 'audio', data: 'YXVkaW8=', mimeType: 'audio/wav' }
                ]
              }
            ]
          },
          signal
        )
      ).resolves.toEqual({
        model: 'test-provider::test-model',
        role: 'assistant',
        content: { type: 'text', text: 'An image and audio.' },
        stopReason: 'endTurn'
      })
    } finally {
      generate.mockRestore()
    }
  })

  it.each([
    { finishReason: 'length' as const, rawFinishReason: 'max_tokens', stopReason: 'maxTokens' },
    { finishReason: 'stop' as const, rawFinishReason: 'stop_sequence', stopReason: 'stopSequence' },
    { finishReason: 'stop' as const, rawFinishReason: 'end_turn', stopReason: 'endTurn' }
  ])(
    'maps $rawFinishReason sampling completion to $stopReason',
    async ({ finishReason, rawFinishReason, stopReason }) => {
      const service = createService()
      const generate = vi
        .spyOn(service, 'generateText')
        .mockResolvedValue({ text: 'answer', finishReason, rawFinishReason })
      try {
        await expect(
          service.generateMcpSampling(
            'test-provider::test-model',
            { maxTokens: 100, messages: [{ role: 'user', content: { type: 'text', text: 'Question' } }] },
            new AbortController().signal
          )
        ).resolves.toMatchObject({ stopReason })
      } finally {
        generate.mockRestore()
      }
    }
  )

  it.each(['tool_use', 'tool_result'] as const)('rejects unsupported sampling %s before generation', async (type) => {
    const service = createService()
    const generate = vi.spyOn(service, 'generateText')
    try {
      const content =
        type === 'tool_use'
          ? { type, id: 'tool-1', name: 'read_file', input: {} }
          : { type, toolUseId: 'tool-1', content: [{ type: 'text', text: 'secret' }] }
      await expect(
        service.generateMcpSampling(
          'test-provider::test-model',
          {
            maxTokens: 100,
            messages: [{ role: 'assistant', content }]
          } as CreateMessageRequestParamsBase,
          new AbortController().signal
        )
      ).rejects.toThrow(`Unsupported MCP sampling content type: ${type}`)
      expect(generate).not.toHaveBeenCalled()
    } finally {
      generate.mockRestore()
    }
  })

  describe('converted Chat pastes', () => {
    afterEach(() => vi.restoreAllMocks())

    async function streamPaste(providerId: string, contextWindow: number, maxInputTokens: number, paste: string) {
      const apiModelId = 'gpt-6.3-astra'
      const service = createService()
      const messages: NonNullable<AiStreamRequest['messages']> = [
        {
          id: 'current',
          role: 'user',
          parts: [
            {
              type: 'file',
              filename: 'pasted_text.txt',
              mediaType: 'text/plain',
              url: 'file:///paste.txt',
              providerMetadata: { cherry: { fileEntryId: 'paste', composerFileKind: 'pasted-text' } }
            }
          ]
        }
      ]
      mockApplicationGet.mockImplementation((name: keyof typeof defaultServiceInstances) =>
        name === 'FileManager' ? { getById: async () => ({ ext: 'txt' }) } : defaultServiceInstances[name]
      )
      vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
        sdkConfig: { providerId, providerSettings: {}, modelId: apiModelId },
        provider: makeProvider({ id: providerId }),
        model: makeModel({
          providerId,
          apiModelId,
          contextWindow,
          maxInputTokens,
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
        }),
        plugins: [],
        options: {},
        hookParts: [],
        nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
        fileAttachments: routing.collectFileAttachments(messages)
      })
      vi.spyOn(extraction, 'extractDocumentText').mockResolvedValue(paste)
      const stream = vi.spyOn(Agent.prototype, 'stream').mockReturnValue(new ReadableStream())
      await service.streamText({
        conversation: { id: 'conversation-1', topicId: 'topic-1' },
        trigger: 'submit-message',
        messageId: 'placeholder',
        messages,
        requestOptions: { signal: new AbortController().signal }
      })
      const [part] = stream.mock.calls[0][0][0].parts
      if (part.type !== 'text') throw new Error('Expected inline text')
      return part.text
    }

    it('pages an Astra paste at the Codex input budget with a matching read_file offset', async () => {
      const text = await streamPaste('openai-codex', 272_000, 144_000, 'A'.repeat(200_000))
      const length = text.match(/A{2,}/)?.[0].length ?? 0
      expect(length).toBeGreaterThan(8_000)
      expect(length).toBeLessThanOrEqual(129_600)
      expect(text).toContain(`[Truncated ${length}/200000 chars — call read_file("pasted_text.txt", offset=${length})`)
    })

    it('inlines a 100k OpenAI Astra paste without sending the body to synchronous o200k', async () => {
      const paste = 'A'.repeat(100_000)
      const { loadGptO200kTokenizer } = await import('../tokens/textTokenizer')
      const count = vi.spyOn(await loadGptO200kTokenizer(), 'count')
      const text = await streamPaste('openai', 1_050_000, 922_000, paste)
      expect(text).toBe(`Attached file "pasted_text.txt":\n${paste}`)
      expect(count).toHaveBeenCalled()
      expect(count.mock.calls.some(([input]) => input.includes(paste))).toBe(false)
    })
  })

  describe('CherryIN imageCompression middleware wiring', () => {
    afterEach(() => vi.restoreAllMocks())

    async function runStreamAndInspectCompression(providerId: string, contextOwner?: 'caller') {
      const service = createService()
      // Keep the image large in pixels but below the shared outbound media compaction threshold.
      const png = await sharp({ create: { width: 2880, height: 1800, channels: 4, background: 'white' } })
        .png({ compressionLevel: 1 })
        .toBuffer()
      const originalDataUrl = `data:image/png;base64,${png.toString('base64')}`
      const messages: NonNullable<AiStreamRequest['messages']> = [
        {
          id: 'u1',
          role: 'user',
          parts: [
            { type: 'text', text: 'hi' },
            { type: 'file', mediaType: 'image/png', filename: 'screen.png', url: originalDataUrl }
          ]
        }
      ]
      const { cherryInImageCompressionFeature } =
        await import('../runtime/aiSdk/params/features/cherryInImageCompression')
      const scope = {
        provider: makeProvider({ id: providerId, presetProviderId: providerId }),
        request: { contextOwner }
      } as never
      const plugins = cherryInImageCompressionFeature.applies?.(scope)
        ? cherryInImageCompressionFeature.contributeModelAdapters!(scope)
        : []

      vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
        sdkConfig: { providerId, providerSettings: {}, modelId: 'gpt-4o' },
        provider: makeProvider({ id: providerId }),
        model: makeModel({
          providerId,
          apiModelId: 'gpt-4o',
          capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        }),
        plugins,
        options: {},
        hookParts: [],
        nativeFileSupport: { image: true, pdf: false, audio: false, video: false },
        fileAttachments: []
      })
      const prepareSpy = vi.spyOn(routing, 'prepareChatMessages')
      const streamSpy = vi.spyOn(Agent.prototype, 'stream').mockReturnValue(new ReadableStream())

      try {
        await service.streamText({
          conversation: { id: 'conversation-1', topicId: 'topic-1' },
          trigger: 'submit-message',
          messageId: 'placeholder',
          messages,
          contextOwner,
          requestOptions: { signal: new AbortController().signal }
        })

        expect(prepareSpy.mock.calls[0]?.[1]).not.toHaveProperty('imageCompression')
        const passedPart = streamSpy.mock.calls[0]?.[0]?.[0]?.parts?.[1] as { mediaType?: string; url?: string }
        expect(passedPart.mediaType).toBe('image/png')
        expect(passedPart.url).toBe(originalDataUrl)

        const agent = streamSpy.mock.instances[0] as InstanceType<typeof Agent>
        return { plugins: agent.params.plugins, png }
      } finally {
        prepareSpy.mockRestore()
        streamSpy.mockRestore()
      }
    }

    it('attaches cherryin-image-compression middleware for CherryIN only and preserves pre-dispatch prompt', async () => {
      const chatRun = await runStreamAndInspectCompression('cherryin')
      const chatPlugin = chatRun.plugins?.find((p) => p.name === 'cherryin-image-compression')
      expect(chatPlugin).toBeDefined()

      const chatCtx = { middlewares: [] as any[] }
      await chatPlugin!.configureContext!(chatCtx as never)
      const chatTransformed = await chatCtx.middlewares[0].transformParams({
        params: {
          prompt: [
            {
              role: 'user',
              content: [{ type: 'file', mediaType: 'image/png', data: chatRun.png.toString('base64') }]
            }
          ]
        }
      })
      const chatOut = chatTransformed.prompt[0].content[0]
      expect(chatOut.mediaType).toBe('image/jpeg')
      expect(await sharp(Buffer.from(chatOut.data, 'base64')).metadata()).toMatchObject({ width: 2000, height: 1250 })

      const callerRun = await runStreamAndInspectCompression('cherryin', 'caller')
      const callerPlugin = callerRun.plugins?.find((p) => p.name === 'cherryin-image-compression')
      expect(callerPlugin).toBeDefined()
      const callerCtx = { middlewares: [] as any[] }
      await callerPlugin!.configureContext!(callerCtx as never)
      const callerTransformed = await callerCtx.middlewares[0].transformParams({
        params: {
          prompt: [
            {
              role: 'user',
              content: [{ type: 'file', mediaType: 'image/png', data: callerRun.png.toString('base64') }]
            }
          ]
        }
      })
      const callerOut = callerTransformed.prompt[0].content[0]
      expect(callerOut.mediaType).toBe('image/jpeg')
      expect(await sharp(Buffer.from(callerOut.data, 'base64')).metadata()).toMatchObject({ width: 2880, height: 1800 })

      const openAiRun = await runStreamAndInspectCompression('openai')
      expect(openAiRun.plugins?.some((p) => p.name === 'cherryin-image-compression')).toBe(false)
    })
  })

  it('forwards the runtime message source without converting it into chunks', async () => {
    const service = createService()
    const source = {
      kind: 'messages' as const,
      onPart: () => ({ dispose() {} }),
      onMessageReconciled: () => ({ dispose() {} }),
      readParts: () => [{ partId: 'answer', payload: { type: 'text', text: 'Native answer' } }],
      stream: new ReadableStream({ start: (controller) => controller.close() })
    }
    mockApplicationGet.mockReturnValue({ openTurnStream: () => source })
    const result = await service.streamText({
      conversation: { id: 'session-1', topicId: 'agent-session:session-1' },
      trigger: 'submit-message',
      runtime: { kind: 'agent-session', sessionId: 'session-1', turnId: 'turn-1' },
      requestOptions: { signal: new AbortController().signal }
    })
    if (result.kind !== 'messages') throw new Error('Expected Agent content')
    expect(result.readParts()).toEqual(source.readParts())
    const reader = result.stream.getReader()
    expect((await reader.read()).done).toBe(true)
  })

  it('rejects agent-session streams that do not carry a runtime request', async () => {
    const service = createService()
    const buildAgentParamsFor = vi.spyOn(service as any, 'buildAgentParamsFor')

    await expect(
      service.streamText({
        conversation: { id: 'session-1', topicId: 'agent-session:session-1' },
        trigger: 'submit-message',
        requestOptions: { signal: new AbortController().signal }
      })
    ).rejects.toThrow('requires an agent-session runtime request')

    expect(buildAgentParamsFor).not.toHaveBeenCalled()
    expect(mockApplicationGet).not.toHaveBeenCalled()
  })

  it.each([
    ['parts', 'user'],
    ['content', 'user'],
    ['parts', 'assistant'],
    ['content', 'assistant']
  ] as const)('checks only audio still present in the replayed %s (%s)', (field, role) => {
    const messages = [
      {
        role,
        [field]: [
          { type: 'text', text: '[audio attachment "old.ogg" omitted]' },
          {
            type: 'file',
            mediaType: 'audio/wav',
            ...(field === 'parts' ? { url: 'data:audio/wav;base64,YQ==' } : { data: new Uint8Array([97]) })
          }
        ]
      }
    ]
    expect(
      resolveRequiredNativeFileSupport(messages, { image: false, pdf: false, audio: true, video: false })
    ).toMatchObject({
      audio: true,
      audioInputs: [{ mediaType: 'audio/wav', encodedBytes: 'data:audio/wav;base64,YQ=='.length, role }]
    })
  })

  it('detects only native attachment shapes that the primary model preserves', () => {
    const primarySupport = { image: true, pdf: true, audio: false, video: true }
    const messages = [
      {
        parts: [
          { type: 'file', mediaType: 'image/png' },
          { type: 'file', mediaType: 'application/pdf' },
          { type: 'file', mediaType: 'audio/mpeg' },
          { type: 'file', mediaType: 'video/mp4' }
        ]
      },
      { content: [{ type: 'image' }] }
    ]

    expect(resolveRequiredNativeFileSupport(messages, primarySupport)).toEqual({
      image: true,
      pdf: true,
      audio: false,
      video: true
    })
  })

  it('flushes accumulated token analytics once when an agent run errors', async () => {
    const service = createService()
    const trackTokenUsage = vi.fn()
    mockApplicationGet.mockReturnValue({ trackTokenUsage })
    const hooks = (service as any).analyticsHookPart({
      id: 'test-model',
      providerId: 'test-provider',
      apiModelId: 'test-api-model'
    })

    await hooks.onStepFinish({
      usage: {
        inputTokens: 3,
        outputTokens: 5,
        totalTokens: 8,
        inputTokenDetails: {},
        outputTokenDetails: {}
      }
    })
    await hooks.onError({ error: new Error('terminal tool failure') })
    await hooks.onFinish()

    expect(trackTokenUsage).toHaveBeenCalledOnce()
    expect(trackTokenUsage).toHaveBeenCalledWith({
      provider: 'test-provider',
      model: 'test-api-model',
      input_tokens: 3,
      output_tokens: 5,
      source: 'chat'
    })
  })

  it('flushes accumulated token analytics when a completed step is followed by cancellation', async () => {
    const service = createService()
    const trackTokenUsage = vi.fn()
    mockApplicationGet.mockReturnValue({ trackTokenUsage })
    const hooks = (service as any).analyticsHookPart({
      id: 'test-model',
      providerId: 'test-provider',
      apiModelId: 'test-api-model'
    })

    await hooks.onStepFinish({
      usage: {
        inputTokens: 3,
        outputTokens: 5,
        totalTokens: 8,
        inputTokenDetails: {},
        outputTokenDetails: {}
      }
    })
    await hooks.onAbort()
    await hooks.onFinish()

    expect(trackTokenUsage).toHaveBeenCalledOnce()
    expect(trackTokenUsage).toHaveBeenCalledWith({
      provider: 'test-provider',
      model: 'test-api-model',
      input_tokens: 3,
      output_tokens: 5,
      source: 'chat'
    })
  })

  it('reports explicitly classified token analytics as agent usage', async () => {
    const service = createService()
    const trackTokenUsage = vi.fn()
    mockApplicationGet.mockReturnValue({ trackTokenUsage })
    const hooks = (service as any).analyticsHookPart(
      {
        id: 'test-model',
        providerId: 'test-provider',
        apiModelId: 'test-api-model'
      },
      'agent'
    )

    await hooks.onStepFinish({
      usage: {
        inputTokens: 3,
        outputTokens: 5,
        totalTokens: 8,
        inputTokenDetails: {},
        outputTokenDetails: {}
      }
    })
    await hooks.onFinish()

    expect(trackTokenUsage).toHaveBeenCalledWith({
      provider: 'test-provider',
      model: 'test-api-model',
      input_tokens: 3,
      output_tokens: 5,
      source: 'agent'
    })
  })

  it('normalizes base64 and url images from ai-core generateImage', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'test-provider',
        providerSettings: {},
        modelId: 'test-model'
      },
      model: {
        id: 'test-provider::test-model',
        providerId: 'test-provider',
        modelId: 'test-model',
        pricing: { input: { perMillionTokens: null }, output: { perMillionTokens: null }, perImage: { price: 0.05 } }
      }
    })

    mockGenerateImage.mockResolvedValue({
      images: [{ base64: 'abc123', mediaType: 'image/png' }, { nonsense: true }],
      providerMetadata: {
        testProvider: {
          images: [{ url: 'https://example.com/image.png' }]
        }
      }
    })

    mockDownloadImageAsBase64.mockResolvedValue({
      data: 'url-base64',
      media_type: 'image/jpeg'
    })

    const fileEntry = { id: 'file-1', origin: 'internal', ext: 'png', name: 'img', size: 3, createdAt: 0 }
    const createInternalEntry = vi.fn().mockResolvedValue(fileEntry)
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry } : undefined
    )

    const result = await service.generateImage({
      uniqueModelId: 'test-provider::test-model',
      cleanupPolicy: 'delete_when_unreferenced',
      prompt: 'draw a cat',
      // Canonical paramValues bag (`numImages`, not `n`); main re-derives the
      // wire shape. Only n/size/seed/aspectRatio are AI SDK native options; the
      // knobs (negativePrompt/quality/…) ride in `providerOptions[id]` (wire-named).
      paramValues: {
        numImages: 2,
        size: '1024x1024',
        aspectRatio: '9:19.5',
        negativePrompt: 'blurry',
        seed: 7,
        quality: 'high',
        numInferenceSteps: 30,
        guidanceScale: 4.5,
        promptEnhancement: true
      },
      requestOptions: { signal: new AbortController().signal }
    })

    expect(mockGenerateImage).toHaveBeenCalledWith(
      'test-provider',
      {},
      expect.objectContaining({
        model: 'test-model',
        prompt: 'draw a cat',
        n: 2,
        size: '1024x1024',
        aspectRatio: '9:19.5',
        seed: 7,
        maxRetries: 2,
        providerOptions: {
          'test-provider': {
            negative_prompt: 'blurry',
            seed: 7,
            quality: 'high',
            num_inference_steps: 30,
            guidance_scale: 4.5,
            prompt_enhancement: true
          }
        }
      })
    )

    const callOptions = mockGenerateImage.mock.calls[0]?.[2]
    expect(callOptions.experimental_download).toBeTypeOf('function')

    const downloaded = await callOptions.experimental_download([
      {
        url: new URL('https://example.com/image.png'),
        isUrlSupportedByModel: false
      }
    ])

    expect(mockDownloadImageAsBase64).toHaveBeenCalledWith('https://example.com/image.png')
    expect(downloaded).toEqual([
      {
        data: Buffer.from('url-base64', 'base64'),
        mediaType: 'image/jpeg'
      }
    ])

    expect(createInternalEntry).toHaveBeenCalledWith({
      source: 'base64',
      data: 'data:image/png;base64,abc123',
      cleanupPolicy: 'delete_when_unreferenced'
    })
    expect(result).toEqual({ files: [fileEntry] })
  })

  it.each([
    { providerId: 'google', hasUrl: true, message: 'The image was generated, but it could not be downloaded.' },
    { providerId: 'google', hasUrl: false, message: 'may still have been billed' },
    { providerId: 'test-provider', hasUrl: true, message: 'may still have been billed' }
  ])(
    'reports the correct empty image outcome for $providerId (URL: $hasUrl)',
    async ({ providerId, hasUrl, message }) => {
      const service = createService()
      mockApplicationGet.mockImplementation(
        (name: string) => defaultServiceInstances[name as keyof typeof defaultServiceInstances]
      )
      vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
        sdkConfig: { providerId, providerSettings: {}, modelId: 'test-model' }
      })
      mockDownloadPublicImageAsBase64.mockResolvedValue(null)
      mockDownloadImageAsBase64.mockResolvedValue(null)
      mockGenerateImage.mockImplementation(async (_provider, _settings, options) => {
        if (hasUrl) {
          const files = await options.experimental_download([
            { url: new URL('https://example.com/generated.png'), isUrlSupportedByModel: false }
          ])
          expect(files).toEqual([null])
        }
        throw new NoImageGeneratedError({ responses: [] })
      })

      await expect(
        service.generateImage({
          uniqueModelId: 'test-provider::test-model',
          cleanupPolicy: 'delete_when_unreferenced',
          prompt: 'draw a cat',
          paramValues: {}
        })
      ).rejects.toThrow(message)
    }
  )

  describe('OpenAI-compatible generated image downloads', () => {
    const baseURL = 'https://provider.example.com/v1'
    const assetUrl = `${baseURL}/images/result.png`
    const apiKey = 'fixture-serving-key'
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5ZkAAAAASUVORK5CYII='
    const fileEntry = { id: 'generated-image' }
    const createInternalEntry = vi.fn().mockResolvedValue(fileEntry)
    const mockNetFetch = vi.mocked(net.fetch)
    const mockNetRequest = vi.mocked(net.request)
    const respondToDownload = vi.fn<
      (options: Electron.ClientRequestConstructorOptions) => {
        status: number
        location?: string
        bytes?: Buffer
        stream?: Readable
      }
    >()

    beforeEach(async () => {
      const downloads = await vi.importActual<typeof ImageDownloadModule>('@main/utils/downloadAsBase64')
      mockDownloadImageAsBase64.mockImplementation(downloads.downloadImageAsBase64)
      mockGenerateImage.mockImplementation(
        (_provider, settings, options: Omit<Parameters<typeof generateImage>[0], 'model'> & { model: string }) =>
          generateImage({
            ...options,
            model: createOpenAICompatible({ ...settings, fetch: net.fetch }).imageModel(options.model)
          })
      )
      mockApplicationGet.mockImplementation((name: string) =>
        name === 'FileManager'
          ? { createInternalEntry }
          : defaultServiceInstances[name as keyof typeof defaultServiceInstances]
      )
      mockNetRequest.mockImplementation((options) => {
        const request = new EventEmitter()
        return Object.assign(request, {
          abort: () => {
            queueMicrotask(() => {
              request.emit('error', new Error('Request aborted'))
              request.emit('close')
            })
          },
          end: () => {
            const { status, location, bytes, stream } = respondToDownload(
              options as Electron.ClientRequestConstructorOptions
            )
            if (location) {
              request.emit('redirect', status, 'GET', location)
            } else {
              const response = Object.assign(stream ?? Readable.from(bytes ? [bytes] : []), {
                statusCode: status,
                headers: bytes ? { 'content-type': 'image/png' } : {}
              })
              request.emit('response', response)
            }
          }
        }) as unknown as Electron.ClientRequest
      })
    })

    afterEach(() => {
      mockNetFetch.mockReset()
      mockNetRequest.mockReset()
      respondToDownload.mockReset()
      mockDownloadImageAsBase64.mockReset()
      mockGenerateImage.mockReset()
    })

    it.each([
      { editFirst: false, generationHost: 'generate', editHost: 'edit' },
      { editFirst: true, generationHost: 'generate', editHost: 'edit' },
      { editFirst: false, generationHost: 'generate', editHost: 'chat' },
      { editFirst: true, generationHost: 'chat', editHost: 'edit' }
    ])(
      'routes a dual-purpose model to $generationHost and $editHost (edit first: $editFirst)',
      async ({ editFirst, generationHost, editHost }) => {
        const server = await startAimockServer({
          wireTap: () => Response.json({ data: [{ b64_json: base64 }] })
        })
        onTestFinished(() => server.close())
        const core = await vi.importActual<typeof AiCoreModule>('@cherrystudio/ai-core')
        mockGenerateImage.mockImplementation(core.generateImage)
        const { customFetch } = await import('../utils/customFetch')
        const transport = await vi.importActual<typeof CustomFetchModule>('../utils/customFetch')
        vi.mocked(customFetch).mockImplementation(transport.customFetch)
        onTestFinished(() => {
          vi.mocked(customFetch).mockReset()
        })
        mockNetFetch.mockImplementation(globalThis.fetch)
        const generation = ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION
        const edit = ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
        const uniqueModelId = 'test-provider::test-model'
        mockProviderGetByProviderId.mockReturnValue(
          makeProvider({
            id: 'test-provider',
            defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
            endpointConfigs: {
              [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: `${server.url}/chat/v1` },
              ...(generationHost !== 'chat' && { [generation]: { baseUrl: `${server.url}/generate/v1` } }),
              ...(editHost !== 'chat' && { [edit]: { baseUrl: `${server.url}/edit/v1` } })
            }
          })
        )
        mockModelGetByKey.mockReturnValue(
          makeModel({
            id: uniqueModelId,
            providerId: 'test-provider',
            apiModelId: 'test-model',
            capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
            endpointTypes: editFirst ? [edit, generation] : [generation, edit]
          })
        )
        const service = createService()
        const request = { uniqueModelId, prompt: 'draw a cat', paramValues: {}, cleanupPolicy: 'manual' } as const
        await expect(service.generateImage(request)).resolves.toEqual({ files: [fileEntry] })
        await expect(
          service.generateImage({ ...request, inputImages: [`data:image/png;base64,${base64}`] })
        ).resolves.toEqual({ files: [fileEntry] })

        expect(server.wireRequests).toMatchObject([
          {
            method: 'POST',
            path: `/${generationHost}/v1/images/generations`,
            body: { model: 'test-model', prompt: 'draw a cat' }
          },
          { method: 'POST', path: `/${editHost}/v1/images/edits` }
        ])
      }
    )

    function generate(
      item: { url: string; b64_json?: string },
      options: { baseURL?: string; signal?: AbortSignal; responseBody?: unknown; maxRetries?: number } = {}
    ) {
      const endpoint = options.baseURL ?? baseURL
      const service = createService()
      vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
        sdkConfig: {
          providerId: 'openai-compatible',
          providerSettings: { name: 'test-provider', baseURL: endpoint, apiKey },
          modelId: 'test-model'
        }
      })
      mockNetFetch.mockImplementationOnce(async (url, init) => {
        expect(url).toBe(`${endpoint}/images/generations`)
        expect(init?.method).toBe('POST')
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${apiKey}`)
        return Response.json(options.responseBody ?? { data: [item] })
      })
      return service.generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'draw a cat',
        paramValues: {},
        requestOptions: { signal: options.signal, maxRetries: options.maxRetries }
      })
    }

    it.each([
      { responseBody: { data: [] }, statusCode: undefined },
      { responseBody: { data: 'not-an-array' }, statusCode: 200 }
    ])(
      'does not retry an unusable successful response with retries enabled: $responseBody',
      async ({ responseBody, statusCode }) => {
        const pending = generate({ url: assetUrl }, { responseBody, maxRetries: 3 })
        await expect(pending).rejects.toMatchObject({ name: 'ImageResponseContractError', statusCode })
        expect(mockNetFetch).toHaveBeenCalledTimes(1)
        expect(createInternalEntry).not.toHaveBeenCalled()
      }
    )

    const imageResponse = { status: 200, bytes: Buffer.from(base64, 'base64') }

    it.each([
      { target: assetUrl, authorization: `Bearer ${apiKey}` },
      { target: 'https://cdn.example.com/result.png', authorization: null },
      { target: 'http://provider.example.com/v1/images/result.png', authorization: null },
      { target: 'https://provider.example.com:8443/v1/images/result.png', authorization: null }
    ])(
      'persists the downloaded image with origin-scoped credentials for $target',
      async ({ target, authorization }) => {
        const pending = generate({ url: target })
        respondToDownload.mockImplementationOnce(({ url, credentials, headers }) =>
          url === target &&
          credentials === 'omit' &&
          new Headers(headers as HeadersInit).get('authorization') === authorization
            ? imageResponse
            : { status: 401 }
        )

        await expect(pending).resolves.toEqual({ files: [fileEntry] })
        expect(createInternalEntry).toHaveBeenCalledWith({
          source: 'base64',
          data: `data:image/png;base64,${base64}`,
          cleanupPolicy: 'delete_when_unreferenced'
        })
      }
    )

    it('drops the bearer token when the provider redirects the download to a CDN', async () => {
      const cdnUrl = 'https://cdn.example.com/result.png'
      const pending = generate({ url: assetUrl })
      respondToDownload
        .mockImplementationOnce(({ url, redirect, headers }) =>
          url === assetUrl && redirect === 'manual' && headers?.Authorization === `Bearer ${apiKey}`
            ? { status: 302, location: cdnUrl }
            : { status: 401 }
        )
        .mockImplementationOnce(({ url, credentials, headers }) =>
          url === cdnUrl && credentials === 'omit' && !headers?.Authorization ? imageResponse : { status: 401 }
        )

      await expect(pending).resolves.toEqual({ files: [fileEntry] })
    })

    it('reports the download host and HTTP status without exposing the response body', async () => {
      const pending = generate({ url: assetUrl })
      respondToDownload.mockReturnValueOnce({ status: 401, bytes: Buffer.from(apiKey) })

      await expect(pending).rejects.toHaveProperty(
        'message',
        expect.stringContaining(t('paintings.image_download_failed'))
      )
      await expect(pending).rejects.toHaveProperty('message', expect.stringContaining('provider.example.com'))
      await expect(pending).rejects.toHaveProperty('message', expect.stringContaining('HTTP 401'))
      await expect(pending).rejects.toHaveProperty('message', expect.not.stringContaining(apiKey))
      expect(createInternalEntry).not.toHaveBeenCalled()
    })

    it('does not follow a 401 response with a location or persist the login image', async () => {
      respondToDownload
        .mockReturnValueOnce({ status: 401, location: 'https://provider.example.com/login.svg' })
        .mockReturnValueOnce({
          status: 200,
          stream: Readable.from([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')])
        })

      await expect(generate({ url: assetUrl })).rejects.toHaveProperty('message', expect.stringContaining('HTTP 401'))

      expect(mockNetRequest).toHaveBeenCalledTimes(1)
      expect(mockNetRequest).toHaveBeenCalledWith(expect.objectContaining({ url: assetUrl }))
      expect(createInternalEntry).not.toHaveBeenCalled()
    })

    it('settles cancellation during image body reading without persisting or reporting a download failure', async () => {
      const controller = new AbortController()
      const bodyStarted = Promise.withResolvers<void>()
      const stream = new Readable({ read: () => bodyStarted.resolve() })
      stream.push(Buffer.from(base64, 'base64').subarray(0, 8))
      respondToDownload.mockReturnValueOnce({ status: 200, stream })
      const pending = generate({ url: assetUrl }, { signal: controller.signal })
      const rejected = expect(pending).rejects.toHaveProperty(
        'message',
        expect.not.stringContaining(t('paintings.image_download_failed'))
      )

      await bodyStarted.promise
      expect(stream.readableEnded).toBe(false)
      controller.abort()

      await rejected
      expect(stream.destroyed).toBe(true)
      expect(createInternalEntry).not.toHaveBeenCalled()
    }, 1000)

    it('settles an aborted image response without waiting for end or close', async () => {
      const bodyStarted = Promise.withResolvers<void>()
      const stream = new Readable({ read: () => bodyStarted.resolve() })
      stream.push(Buffer.from(base64, 'base64').subarray(0, 8))
      respondToDownload.mockReturnValueOnce({ status: 200, stream })
      const pending = generate({ url: assetUrl })
      const rejected = expect(pending).rejects.toThrow(t('paintings.image_download_failed'))

      await bodyStarted.promise
      expect(stream.readableEnded).toBe(false)
      stream.emit('aborted')

      await rejected
      expect(stream.destroyed).toBe(true)
      expect(createInternalEntry).not.toHaveBeenCalled()
    }, 1000)

    it.each(['http://127.0.0.1/result.png', 'http://192.168.1.5/result.png'])(
      'rejects a private first-hop image URL even with a matching provider endpoint: %s',
      async (target) => {
        await expect(generate({ url: target }, { baseURL: `${new URL(target).origin}/v1` })).rejects.toThrow(
          t('paintings.image_download_failed')
        )

        expect(mockNetRequest).not.toHaveBeenCalled()
        expect(createInternalEntry).not.toHaveBeenCalled()
      }
    )

    it.each(['http://127.0.0.1/result.png', 'http://192.168.1.5/result.png'])(
      'rejects a private redirect target even with a matching provider endpoint: %s',
      async (target) => {
        respondToDownload.mockReturnValueOnce({ status: 302, location: target })

        await expect(generate({ url: assetUrl }, { baseURL: `${new URL(target).origin}/v1` })).rejects.toThrow(
          t('paintings.image_download_failed')
        )

        expect(mockNetRequest).toHaveBeenCalledTimes(1)
        expect(mockNetRequest).toHaveBeenCalledWith(expect.objectContaining({ url: assetUrl }))
        expect(createInternalEntry).not.toHaveBeenCalled()
      }
    )

    it('persists b64_json without a download even when the response includes a URL', async () => {
      await expect(generate({ url: assetUrl, b64_json: base64 })).resolves.toEqual({ files: [fileEntry] })

      expect(mockNetFetch).toHaveBeenCalledTimes(1)
      expect(mockNetRequest).not.toHaveBeenCalled()
      expect(createInternalEntry).toHaveBeenCalledWith({
        source: 'base64',
        data: `data:image/png;base64,${base64}`,
        cleanupPolicy: 'delete_when_unreferenced'
      })
    })

    it('retries HTTP 404 generated image downloads without re-requesting image generation', async () => {
      vi.useFakeTimers()
      try {
        const cdnUrl = 'https://mfile.z.ai/generated-image.png'
        respondToDownload
          .mockReturnValueOnce({ status: 404 })
          .mockReturnValueOnce({ status: 404 })
          .mockReturnValueOnce(imageResponse)

        const pending = generate({ url: cdnUrl })
        await vi.advanceTimersByTimeAsync(10_000)

        await expect(pending).resolves.toEqual({ files: [fileEntry] })
        expect(mockNetFetch).toHaveBeenCalledTimes(1)
        expect(mockNetRequest).toHaveBeenCalledTimes(3)
        expect(createInternalEntry).toHaveBeenCalledWith({
          source: 'base64',
          data: `data:image/png;base64,${base64}`,
          cleanupPolicy: 'delete_when_unreferenced'
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it('surfaces HTTP 404 after exhausting generated image download retries', async () => {
      vi.useFakeTimers()
      try {
        const cdnUrl = 'https://mfile.z.ai/generated-image.png'
        respondToDownload.mockReturnValue({ status: 404 })

        const pending = generate({ url: cdnUrl })
        const rejection = expect(pending).rejects.toMatchObject({
          message: expect.stringMatching(/mfile\.z\.ai, HTTP 404/)
        })
        await vi.advanceTimersByTimeAsync(20_000)

        await rejection
        expect(mockNetFetch).toHaveBeenCalledTimes(1)
        expect(mockNetRequest).toHaveBeenCalledTimes(6)
        expect(createInternalEntry).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('cancels a pending 404 image download retry when the request is aborted', async () => {
      vi.useFakeTimers()
      try {
        const controller = new AbortController()
        const cdnUrl = 'https://mfile.z.ai/generated-image.png'
        respondToDownload.mockReturnValueOnce({ status: 404 }).mockReturnValueOnce(imageResponse)

        const pending = generate({ url: cdnUrl }, { signal: controller.signal })
        const rejection = expect(pending).rejects.toHaveProperty(
          'message',
          expect.not.stringContaining(t('paintings.image_download_failed'))
        )
        await vi.advanceTimersByTimeAsync(0)
        expect(mockNetRequest).toHaveBeenCalledTimes(1)

        controller.abort()
        await rejection
        expect(mockNetRequest).toHaveBeenCalledTimes(1)
        expect(createInternalEntry).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('honors an explicit retry override for direct image requests', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'test-provider',
        providerSettings: {},
        modelId: 'test-model'
      }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    await service.generateImage({
      uniqueModelId: 'test-provider::test-model',
      cleanupPolicy: 'delete_when_unreferenced',
      prompt: 'draw a cat',
      paramValues: {},
      requestOptions: { maxRetries: 3 }
    })

    expect(mockGenerateImage.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ maxRetries: 3 }))
  })

  it('reads direct image retries from the image.retry.max_attempts preference', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'test-provider',
        providerSettings: {},
        modelId: 'test-model'
      }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    const request = {
      uniqueModelId: 'test-provider::test-model',
      cleanupPolicy: 'delete_when_unreferenced',
      prompt: 'draw a cat',
      paramValues: {}
    } as const

    // 0 disables retries entirely (each retry may bill again).
    mockReadImageMaxRetries.mockReturnValueOnce(0)
    await service.generateImage({ ...request })
    expect(mockGenerateImage.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ maxRetries: 0 }))

    mockReadImageMaxRetries.mockReturnValueOnce(5)
    await service.generateImage({ ...request })
    expect(mockGenerateImage.mock.calls[1]?.[2]).toEqual(expect.objectContaining({ maxRetries: 5 }))
  })

  function stubImageTransport(service: InstanceType<typeof AiService>) {
    mockApplicationGet.mockImplementation(
      (name: string) => defaultServiceInstances[name as keyof typeof defaultServiceInstances]
    )
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'test-provider',
        providerSettings: {},
        modelId: 'test-model'
      }
    })
  }

  it('reports a billing-aware contract failure when upstream succeeds but yields no usable image', async () => {
    const service = createService()
    stubImageTransport(service)
    // Mirrors the executor wrap: the SDK's NoImageGeneratedError inside a generic error.
    const sdkFailure = new Error('Failed to generate image: No image generated.', {
      cause: new NoImageGeneratedError({ responses: [] })
    })
    mockGenerateImage.mockRejectedValueOnce(sdkFailure)

    const rejection = await service
      .generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'edit this image',
        paramValues: {}
      })
      .catch((error: unknown) => error)

    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).toMatch(
      /successful response but no usable image data.*test-provider.*test-model.*may still have been billed.*not retried automatically/s
    )
    expect(rejection).toBeInstanceOf(ImageResponseContractError)
    expect((rejection as Error).cause).toBeUndefined()
    expect(mockGenerateImage).toHaveBeenCalledTimes(1)
  })

  it('classifies an unusable image response wrapped by the SDK retry error', async () => {
    const service = createService()
    stubImageTransport(service)
    // RetryError keeps the attempts in `errors`/`lastError`, not in `cause`.
    const sdkFailure = new RetryError({
      message: 'Failed after 3 attempts.',
      reason: 'maxRetriesExceeded',
      errors: [new Error('timeout'), new NoImageGeneratedError({ responses: [] })]
    })
    mockGenerateImage.mockRejectedValueOnce(sdkFailure)

    const rejection = await service
      .generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'edit this image',
        paramValues: {}
      })
      .catch((error: unknown) => error)

    expect((rejection as Error).message).toMatch(
      /successful response but no usable image data.*may still have been billed/s
    )
    expect(rejection).toBeInstanceOf(ImageResponseContractError)
    expect((rejection as Error).cause).toBeUndefined()
    expect(mockGenerateImage).toHaveBeenCalledTimes(1)
  })

  it('reports a billing-aware contract failure when a successful response cannot be processed', async () => {
    const service = createService()
    stubImageTransport(service)
    // Mirrors the executor wrap: the SDK's APICallError inside a generic error.
    // The body must actually fail the image response schema (data must be an array).
    const sdkFailure = new Error('Failed to generate image: Invalid JSON response', {
      cause: new APICallError({
        message: 'Invalid JSON response',
        url: 'https://provider.example/v1/images/edits',
        requestBodyValues: {},
        statusCode: 200,
        responseBody: '{"data":"not-an-array"}'
      })
    })
    mockGenerateImage.mockRejectedValueOnce(sdkFailure)

    const rejection = await service
      .generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'edit this image',
        paramValues: {}
      })
      .catch((error: unknown) => error)

    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).toMatch(
      /could not be processed.*test-provider.*test-model.*HTTP 200.*may still have been billed.*not retried automatically/s
    )
    expect(rejection).toBeInstanceOf(ImageResponseContractError)
    expect((rejection as Error).cause).toBeUndefined()
    expect(mockGenerateImage).toHaveBeenCalledTimes(1)
    expect((rejection as { statusCode?: unknown }).statusCode).toBe(200)
    const serialized = serializeError(rejection)
    expect(serialized).toMatchObject({ name: 'ImageResponseContractError', statusCode: 200, cause: null })
    expect(JSON.stringify(serialized)).not.toContain('provider.example')
    expect(JSON.stringify(serialized)).not.toContain('not-an-array')
  })

  it('reports a contract failure when the HTTP-200 body fails JSON parsing', async () => {
    const service = createService()
    stubImageTransport(service)
    const sdkFailure = new APICallError({
      message: 'Invalid JSON response from MiniMax',
      cause: new SyntaxError('Unexpected token < in JSON'),
      url: 'https://provider.example/v1/image_generation',
      requestBodyValues: {},
      statusCode: 200,
      responseBody: '<html>'
    })
    mockGenerateImage.mockRejectedValueOnce(sdkFailure)

    const rejection = await service
      .generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'draw a cat',
        paramValues: {}
      })
      .catch((error: unknown) => error)

    expect((rejection as Error).message).toMatch(/could not be processed.*HTTP 200/s)
    expect(rejection).toBeInstanceOf(ImageResponseContractError)
    expect((rejection as Error).cause).toBeUndefined()
    expect(mockGenerateImage).toHaveBeenCalledTimes(1)
  })

  it('preserves explicit provider rejections returned with HTTP 200', async () => {
    const service = createService()
    stubImageTransport(service)
    const providerRejection = new APICallError({
      message: 'insufficient balance',
      url: 'https://provider.example/v1/image_generation',
      requestBodyValues: {},
      statusCode: 200,
      responseBody: '{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}'
    })
    mockGenerateImage.mockRejectedValueOnce(providerRejection)

    await expect(
      service.generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'draw a cat',
        paramValues: {}
      })
    ).rejects.toBe(providerRejection)
  })

  it('passes retryable image failures through without the contract message', async () => {
    const service = createService()
    stubImageTransport(service)
    const timeout = new APICallError({
      message: 'gateway timeout',
      url: 'https://provider.example/v1/images/edits',
      requestBodyValues: {},
      statusCode: 504
    })
    mockGenerateImage.mockRejectedValueOnce(timeout)

    await expect(
      service.generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'draw a cat',
        paramValues: {}
      })
    ).rejects.toBe(timeout)
  })

  it.each([{ images: [] }, { images: [{ base64: '   ' }] }])(
    'rejects a resolved direct response without usable images: $images',
    async ({ images }) => {
      const service = createService()
      stubImageTransport(service)
      mockGenerateImage.mockResolvedValueOnce({ images })
      await expect(
        service.generateImage({
          uniqueModelId: 'test-provider::test-model',
          cleanupPolicy: 'delete_when_unreferenced',
          prompt: 'draw a cat',
          paramValues: {}
        })
      ).rejects.toBeInstanceOf(ImageResponseContractError)
      expect(mockGenerateImage).toHaveBeenCalledTimes(1)
    }
  )

  it('keeps cancellation out of the billing-aware image result path', async () => {
    const service = createService()
    stubImageTransport(service)
    const abort = new AbortController()
    const cancellation = new DOMException('Cancelled', 'AbortError')
    mockGenerateImage.mockImplementationOnce(async () => {
      abort.abort(cancellation)
      return { images: [] }
    })
    await expect(
      service.generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'draw a cat',
        paramValues: {},
        requestOptions: { signal: abort.signal }
      })
    ).rejects.toBe(cancellation)
    expect(mockGenerateImage).toHaveBeenCalledTimes(1)
  })

  it('keeps usable images when other results are blank', async () => {
    const service = createService()
    stubImageTransport(service)
    const entry = { id: 'usable-result' }
    const persist = vi.fn().mockResolvedValue(entry)
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager'
        ? { createInternalEntry: persist }
        : defaultServiceInstances[name as keyof typeof defaultServiceInstances]
    )
    mockGenerateImage.mockResolvedValueOnce({
      images: [{ base64: '  ' }, { base64: 'abc123', mediaType: 'image/png' }]
    })
    await expect(
      service.generateImage({
        uniqueModelId: 'test-provider::test-model',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'draw a cat',
        paramValues: {}
      })
    ).resolves.toEqual({ files: [entry] })
    expect(persist).toHaveBeenCalledExactlyOnceWith({
      source: 'base64',
      data: 'data:image/png;base64,abc123',
      cleanupPolicy: 'delete_when_unreferenced'
    })
    expect(mockGenerateImage).toHaveBeenCalledTimes(1)
  })

  it("omits the SDK size for the 'auto' sentinel AND when no size is given (no 1024x1024 default)", async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'test-provider',
        providerSettings: {},
        modelId: 'test-model'
      }
    })

    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    await service.generateImage({
      uniqueModelId: 'test-provider::test-model',
      cleanupPolicy: 'delete_when_unreferenced',
      prompt: 'draw a cat',
      paramValues: { size: 'auto' }
    })
    expect(mockGenerateImage.mock.calls[0]?.[2] as Record<string, unknown>).not.toHaveProperty('size')

    // No size at all → omitted too (the provider/server applies its own default),
    // rather than the old forced 1024x1024.
    await service.generateImage({
      uniqueModelId: 'test-provider::test-model',
      cleanupPolicy: 'delete_when_unreferenced',
      prompt: 'draw a cat',
      paramValues: {}
    })
    expect(mockGenerateImage.mock.calls[1]?.[2] as Record<string, unknown>).not.toHaveProperty('size')
  })

  it('delivers New API Google image parameters to the Google namespace', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: { providerId: 'newapi', providerOptionsKey: 'google', providerSettings: {}, modelId: 'nano-banana-2' }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )
    await service.generateImage({
      uniqueModelId: 'newapi::nano-banana-2',
      cleanupPolicy: 'manual',
      prompt: 'a banana',
      paramValues: { aspectRatio: '16:9', imageResolution: '2K' }
    })
    expect(mockGenerateImage.mock.calls[0][2].providerOptions).toEqual({
      google: { imageConfig: { aspectRatio: '16:9', imageSize: '2K' } }
    })
  })

  describe('Nano Banana 3 through the real @ai-sdk/google image model', () => {
    type ImagePart = {
      inlineData?: { mimeType: string; data: string }
      imageMetadata?: { referenceType: string }
    }

    const svgBase64 = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString(
      'base64'
    )
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNQckkDAAFYAM0g3NOsAAAAAElFTkSuQmCC'
    const requests: Array<{ url: string; method: string | undefined; body: any }> = []
    const fileEntry = FileEntrySchema.parse({
      id: '019b0000-0000-7000-8000-000000000001',
      origin: 'internal',
      ext: 'png',
      name: 'img',
      size: 90,
      cleanupPolicy: 'manual',
      contentHash: null,
      createdAt: 0,
      updatedAt: 0
    })
    const createInternalEntry = vi
      .fn<(params: { data: string }) => Promise<typeof fileEntry>>()
      .mockResolvedValue(fileEntry)

    const dataUrl = `data:image/png;base64,${pngBase64}`
    const maskedEdit = { mode: 'edit' as const, inputImages: [dataUrl], mask: dataUrl }

    function transparentPng(width: number, height: number) {
      return sharp({ create: { width, height, channels: 4, background: '#22446600' } })
        .png()
        .toBuffer()
    }

    async function createPngBase64(width: number, height: number) {
      const png = await sharp({ create: { width, height, channels: 3, background: 'white' } })
        .png()
        .toBuffer()
      return png.toString('base64')
    }

    function useGoogleResponse(parts: unknown[]) {
      mockGenerateImage.mockImplementation(
        (_provider, _settings, options: Omit<Parameters<typeof generateImage>[0], 'model'> & { model: string }) =>
          generateImage({
            ...options,
            model: createGoogleGenerativeAI({
              apiKey: 'test-key',
              fetch: async (input, init) => {
                requests.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) })
                return Response.json({ candidates: [{ content: { parts } }] })
              }
            }).image(options.model)
          })
      )
    }

    function setupRecordedGoogleRequest() {
      const fetch = vi.fn<FetchFunction>(async (input, init) => {
        expect(typeof init?.body).toBe('string')
        const body = init?.body as string
        recordedBytes.push(Buffer.byteLength(body, 'utf8'))
        requests.push({ url: String(input), method: init?.method, body: JSON.parse(body) })
        return Response.json({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: pngBase64 } }] } }]
        })
      })
      const recordedBytes: number[] = []
      const modelId = 'gemini-nano-banana-3'
      const { generate, resolveTransport } = setupImageModel(modelId)
      resolveTransport.mockImplementation(async () => ({
        sdkConfig: { providerId: 'google', providerOptionsKey: 'google', providerSettings: { fetch }, modelId }
      }))
      mockGenerateImage.mockImplementation(
        (
          _provider,
          settings: { fetch: FetchFunction },
          options: Omit<Parameters<typeof generateImage>[0], 'model'> & { model: string }
        ) =>
          generateImage({
            ...options,
            model: createGoogleGenerativeAI({ apiKey: 'test-key', fetch: settings.fetch }).image(options.model)
          })
      )
      return { generate, fetch, recordedBytes }
    }

    function noisyImage(width: number, channels: 3 | 4) {
      const pixels = Buffer.alloc(width * width * channels)
      let state = 54321
      for (let offset = 0; offset < pixels.length; offset += channels) {
        state ^= state << 13
        state ^= state >>> 17
        state ^= state << 5
        pixels[offset] = state & 255
        pixels[offset + 1] = (state >>> 8) & 255
        pixels[offset + 2] = (state >>> 16) & 255
        if (channels === 4) pixels[offset + 3] = 224
      }
      return sharp(pixels, { raw: { width, height: width, channels } })
    }

    function setupImageModel(modelId: string, providerId = 'google', providerOptionsKey = providerId) {
      const uniqueModelId = createUniqueModelId(providerId, modelId)
      mockModelGetByKey.mockReturnValue(makeModel({ id: uniqueModelId, providerId, apiModelId: modelId }))
      const service = createService()
      const resolveTransport = vi
        .spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor')
        .mockResolvedValue({
          sdkConfig: { providerId, providerOptionsKey, providerSettings: {}, modelId }
        })
      return {
        resolveTransport,
        generate: (request: Partial<Parameters<InstanceType<typeof AiService>['generateImage']>[0]>) =>
          service.generateImage({
            uniqueModelId,
            cleanupPolicy: 'manual',
            prompt: 'a banana',
            paramValues: {},
            ...request
          })
      }
    }

    beforeEach(() => {
      requests.length = 0
      createInternalEntry.mockClear()
      mockApplicationGet.mockImplementation((name: string) => {
        if (name === 'FileManager') return { createInternalEntry }
        if (name === 'PreferenceService') return defaultServiceInstances.PreferenceService
        return undefined
      })
    })

    function generateWithGoogle(
      modelId: string,
      request: Partial<Parameters<InstanceType<typeof AiService>['generateImage']>[0]>
    ) {
      return setupImageModel(modelId).generate(request)
    }

    afterEach(() => {
      mockGenerateImage.mockReset()
    })

    it('sends an opaque BASE_IMAGE for a masked NB3 edit and preserves the reference and MASK bytes', async () => {
      const base = await transparentPng(512, 512)
      const reference = (await transparentPng(32, 32)).toString('base64')
      const maskPixels = Buffer.alloc(512 * 512, 255).fill(0, 0, (512 * 512) / 2)
      const mask = (
        await sharp(maskPixels, { raw: { width: 512, height: 512, channels: 1 } })
          .png()
          .toBuffer()
      ).toString('base64')
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      const result = await setupImageModel('gemini-nano-banana-3').generate({
        inputImages: [`data:image/png;base64,${base.toString('base64')}`, `data:image/png;base64,${reference}`],
        mask: `data:image/png;base64,${mask}`
      })

      expect(requests).toHaveLength(1)
      const parts: ImagePart[] = requests[0].body.contents[0].parts
      const basePart = parts.find((part) => part.imageMetadata?.referenceType === 'BASE_IMAGE')
      expect(basePart?.inlineData?.mimeType).toBe('image/png')
      const output = sharp(Buffer.from(basePart?.inlineData?.data ?? '', 'base64'))
      expect(await output.metadata()).toMatchObject({
        format: 'png',
        width: 512,
        height: 512,
        channels: 3,
        hasAlpha: false
      })
      const pixels = await output.raw().toBuffer()
      expect([...pixels.subarray(0, 3)]).toEqual([255, 255, 255])
      const referencePart = parts.find((part) => part.inlineData && !part.imageMetadata)
      expect(referencePart?.inlineData?.data).toBe(reference)
      const maskPart = parts.find((part) => part.imageMetadata?.referenceType === 'MASK')
      expect(maskPart?.inlineData).toEqual({ mimeType: 'image/png', data: mask })
      expect(createInternalEntry).toHaveBeenCalledWith({
        source: 'base64',
        data: `data:image/png;base64,${pngBase64}`,
        cleanupPolicy: 'manual'
      })
      expect(result.files).toEqual([fileEntry])
    })

    it('aligns the flattened WebP BASE_IMAGE with the MASK in a masked NB3 edit', async () => {
      const width = 200
      const height = 160
      const rgba = Buffer.alloc(width * height * 4)
      const maskPixels = Buffer.alloc(width * height)
      for (let y = 0; y < height; y++) {
        const rowStart = y * width
        const top = y < height / 2
        rgba.fill(Buffer.from(top ? [255, 0, 0, 128] : [0, 0, 255, 128]), rowStart * 4, (rowStart + width / 2) * 4)
        rgba.fill(
          Buffer.from(top ? [0, 255, 0, 128] : [255, 255, 0, 128]),
          (rowStart + width / 2) * 4,
          (rowStart + width) * 4
        )
        if (top) maskPixels.fill(255, rowStart, rowStart + width / 2)
      }
      const base = await sharp(rgba, { raw: { width, height, channels: 4 } })
        .withMetadata({ orientation: 6 })
        .webp({ lossless: true })
        .toBuffer()
      const mask = await sharp(maskPixels, { raw: { width, height, channels: 1 } })
        .png()
        .toBuffer()
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await setupImageModel('gemini-nano-banana-3').generate({
        mode: 'edit',
        inputImages: [`data:image/webp;base64,${base.toString('base64')}`],
        mask: `data:image/png;base64,${mask.toString('base64')}`
      })

      expect(requests).toHaveLength(1)
      const parts: ImagePart[] = requests[0].body.contents[0].parts
      const basePart = parts.find((part) => part.imageMetadata?.referenceType === 'BASE_IMAGE')
      expect(basePart?.inlineData?.mimeType).toBe('image/png')
      const output = sharp(Buffer.from(basePart?.inlineData?.data ?? '', 'base64'))
      const metadata = await output.metadata()
      expect(metadata).toMatchObject({ format: 'png', width, height, channels: 3, hasAlpha: false })
      expect(metadata.exif).toBeUndefined()
      expect(metadata.orientation).toBeUndefined()

      const maskPart = parts.find((part) => part.imageMetadata?.referenceType === 'MASK')
      const outputMask = sharp(Buffer.from(maskPart?.inlineData?.data ?? '', 'base64'))
      expect(await outputMask.metadata()).toMatchObject({ width, height })
      const outputMaskPixels = await outputMask.greyscale().raw().toBuffer()
      const editable = 40 * width + 50
      expect(outputMaskPixels[editable]).toBe(255)
      expect(outputMaskPixels[40 * width + 150]).toBe(0)
      const outputPixels = await output.raw().toBuffer()
      expect([
        [255, 127, 127],
        [255, 128, 128]
      ]).toContainEqual([...outputPixels.subarray(editable * 3, editable * 3 + 3)])
    })

    it('sends the 2800×2800 masked WebP edit within the Google inline request cap', async ({ annotate }) => {
      const base = (await noisyImage(2800, 4).webp({ quality: 95 }).toBuffer()).toString('base64')
      const mask = (
        await sharp(Buffer.alloc(2800 * 2800, 255).fill(0, 0, 2800 * 1400), {
          raw: { width: 2800, height: 2800, channels: 1 }
        })
          .png()
          .toBuffer()
      ).toString('base64')
      const { generate, recordedBytes } = setupRecordedGoogleRequest()

      const result = await generate({
        inputImages: [`data:image/webp;base64,${base}`, dataUrl],
        mask: `data:image/png;base64,${mask}`
      })

      expect(result.files).toEqual([fileEntry])
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ method: 'POST', url: expect.stringMatching(/:generateContent(?:$|\?)/) })
      await annotate(`Google POST body: ${recordedBytes[0]} UTF-8 bytes`)
      expect(recordedBytes[0]).toBeLessThanOrEqual(20_000_000)
      const parts: ImagePart[] = requests[0].body.contents[0].parts
      const basePart = parts.find((part) => part.imageMetadata?.referenceType === 'BASE_IMAGE')
      expect(basePart?.inlineData?.mimeType).toBe('image/jpeg')
      expect(await sharp(Buffer.from(basePart?.inlineData?.data ?? '', 'base64')).metadata()).toMatchObject({
        format: 'jpeg',
        width: 2800,
        height: 2800,
        channels: 3,
        hasAlpha: false
      })
      expect(parts.find((part) => part.inlineData && !part.imageMetadata)?.inlineData?.data).toBe(pngBase64)
      expect(parts.find((part) => part.imageMetadata?.referenceType === 'MASK')?.inlineData?.data).toBe(mask)
    }, 30_000)

    it('counts HDR and PNG references together with the escaped multibyte prompt', async () => {
      const base = (await noisyImage(2000, 3).png().toBuffer()).toString('base64')
      const reference = (await noisyImage(950, 3).png().toBuffer()).toString('base64')
      const hdr = `data:image/jpeg;base64,${readFileSync(new URL('../utils/__tests__/fixtures/hdr.jpg', import.meta.url)).toString('base64')}`
      const [normalizedHdr] = await normalizeImageEditInputs([hdr])
      const prompt = '蒙版"\\\n'.repeat(40_000)
      const { generate, recordedBytes } = setupRecordedGoogleRequest()
      const inputImages = [`data:image/png;base64,${base}`, `data:image/png;base64,${reference}`, hdr]
      expect(Buffer.byteLength(base, 'utf8')).toBeLessThan(20_000_000)

      await generate({ ...maskedEdit, inputImages })
      expect(recordedBytes[0]).toBeLessThanOrEqual(20_000_000)
      const parts: ImagePart[] = requests[0].body.contents[0].parts
      expect(parts.find((part) => part.imageMetadata?.referenceType === 'BASE_IMAGE')?.inlineData?.data).toBe(base)
      await generate({ ...maskedEdit, inputImages, prompt })
      expect(recordedBytes[1]).toBeLessThanOrEqual(20_000_000)
      expect(requests[1].body.contents[0].parts).toContainEqual({ text: prompt })
      const promptParts: ImagePart[] = requests[1].body.contents[0].parts
      expect(promptParts.find((part) => part.imageMetadata?.referenceType === 'BASE_IMAGE')?.inlineData?.mimeType).toBe(
        'image/jpeg'
      )
      expect(
        promptParts.filter((part) => part.inlineData && !part.imageMetadata).map((part) => part.inlineData?.data)
      ).toEqual([reference, normalizedHdr.split(',')[1]])
      expect(promptParts.find((part) => part.imageMetadata?.referenceType === 'MASK')?.inlineData?.data).toBe(pngBase64)
    }, 30_000)

    it('rejects locally when sibling image bytes leave no room for the base image', async () => {
      const reference = (await noisyImage(2300, 3).png().toBuffer()).toString('base64')
      const { generate, fetch } = setupRecordedGoogleRequest()

      await expect(
        generate({ ...maskedEdit, inputImages: [dataUrl, `data:image/png;base64,${reference}`] })
      ).rejects.toThrow(t('paintings.generate_failed'))
      expect(fetch).not.toHaveBeenCalled()
    }, 30_000)

    it('preserves the transparent NB3 input when no mask is supplied', async () => {
      const base = (await transparentPng(32, 32)).toString('base64')
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await setupImageModel('gemini-nano-banana-3').generate({ inputImages: [`data:image/png;base64,${base}`] })

      expect(requests).toHaveLength(1)
      const parts: ImagePart[] = requests[0].body.contents[0].parts
      expect(parts.find((part) => part.inlineData)?.inlineData?.data).toBe(base)
    })

    it('preserves the transparent base image for a masked non-NB3 edit', async () => {
      const base = `data:image/png;base64,${(await transparentPng(32, 32)).toString('base64')}`
      const mask = `data:image/png;base64,${pngBase64}`
      mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })

      await setupImageModel('gpt-image-1', 'openai').generate({ inputImages: [base], mask })

      expect(mockGenerateImage).toHaveBeenCalledWith(
        'openai',
        {},
        expect.objectContaining({ prompt: { text: 'a banana', images: [base], mask } })
      )
    })

    it('rejects an unreadable masked NB3 base image before resolving credentials or sending it', async () => {
      const { generate, resolveTransport } = setupImageModel('gemini-nano-banana-3')
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await expect(
        generate({ inputImages: ['data:image/png;base64,AAAA'], mask: `data:image/png;base64,${pngBase64}` })
      ).rejects.toThrow()

      expect(resolveTransport).not.toHaveBeenCalled()
      expect(mockGenerateImage).not.toHaveBeenCalled()
    })

    it.each([
      { imageResolution: '4K' },
      { imageResolution: '8K' },
      { imageResolution: ' 8k ' },
      { imageResolution: '2K', size: '4K' }
    ])('rejects a masked Google request with %j before sending a POST', async (paramValues) => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await expect(
        setupImageModel('gemini-nano-banana-3').generate({ ...maskedEdit, mode: undefined, paramValues })
      ).rejects.toMatchObject({ code: 'REMOTE_ERROR', message: t('paintings.mask.resolution_unsupported') })
      expect(requests).toHaveLength(0)
    })

    it.each([
      [{ imageResolution: '1K' }, '1K'],
      [{ imageResolution: '2K' }, '2K'],
      [{ imageResolution: '4K', size: '2K' }, '2K'],
      [{ imageResolution: '2K', resolution: '4K' }, '2K'],
      [{ resolution: '4K' }, undefined]
    ] as const)('sends a masked Google request with %j as imageSize %s', async (paramValues, imageSize) => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await setupImageModel('gemini-nano-banana-3').generate({ ...maskedEdit, paramValues })

      expect(requests).toHaveLength(1)
      expect(requests[0].method).toBe('POST')
      expect(requests[0].body.generationConfig.imageConfig?.imageSize).toBe(imageSize)
      expect(requests[0].body.contents[0].parts).toEqual([
        { text: 'a banana' },
        { inlineData: { mimeType: 'image/png', data: pngBase64 }, imageMetadata: { referenceType: 'BASE_IMAGE' } },
        { inlineData: { mimeType: 'image/png', data: pngBase64 }, imageMetadata: { referenceType: 'MASK' } }
      ])
    })

    it.each([
      ['4K', undefined],
      ['4K', [dataUrl]],
      ['8K', undefined],
      ['8K', [dataUrl]]
    ] as const)('sends an unmasked Google request at %s with input images %j', async (imageResolution, inputImages) => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await setupImageModel('gemini-nano-banana-3').generate({
        inputImages: inputImages && [...inputImages],
        paramValues: { imageResolution }
      })

      expect(requests).toHaveLength(1)
      expect(requests[0].method).toBe('POST')
      expect(requests[0].body.generationConfig.imageConfig.imageSize).toBe(imageResolution)
      for (const part of requests[0].body.contents[0].parts) {
        expect(part).not.toHaveProperty('imageMetadata')
      }
    })

    it.each([
      ['cherryin', { resolution: '4K' }],
      ['cherryin-chat', { resolution: '4K' }],
      ['aihubmix', { resolution: '4K' }],
      ['gateway', { imageResolution: '4K' }],
      ['dmxapi', { imageResolution: '4K', size: '2K' }],
      ['newapi', { imageResolution: '2K', size: '4K' }]
    ] as const)('rejects masked edits on %s for %j before calling the provider', async (providerId, paramValues) => {
      mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })

      await expect(
        setupImageModel('gemini-nano-banana-3', providerId, providerId === 'newapi' ? 'google' : providerId).generate({
          ...maskedEdit,
          paramValues
        })
      ).rejects.toMatchObject({ code: 'REMOTE_ERROR', message: t('paintings.mask.resolution_unsupported') })
      expect(mockGenerateImage).not.toHaveBeenCalled()
    })

    it.each([
      ['cherryin', { imageResolution: '2K', resolution: '4K' }],
      ['cherryin', { imageResolution: 'auto', resolution: '4K' }],
      ['cherryin-chat', { imageResolution: '2K', resolution: '4K' }],
      ['cherryin-chat', { imageResolution: 'auto', resolution: '4K' }],
      ['aihubmix', { imageResolution: '2K', resolution: '4K' }],
      ['aihubmix', { imageResolution: 'auto', resolution: '4K' }],
      ['gateway', { resolution: '4K' }],
      ['google-vertex', { imageResolution: '4K' }]
    ] as const)('passes masked edits on %s through for %j', async (providerId, paramValues) => {
      mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })

      await setupImageModel('gemini-nano-banana-3', providerId).generate({ ...maskedEdit, paramValues })

      expect(mockGenerateImage).toHaveBeenCalledExactlyOnceWith(
        providerId,
        { fetch: expect.any(Function) },
        expect.objectContaining({ prompt: { text: 'a banana', images: [dataUrl], mask: dataUrl } })
      )
    })

    it('sends upscale as an UPSCALE task with only the source image and no aspectRatio', async () => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])
      const source = (await transparentPng(2048, 2048)).toString('base64')

      await setupImageModel('gemini-nano-banana-3').generate({
        mode: 'upscale',
        prompt: 'ignored for upscale',
        inputImages: [`data:image/png;base64,${source}`],
        paramValues: { aspectRatio: '16:9', imageResolution: '8K' }
      })

      expect(requests).toHaveLength(1)
      expect(requests[0].body.contents).toEqual([
        { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: source } }] }
      ])
      expect(requests[0].body.generationConfig.imageConfig).toEqual({ imageSize: '8K', task: 'UPSCALE' })
    })

    it.each([
      ['upscale', [{ inlineData: { mimeType: 'image/png', data: pngBase64 } }]],
      ['edit', [{ text: 'a banana' }, { inlineData: { mimeType: 'image/png', data: pngBase64 } }]]
    ] as const)('sends the Vertex %s request through the image adapter', async (mode, expectedParts) => {
      const server = await startAimockServer({
        wireTap: () =>
          Response.json({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: pngBase64 } }] } }]
          })
      })
      onTestFinished(() => server.close())
      const core = await vi.importActual<typeof AiCoreModule>('@cherrystudio/ai-core')
      mockGenerateImage.mockImplementation(core.generateImage)
      const { generate, resolveTransport } = setupImageModel('gemini-nano-banana-3', 'google-vertex')
      resolveTransport.mockResolvedValue({
        sdkConfig: {
          providerId: 'google-vertex',
          providerOptionsKey: 'vertex',
          providerSettings: { apiKey: 'test-key', baseURL: server.url, fetch: globalThis.fetch },
          modelId: 'gemini-nano-banana-3'
        }
      })

      await expect(
        generate({ mode, inputImages: [dataUrl], paramValues: { aspectRatio: '16:9', imageResolution: '2K' } })
      ).resolves.toEqual({ files: [fileEntry] })

      expect(server.wireRequests).toHaveLength(1)
      expect(server.wireRequests[0].method).toBe('POST')
      expect(server.wireRequests[0].body.contents).toEqual([{ role: 'user', parts: expectedParts }])
      expect((server.wireRequests[0].body.generationConfig as Record<string, unknown>).imageConfig).toEqual(
        mode === 'upscale' ? { imageSize: '2K', task: 'UPSCALE' } : { aspectRatio: '16:9', imageSize: '2K' }
      )
    })

    it.each([
      [512, 512],
      [2048, 1024],
      [2049, 1000]
    ])('rejects %i×%i 8K upscale inputs before sending a Google request', async (width, height) => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])
      const input = await createPngBase64(width, height)
      await expect
        .soft(
          generateWithGoogle('gemini-nano-banana-3', {
            mode: 'upscale',
            inputImages: [`data:image/png;base64,${input}`],
            paramValues: { imageResolution: '8K' }
          })
        )
        .rejects.toMatchObject({
          name: 'PaintingGenerateError',
          code: 'REMOTE_ERROR',
          message: t('paintings.upscale.requires_2k_for_8k')
        })
      expect(requests).toHaveLength(0)
    })

    it.each([
      { label: 'remote URL', inputImages: ['https://example.com/512x512.png'] },
      { label: 'corrupted PNG', inputImages: ['data:image/png;base64,AAAA'] },
      { label: 'corrupted JPEG', inputImages: ['data:image/jpeg;base64,/9j/'] },
      { label: 'empty inputs', inputImages: [] },
      { label: 'missing inputs', inputImages: undefined }
    ])('rejects unverifiable 8K upscale input ($label) before running the SDK', async ({ inputImages }) => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])
      await expect
        .soft(
          generateWithGoogle('gemini-nano-banana-3', {
            mode: 'upscale',
            inputImages,
            paramValues: { imageResolution: '8K' }
          })
        )
        .rejects.toMatchObject({
          name: 'PaintingGenerateError',
          code: 'REMOTE_ERROR',
          message: t('paintings.upscale.unverifiable_size_for_8k')
        })
      expect(mockGenerateImage).not.toHaveBeenCalled()
      expect(requests).toHaveLength(0)
    })

    it.each([
      { label: 'long-side exemption', width: 4096, height: 512, params: { imageResolution: '8K' } },
      { label: '2K tier', width: 512, height: 512, params: { imageResolution: '2K' } },
      { label: '4K tier', width: 512, height: 512, params: { imageResolution: '4K' } },
      { label: 'stale resolution field', width: 512, height: 512, params: { imageResolution: '2K', resolution: '8K' } }
    ])('sends a Google upscale request for $label', async ({ width, height, params }) => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])
      const input = await createPngBase64(width, height)
      await generateWithGoogle('gemini-nano-banana-3', {
        mode: 'upscale',
        inputImages: [`data:image/png;base64,${input}`],
        paramValues: params
      })
      expect(requests).toHaveLength(1)
      expect(requests[0].body.generationConfig.imageConfig).toEqual({
        imageSize: params.imageResolution,
        task: 'UPSCALE'
      })
    })

    it('uses the AiHubMix resolution alias only when imageResolution is absent', async () => {
      const service = createService()
      const modelId = 'gemini-nano-banana-3'
      vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
        sdkConfig: { providerId: 'aihubmix', providerSettings: {}, modelId }
      })
      mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
      const input = await createPngBase64(512, 512)
      const request: Parameters<typeof service.generateImage>[0] = {
        uniqueModelId: createUniqueModelId('aihubmix', modelId),
        cleanupPolicy: 'manual',
        prompt: '',
        mode: 'upscale',
        inputImages: [`data:image/png;base64,${input}`],
        paramValues: { resolution: '8K' }
      }
      await expect(service.generateImage(request)).rejects.toMatchObject({
        name: 'PaintingGenerateError',
        code: 'REMOTE_ERROR',
        message: t('paintings.upscale.requires_2k_for_8k')
      })
      expect(mockGenerateImage).not.toHaveBeenCalled()

      const paramValues = { imageResolution: '2K', resolution: '8K' }
      await service.generateImage({ ...request, paramValues })
      expect(mockGenerateImage).toHaveBeenCalledTimes(1)
      expect(mockGenerateImage.mock.calls[0][2].providerOptions.aihubmix).toEqual(paramValues)
    })

    it('allows a small input for an 8K Google edit request', async () => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])
      const input = await createPngBase64(512, 512)
      await generateWithGoogle('gemini-nano-banana-3', {
        mode: 'edit',
        inputImages: [`data:image/png;base64,${input}`],
        paramValues: { imageResolution: '8K' }
      })
      expect(requests).toHaveLength(1)
      expect(requests[0].body.generationConfig.imageConfig).toEqual({ imageSize: '8K' })
    })

    it('keeps the prompt and aspectRatio for upscale on non-NB3 Gemini image models', async () => {
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await setupImageModel('gemini-nano-banana-2.1').generate({
        mode: 'upscale',
        prompt: 'upscale this',
        inputImages: [`data:image/png;base64,${pngBase64}`],
        paramValues: { aspectRatio: '16:9' }
      })

      expect(requests[0].body.contents[0].parts[0]).toEqual({ text: 'upscale this' })
      expect(requests[0].body.generationConfig.imageConfig).toEqual({ aspectRatio: '16:9' })
    })

    it('persists the SVG layer as image/svg+xml next to the PNG for svg output', async () => {
      useGoogleResponse([
        { text: 'layers' },
        { inlineData: { mimeType: 'image/svg+xml', data: svgBase64 } },
        { inlineData: { mimeType: 'image/png', data: pngBase64 } }
      ])

      await setupImageModel('gemini-nano-banana-3').generate({
        paramValues: { outputFormat: 'svg', background: 'transparent' }
      })

      expect(requests[0].body.generationConfig).toEqual(
        expect.objectContaining({
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: { background: 'TRANSPARENT', task: 'SVG_LAYERING' }
        })
      )
      expect(createInternalEntry.mock.calls.map(([params]) => params.data)).toEqual([
        `data:image/svg+xml;base64,${svgBase64}`,
        `data:image/png;base64,${pngBase64}`
      ])
    })

    it.each(['svg', 'SVG'])('rejects a mask with %s output before sending a Google request', async (outputFormat) => {
      const pngDataUrl = `data:image/png;base64,${pngBase64}`
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await expect
        .soft(
          setupImageModel('gemini-nano-banana-3').generate({
            mode: 'edit',
            inputImages: [pngDataUrl],
            mask: pngDataUrl,
            paramValues: { outputFormat }
          })
        )
        .rejects.toMatchObject({
          code: 'REMOTE_ERROR',
          message: `${t('paintings.generate_failed')} (MASK + SVG_LAYERING)`
        })

      expect.soft(requests, JSON.stringify(requests[0]?.body)).toHaveLength(0)
      expect(mockGenerateImage).not.toHaveBeenCalled()
    })

    it('sends a masked edit with auto output as BASE_IMAGE and MASK reference parts', async () => {
      const pngDataUrl = `data:image/png;base64,${pngBase64}`
      useGoogleResponse([{ inlineData: { mimeType: 'image/png', data: pngBase64 } }])

      await setupImageModel('gemini-nano-banana-3').generate({
        mode: 'edit',
        inputImages: [pngDataUrl],
        mask: pngDataUrl,
        paramValues: { outputFormat: 'auto' }
      })

      expect(requests).toHaveLength(1)
      const { contents, generationConfig } = requests[0].body
      expect(contents[0].parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ imageMetadata: { referenceType: 'BASE_IMAGE' } }),
          expect.objectContaining({ imageMetadata: { referenceType: 'MASK' } })
        ])
      )
      expect(generationConfig.responseModalities).toEqual(['IMAGE'])
      expect(generationConfig.imageConfig?.task).toBeUndefined()
    })

    it('sends an unmasked PNG edit with SVG output and persists both layers', async () => {
      useGoogleResponse([
        { text: 'layers' },
        { inlineData: { mimeType: 'image/svg+xml', data: svgBase64 } },
        { inlineData: { mimeType: 'image/png', data: pngBase64 } }
      ])

      await setupImageModel('gemini-nano-banana-3').generate({
        mode: 'edit',
        inputImages: [`data:image/png;base64,${pngBase64}`],
        paramValues: { outputFormat: 'svg' }
      })

      expect(requests).toHaveLength(1)
      const { contents, generationConfig } = requests[0].body
      expect(contents[0].parts).toEqual([
        { text: 'a banana' },
        { inlineData: { mimeType: 'image/png', data: pngBase64 } }
      ])
      expect(generationConfig).toMatchObject({
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { task: 'SVG_LAYERING' }
      })
      expect(createInternalEntry.mock.calls.map(([params]) => params.data)).toEqual([
        `data:image/svg+xml;base64,${svgBase64}`,
        `data:image/png;base64,${pngBase64}`
      ])
    })
  })

  describe('resolveGeneratedImageMediaType', () => {
    const encode = (text: string) => Buffer.from(text).toString('base64')

    it.each([
      ['a bare <svg> root', encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), undefined],
      ['an XML prolog before <svg>', encode('<?xml version="1.0"?>\n<svg></svg>'), 'image/png'],
      ['leading whitespace', encode('\n  <svg></svg>'), 'image/png']
    ])('detects SVG from %s', (_label, base64, declared) => {
      expect(resolveGeneratedImageMediaType(base64, declared)).toBe('image/svg+xml')
    })

    it('keeps PNG bytes and non-PNG declared types untouched', () => {
      expect(resolveGeneratedImageMediaType('iVBORw0KGgo=', 'image/png')).toBe('image/png')
      expect(resolveGeneratedImageMediaType('iVBORw0KGgo=')).toBe('image/png')
      expect(resolveGeneratedImageMediaType(encode('<?xml version="1.0"?><note/>'), undefined)).toBe('image/png')
      expect(resolveGeneratedImageMediaType(encode('<svg/>'), 'image/webp')).toBe('image/webp')
    })
  })

  it('retains New API diffusion options for an OpenAI image route', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: { providerId: 'newapi', providerOptionsKey: 'newapi', providerSettings: {}, modelId: 'qwen-image' }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )
    await service.generateImage({
      uniqueModelId: 'newapi::qwen-image',
      cleanupPolicy: 'manual',
      prompt: 'a banana',
      paramValues: {
        negativePrompt: 'blurry',
        numInferenceSteps: 25,
        seed: 0,
        guidanceScale: 0,
        cfg: 0,
        promptEnhancement: false
      }
    })
    expect(mockGenerateImage.mock.calls[0][2].providerOptions).toEqual({
      newapi: {
        negative_prompt: 'blurry',
        num_inference_steps: 25,
        seed: 0,
        guidance_scale: 0,
        cfg: 0,
        prompt_enhancement: false
      }
    })
  })

  it('routes silicon through the WireProfile engine, producing the same providerOptions.silicon', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: { providerId: 'silicon', providerSettings: {}, modelId: 'Kwai-Kolors/Kolors' }
    })

    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    await service.generateImage({
      uniqueModelId: 'silicon::Kwai-Kolors/Kolors',
      cleanupPolicy: 'delete_when_unreferenced',
      prompt: 'a fox',
      // numImages is native (→ imageParams.n); the rest form the silicon vendor body.
      paramValues: {
        numImages: 2,
        seed: 42,
        negativePrompt: 'low quality',
        numInferenceSteps: 25,
        guidanceScale: 4.5,
        cfg: 7.5
      }
    })

    expect(mockGenerateImage).toHaveBeenCalledWith(
      'silicon',
      {},
      expect.objectContaining({
        n: 2,
        // Byte-identical to the old buildImageProviderOptions diffusion bag.
        providerOptions: {
          silicon: { negative_prompt: 'low quality', seed: 42, num_inference_steps: 25, guidance_scale: 4.5, cfg: 7.5 }
        }
      })
    )
  })

  it('delivers openai-compatible image vendor parameters under providerOptionsKey instead of the adapter id', async () => {
    const customProviderId = 'custom-aihubmix'
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'openai-compatible',
        providerOptionsKey: customProviderId,
        providerSettings: {},
        modelId: 'gpt-image-2-6-sunburst'
      }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    await service.generateImage({
      uniqueModelId: `${customProviderId}::gpt-image-2-6-sunburst`,
      cleanupPolicy: 'manual',
      prompt: 'a sunburst',
      paramValues: { quality: 'low', size: '1024x1536', complexity: 'low' }
    })

    const callOptions = mockGenerateImage.mock.calls[0]?.[2] as {
      size?: string
      providerOptions?: Record<string, Record<string, unknown>>
    }
    expect(callOptions.size).toBe('1024x1536')
    expect(callOptions.providerOptions?.[customProviderId]).toEqual({
      quality: 'low',
      complexity: 'low'
    })
    expect(callOptions.providerOptions).not.toHaveProperty('openai-compatible')
  })

  it('merges model customParameters as defaults into openai-compatible image requests while letting explicit params win', async () => {
    const customProviderId = 'custom-openai-compat'
    const service = createService()
    mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: customProviderId }))
    mockModelGetByKey.mockReturnValue(
      makeModel({
        id: `${customProviderId}::gpt-image-2.6-flare`,
        providerId: customProviderId,
        apiModelId: 'gpt-image-2.6-flare',
        customParameters: [
          { name: 'quality', type: 'string', value: 'low' },
          { name: 'size', type: 'string', value: '1024x1024' },
          { name: 'n', type: 'number', value: 2 },
          { name: 'output_format', type: 'string', value: 'webp' },
          { name: '__proto__', type: 'string', value: 'bad' },
          { name: 'model', type: 'string', value: 'hijack' },
          { name: 'prompt', type: 'string', value: 'hijack' }
        ]
      })
    )
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'openai-compatible',
        providerOptionsKey: customProviderId,
        providerSettings: {},
        modelId: 'gpt-image-2.6-flare'
      }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    await service.generateImage({
      uniqueModelId: `${customProviderId}::gpt-image-2.6-flare`,
      cleanupPolicy: 'manual',
      prompt: 'a low cost preview',
      paramValues: { size: 'auto' }
    })

    const defaultCall = mockGenerateImage.mock.calls[0]?.[2] as {
      model: string
      prompt: string
      n: number
      size?: string
      providerOptions?: Record<string, Record<string, unknown>>
    }
    expect(defaultCall.model).toBe('gpt-image-2.6-flare')
    expect(defaultCall.prompt).toBe('a low cost preview')
    expect(defaultCall.n).toBe(2)
    expect(defaultCall.size).toBe('1024x1024')
    expect(defaultCall.providerOptions?.[customProviderId]).toEqual({
      quality: 'low',
      output_format: 'webp'
    })

    await service.generateImage({
      uniqueModelId: `${customProviderId}::gpt-image-2.6-flare`,
      cleanupPolicy: 'manual',
      prompt: 'a final render',
      paramValues: { quality: 'high', size: '1536x1024', numImages: 1 }
    })

    const explicitCall = mockGenerateImage.mock.calls[1]?.[2] as {
      n: number
      size?: string
      providerOptions?: Record<string, Record<string, unknown>>
    }
    expect(explicitCall.n).toBe(1)
    expect(explicitCall.size).toBe('1536x1024')
    expect(explicitCall.providerOptions?.[customProviderId]).toEqual({
      quality: 'high',
      output_format: 'webp'
    })
  })

  it('merges model customParameters into async job image transports', async () => {
    const service = createService()
    const uniqueModelId: `${string}::${string}` = 'ppio::doubao-seedream-5-5'
    mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: 'ppio', presetProviderId: 'ppio' }))
    mockModelGetByKey.mockReturnValue(
      makeModel({
        id: uniqueModelId,
        providerId: 'ppio',
        apiModelId: 'doubao-seedream-5-5',
        customParameters: [
          { name: 'imageResolution', type: 'string', value: '2K' },
          { name: 'outputFormat', type: 'string', value: 'png' }
        ]
      })
    )
    const enqueueTx = vi.fn().mockReturnValue({
      id: 'custom-params-job',
      finished: Promise.resolve({ status: 'completed', output: { files: [] } })
    })
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'JobManager') return { enqueueTx }
      if (name === 'FileManager') return { createInternalEntry: vi.fn() }
      if (name === 'DbService') return { withWriteTx: (fn: (tx: unknown) => unknown) => fn({}) }
      return defaultServiceInstances[name as keyof typeof defaultServiceInstances]
    })

    await service.generateImage({
      uniqueModelId,
      cleanupPolicy: 'manual',
      prompt: 'a fox',
      paramValues: {}
    })

    expect(enqueueTx).toHaveBeenCalledTimes(1)
    expect(enqueueTx.mock.calls[0]?.[2]).toMatchObject({
      n: 1,
      providerParams: expect.objectContaining({
        imageResolution: '2K',
        outputFormat: 'png'
      })
    })
  })

  it('protects native and skeleton fields in provider-scoped JSON for openai-compatible generate and edit', async () => {
    const customProviderId = 'custom-openai-compat'
    const service = createService()
    mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: customProviderId }))
    mockModelGetByKey.mockReturnValue(
      makeModel({
        id: `${customProviderId}::gpt-image-2.6-flare`,
        providerId: customProviderId,
        apiModelId: 'gpt-image-2.6-flare',
        customParameters: [
          {
            name: customProviderId,
            type: 'json',
            value: JSON.stringify({
              n: 4,
              size: '1024x1024',
              model: 'hijack',
              prompt: 'hijack',
              image: 'hijack',
              mask: 'hijack',
              quality: 'low'
            })
          }
        ]
      })
    )
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'openai-compatible',
        providerOptionsKey: customProviderId,
        providerSettings: {},
        modelId: 'gpt-image-2.6-flare'
      }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    for (const inputImages of [undefined, ['data:image/png;base64,QUJD']]) {
      await service.generateImage({
        uniqueModelId: `${customProviderId}::gpt-image-2.6-flare`,
        cleanupPolicy: 'manual',
        prompt: 'real prompt',
        inputImages,
        paramValues: { numImages: 1, size: '1536x1024' }
      })
    }

    for (const call of mockGenerateImage.mock.calls) {
      const options = call[2] as {
        model: string
        n: number
        size?: string
        providerOptions?: Record<string, Record<string, unknown>>
      }
      expect(options.model).toBe('gpt-image-2.6-flare')
      expect(options.n).toBe(1)
      expect(options.size).toBe('1536x1024')
      expect(options.providerOptions?.[customProviderId]).toEqual({ quality: 'low' })
    }
  })

  it.each([
    {
      label: 'explicit size over default imageResolution',
      customParameters: [{ name: 'imageResolution', type: 'string' as const, value: '2K' }],
      paramValues: { size: '1024x1024' },
      expectedSdk: { size: '1024x1024' },
      expectedJobSize: '1024x1024',
      unexpectedJobParam: 'imageResolution'
    },
    {
      label: 'explicit imageResolution over default size',
      customParameters: [{ name: 'size', type: 'string' as const, value: '1024x1024' }],
      paramValues: { imageResolution: '2K' },
      expectedSdk: { size: undefined },
      expectedJobSize: undefined,
      unexpectedJobParam: undefined
    }
  ])(
    'resolves Seedream 5.5 logical size sources without conflict ($label)',
    async ({ customParameters, paramValues, expectedSdk, expectedJobSize, unexpectedJobParam }) => {
      for (const providerId of ['doubao', 'ppio']) {
        mockGenerateImage.mockClear()
        const service = createService()
        const uniqueModelId: `${string}::${string}` = `${providerId}::doubao-seedream-5-5`
        mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: providerId, presetProviderId: providerId }))
        mockModelGetByKey.mockReturnValue(
          makeModel({
            id: uniqueModelId,
            providerId,
            apiModelId: 'doubao-seedream-5-5',
            customParameters
          })
        )
        vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
          sdkConfig: { providerId, providerSettings: {}, modelId: 'doubao-seedream-5-5' }
        })
        const enqueueTx = vi.fn().mockReturnValue({
          id: 'seedream-size-job',
          finished: Promise.resolve({ status: 'completed', output: { files: [] } })
        })
        mockApplicationGet.mockImplementation((name: string) => {
          if (name === 'JobManager') return { enqueueTx }
          if (name === 'FileManager') return { createInternalEntry: vi.fn() }
          if (name === 'DbService') return { withWriteTx: (fn: (tx: unknown) => unknown) => fn({}) }
          return defaultServiceInstances[name as keyof typeof defaultServiceInstances]
        })
        mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })

        await service.generateImage({
          uniqueModelId,
          cleanupPolicy: 'manual',
          prompt: 'a fox',
          paramValues
        })

        if (providerId === 'doubao') {
          const call = mockGenerateImage.mock.calls[0]?.[2] as {
            size?: string
            providerOptions?: { bytedance?: Record<string, unknown> }
          }
          expect(call.size).toBe(expectedSdk.size)
          if (paramValues.imageResolution) {
            expect(call.providerOptions?.bytedance?.size).toBe('2K')
          } else {
            expect(call.providerOptions?.bytedance).not.toHaveProperty('size')
          }
        } else {
          const payload = enqueueTx.mock.calls[0]?.[2] as { size?: string; providerParams: Record<string, unknown> }
          expect(payload.size).toBe(expectedJobSize)
          if (unexpectedJobParam) {
            expect(payload.providerParams).not.toHaveProperty(unexpectedJobParam)
          } else {
            expect(payload.providerParams.imageResolution).toBe('2K')
          }
        }
      }
    }
  )

  it('keeps explicit DashScope qwen-image size over model-level imageResolution default', async () => {
    const service = createService()
    const uniqueModelId: `${string}::${string}` = 'dashscope::qwen-image'
    mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: 'dashscope', presetProviderId: 'dashscope' }))
    mockModelGetByKey.mockReturnValue(
      makeModel({
        id: uniqueModelId,
        providerId: 'dashscope',
        apiModelId: 'qwen-image',
        customParameters: [{ name: 'imageResolution', type: 'string', value: '2K' }]
      })
    )
    const enqueueTx = vi.fn().mockReturnValue({
      id: 'dashscope-size-job',
      finished: Promise.resolve({ status: 'completed', output: { files: [] } })
    })
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'JobManager') return { enqueueTx }
      if (name === 'FileManager') return { createInternalEntry: vi.fn() }
      if (name === 'DbService') return { withWriteTx: (fn: (tx: unknown) => unknown) => fn({}) }
      return defaultServiceInstances[name as keyof typeof defaultServiceInstances]
    })

    await service.generateImage({
      uniqueModelId,
      cleanupPolicy: 'manual',
      prompt: 'a fox',
      paramValues: { size: '1664x928' }
    })

    const payload = enqueueTx.mock.calls[0]?.[2] as { size?: string; providerParams: Record<string, unknown> }
    expect(payload.size).toBe('1664x928')
    expect(payload.providerParams).not.toHaveProperty('imageResolution')
  })

  it('strips GIF customParameters on OpenAI edit requests and does not inject them via fetch', async () => {
    const service = createService()
    const innerFetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [{ b64_json: 'QUJD' }] }))
    mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: 'openai', presetProviderId: 'openai' }))
    mockModelGetByKey.mockReturnValue(
      makeModel({
        id: 'openai::gpt-image-2.6-flare',
        providerId: 'openai',
        apiModelId: 'gpt-image-2.6-flare',
        customParameters: [
          { name: 'output_format', type: 'string', value: 'gif' },
          {
            name: 'openai',
            type: 'json',
            value: JSON.stringify({ outputFormat: 'gif', frameCount: 9, quality: 'low' })
          }
        ]
      })
    )
    const sdkSettings: { fetch?: typeof globalThis.fetch } = { fetch: innerFetch }
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'openai',
        providerSettings: sdkSettings,
        modelId: 'gpt-image-2.6-flare'
      }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    await service.generateImage({
      uniqueModelId: 'openai::gpt-image-2.6-flare',
      cleanupPolicy: 'manual',
      prompt: 'edit sun',
      inputImages: ['data:image/png;base64,QUJD'],
      paramValues: {}
    })

    const call = mockGenerateImage.mock.calls[0]?.[2] as { providerOptions?: { openai?: Record<string, unknown> } }
    expect(call.providerOptions?.openai).toEqual({ quality: 'low' })
    const form = new FormData()
    form.append('model', 'gpt-image-2.6-flare')
    form.append('prompt', 'edit sun')
    await sdkSettings.fetch?.('https://api.openai.com/v1/images/edits', { method: 'POST', body: form })
    const sent = innerFetch.mock.calls[0]?.[1]?.body as FormData
    expect(sent.has('output_format')).toBe(false)
    expect(sent.has('frame_count')).toBe(false)
  })

  it('locks forced GIF auto size against model size defaults while keeping static auto size overridable', async () => {
    const service = createService()
    mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: 'openai', presetProviderId: 'openai' }))
    mockModelGetByKey.mockReturnValue(
      makeModel({
        id: 'openai::gpt-image-2.6-flare',
        providerId: 'openai',
        apiModelId: 'gpt-image-2.6-flare',
        customParameters: [
          { name: 'size', type: 'string', value: '1024x1024' },
          { name: 'openai', type: 'json', value: JSON.stringify({ size: '1024x1024' }) }
        ]
      })
    )
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: { providerId: 'openai', providerSettings: {}, modelId: 'gpt-image-2.6-flare' }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    await service.generateImage({
      uniqueModelId: 'openai::gpt-image-2.6-flare',
      cleanupPolicy: 'manual',
      prompt: 'animated sun',
      paramValues: { outputFormat: 'gif', frameCount: 4, frameDurationMs: 200, size: 'auto' }
    })
    const gifCall = mockGenerateImage.mock.calls[0]?.[2] as {
      size?: string
      providerOptions?: { openai?: Record<string, unknown> }
    }
    expect(gifCall.size).toBeUndefined()
    expect(gifCall.providerOptions?.openai).not.toHaveProperty('size')

    await service.generateImage({
      uniqueModelId: 'openai::gpt-image-2.6-flare',
      cleanupPolicy: 'manual',
      prompt: 'static sun',
      paramValues: { size: 'auto' }
    })
    const staticCall = mockGenerateImage.mock.calls[1]?.[2] as { size?: string }
    expect(staticCall.size).toBe('1024x1024')
  })

  it('strips Seedream 5.5 blocked customParameters from providerOptions and wrapped fetch', async () => {
    const service = createService()
    const innerFetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [{ b64_json: 'QUJD' }] }))
    mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: 'doubao', presetProviderId: 'doubao' }))
    mockModelGetByKey.mockReturnValue(
      makeModel({
        id: 'doubao::doubao-seedream-5-5',
        providerId: 'doubao',
        apiModelId: 'doubao-seedream-5-5',
        customParameters: [
          { name: 'stream', type: 'boolean', value: true },
          { name: 'tools', type: 'json', value: JSON.stringify([{ type: 'web_search' }]) },
          { name: 'sequential_image_generation', type: 'string', value: 'auto' },
          {
            name: 'bytedance',
            type: 'json',
            value: JSON.stringify({ stream: true, tools: [{ type: 'web_search' }], maxImages: 4, n: 4 })
          }
        ]
      })
    )
    const sdkSettings: { fetch?: typeof globalThis.fetch } = { fetch: innerFetch }
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: { providerId: 'doubao', providerSettings: sdkSettings, modelId: 'doubao-seedream-5-5' }
    })
    mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'FileManager' ? { createInternalEntry: vi.fn() } : undefined
    )

    await service.generateImage({
      uniqueModelId: 'doubao::doubao-seedream-5-5',
      cleanupPolicy: 'manual',
      prompt: 'a fox',
      paramValues: {}
    })

    const call = mockGenerateImage.mock.calls[0]?.[2] as {
      providerOptions?: { bytedance?: Record<string, unknown> }
    }
    for (const forbidden of ['stream', 'tools', 'sequential_image_generation', 'maxImages', 'n']) {
      expect(call.providerOptions?.bytedance).not.toHaveProperty(forbidden)
    }
    await sdkSettings.fetch?.('https://ark.cn-beijing.volces.com/api/v3/images/generations', {
      method: 'POST',
      body: JSON.stringify({ model: 'doubao-seedream-5-5', prompt: 'a fox' })
    })
    if (innerFetch.mock.calls.length > 0) {
      const sent = JSON.parse(String(innerFetch.mock.calls[0]?.[1]?.body))
      expect(sent).not.toHaveProperty('stream')
      expect(sent).not.toHaveProperty('tools')
      expect(sent).not.toHaveProperty('sequential_image_generation')
    }
  })

  describe('Seedream 5.5 request gate', () => {
    const target = 'doubao-seedream-5-5'
    const polluted = {
      numImages: 4,
      sequentialImageGeneration: 'auto',
      maxImages: 4,
      stream: true,
      webSearch: true,
      tools: [{ type: 'web_search' }]
    }
    const defaults = { imageResolution: '1K', outputFormat: 'jpeg', background: 'auto', addWatermark: false }

    function setup(providerId: string, modelId = target, presetProviderId?: string) {
      const service = createService()
      const uniqueModelId: `${string}::${string}` = `${providerId}::${modelId}`
      mockProviderGetByProviderId.mockReturnValue(makeProvider({ id: providerId, presetProviderId }))
      mockModelGetByKey.mockReturnValue(makeModel({ id: uniqueModelId, providerId, apiModelId: modelId }))
      const resolve = vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
        sdkConfig: { providerId, providerSettings: {}, modelId }
      })
      const enqueueTx = vi.fn().mockReturnValue({
        id: 'seedream-job',
        finished: Promise.resolve({ status: 'completed', output: { files: [] } })
      })
      mockApplicationGet.mockImplementation((name: string) => {
        if (name === 'JobManager') return { enqueueTx }
        if (name === 'FileManager') return { createInternalEntry: vi.fn() }
        if (name === 'DbService') return { withWriteTx: (fn: (tx: unknown) => unknown) => fn({}) }
        return defaultServiceInstances[name as keyof typeof defaultServiceInstances]
      })
      mockGetImageGenerationSupport.mockReturnValue(undefined)
      mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected HTTP request'))
      return { service, uniqueModelId, resolve, enqueueTx, fetch }
    }

    afterEach(() => vi.restoreAllMocks())

    it.each(['doubao', 'ppio'])('strips injected fields and sends one image through %s', async (providerId) => {
      const { service, uniqueModelId, enqueueTx } = setup(providerId)
      const input = Object.freeze({ ...polluted })
      await service.generateImage({
        uniqueModelId,
        prompt: 'a fox',
        cleanupPolicy: 'manual',
        paramValues: input
      })
      if (providerId === 'ppio') {
        expect(enqueueTx).toHaveBeenCalledTimes(1)
        expect(enqueueTx.mock.calls[0][2]).toMatchObject({ n: 1, providerParams: defaults })
        expect(enqueueTx.mock.calls[0][2].providerParams).toEqual(defaults)
        expect(mockGenerateImage).not.toHaveBeenCalled()
      } else {
        expect(mockGenerateImage).toHaveBeenCalledTimes(1)
        expect(mockGenerateImage.mock.calls[0][2]).toMatchObject({
          n: 1,
          providerOptions: { bytedance: { size: '1K', watermark: false, background: 'auto', outputFormat: 'jpeg' } }
        })
        expect(mockGenerateImage.mock.calls[0][2].providerOptions.bytedance).toEqual({
          size: '1K',
          watermark: false,
          background: 'auto',
          outputFormat: 'jpeg'
        })
        expect(enqueueTx).not.toHaveBeenCalled()
      }
      expect(input).toEqual(polluted)
    })

    it.each(['doubao', 'ppio'])('applies defaults to an empty request through %s', async (providerId) => {
      const { service, uniqueModelId, enqueueTx } = setup(providerId)
      await service.generateImage({ uniqueModelId, prompt: 'a fox', cleanupPolicy: 'manual', paramValues: {} })
      if (providerId === 'ppio') {
        expect(enqueueTx.mock.calls[0][2]).toMatchObject({ n: 1, providerParams: defaults })
      } else {
        expect(mockGenerateImage.mock.calls[0][2]).toMatchObject({
          n: 1,
          providerOptions: { bytedance: { size: '1K', watermark: false } }
        })
      }
    })

    it('preserves explicit dimensions and a disabled watermark without a tier override', async () => {
      const { service, uniqueModelId } = setup('doubao')
      await service.generateImage({
        uniqueModelId,
        prompt: 'a fox',
        cleanupPolicy: 'manual',
        paramValues: { size: '2140x2160', addWatermark: false, background: 'transparent', outputFormat: 'png' }
      })
      expect(mockGenerateImage.mock.calls[0][2]).toMatchObject({
        n: 1,
        size: '2140x2160',
        providerOptions: { bytedance: { watermark: false, background: 'transparent', outputFormat: 'png' } }
      })
      expect(mockGenerateImage.mock.calls[0][2].providerOptions.bytedance).not.toHaveProperty('size')
    })

    it.each(['doubao', 'ppio'])(
      'rejects invalid dimensions before normalization or dispatch through %s',
      async (providerId) => {
        const { service, uniqueModelId, enqueueTx, resolve, fetch } = setup(providerId)
        for (const paramValues of [
          { size: '2150x2160' },
          { size: '959x960' },
          { size: '0x960' },
          { size: '960x960', imageResolution: '1K' },
          { imageResolution: 'custom', customSize_width: 960 }
        ]) {
          await expect(
            service.generateImage({
              uniqueModelId,
              prompt: 'a fox',
              cleanupPolicy: 'manual',
              paramValues,
              inputImages: ['https://example.com/reference.png']
            })
          ).rejects.toThrow(/Seedream 5.5 size must/)
        }
        expect(resolve).not.toHaveBeenCalled()
        expect(enqueueTx).not.toHaveBeenCalled()
        expect(mockGenerateImage).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
        expect(mockDownloadImageAsBase64).not.toHaveBeenCalled()
      }
    )

    it('rejects transparent JPEG with a readable message', async () => {
      const { service, uniqueModelId, enqueueTx, resolve } = setup('doubao')
      await expect(
        service.generateImage({
          uniqueModelId,
          prompt: 'a fox',
          cleanupPolicy: 'manual',
          paramValues: { background: 'transparent', outputFormat: 'jpeg' }
        })
      ).rejects.toThrow('Seedream 5.5 transparent background requires PNG output')
      expect(enqueueTx).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
    })

    it.each([
      ['dmxapi', undefined],
      ['user-provider-uuid', 'dmxapi']
    ])('refuses DMXAPI instance %s before any HTTP or enqueue', async (providerId, preset) => {
      const { service, uniqueModelId, enqueueTx, resolve, fetch } = setup(providerId, target, preset)
      await expect(
        service.generateImage({
          uniqueModelId,
          prompt: 'a fox',
          cleanupPolicy: 'manual',
          paramValues: {},
          inputImages: ['https://example.com/reference.png']
        })
      ).rejects.toThrow('Seedream 5.5 is not supported through DMXAPI pending protocol verification')
      expect(enqueueTx).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
      expect(mockGenerateImage).not.toHaveBeenCalled()
      expect(mockDownloadImageAsBase64).not.toHaveBeenCalled()
    })

    it.each([
      ['dmxapi', undefined],
      ['user-provider-uuid', 'dmxapi']
    ])('rejects target health checks through DMXAPI %s before HTTP', async (providerId, preset) => {
      const { service, uniqueModelId, fetch } = setup(providerId, target, preset)
      mockModelGetByKey.mockReturnValue(
        makeModel({
          id: uniqueModelId,
          providerId,
          apiModelId: target,
          capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
        })
      )
      const submit = vi.fn(async () => {
        await fetch('https://example.test/probe')
        return {}
      })
      mockResolveImageTransport.mockReturnValue({ submit })
      await expect(service.checkModel({ uniqueModelId, apiKeyOverride: 'selected-key' })).rejects.toThrow(
        'Seedream 5.5 is not supported through DMXAPI pending protocol verification'
      )
      expect(fetch).toHaveBeenCalledTimes(0)
      expect(submit).not.toHaveBeenCalled()
    })

    it('preserves non-target DMXAPI health checks and the selected API key', async () => {
      const modelId = 'doubao-seedream-5-0-lite'
      const { service, uniqueModelId } = setup('dmxapi', modelId)
      mockModelGetByKey.mockReturnValue(
        makeModel({
          id: uniqueModelId,
          providerId: 'dmxapi',
          apiModelId: modelId,
          capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
        })
      )
      const submit = vi.fn().mockResolvedValue({ imageUrls: ['https://example.test/img.png'] })
      mockResolveImageTransport.mockReturnValue({ submit })
      await expect(service.checkModel({ uniqueModelId, apiKeyOverride: 'selected-key' })).resolves.toEqual({
        latency: expect.any(Number)
      })
      expect(mockProviderResolveApiKey).toHaveBeenCalledWith('dmxapi', 'selected-key')
      expect(submit).toHaveBeenCalledWith(expect.objectContaining({ modelId, n: 1, providerParams: {} }))
    })

    it('rejects transparent webp before reference download or provider resolution', async () => {
      const { service, uniqueModelId, fetch, resolve, enqueueTx } = setup('doubao')
      await expect(
        service.generateImage({
          uniqueModelId,
          prompt: 'fox',
          cleanupPolicy: 'manual',
          paramValues: { background: 'transparent', outputFormat: 'webp' },
          inputImages: ['https://example.test/ref.png']
        })
      ).rejects.toThrow('Seedream 5.5 transparent background requires PNG output')
      expect(fetch).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
      expect(enqueueTx).not.toHaveBeenCalled()
      expect(mockGenerateImage).not.toHaveBeenCalled()
      expect(mockDownloadImageAsBase64).not.toHaveBeenCalled()
    })

    it('uses the canonical preset ID when the API SKU differs', async () => {
      const { service, uniqueModelId } = setup('doubao', 'gateway-sku')
      mockModelGetByKey.mockReturnValue(
        makeModel({ id: uniqueModelId, providerId: 'doubao', presetModelId: target, apiModelId: 'gateway-sku' })
      )
      await service.generateImage({
        uniqueModelId,
        prompt: 'a fox',
        cleanupPolicy: 'manual',
        paramValues: { numImages: 4 }
      })
      expect(mockGenerateImage.mock.calls[0][2].n).toBe(1)
    })

    it('uses the resolved assistant model even without a caller model id', async () => {
      const { service, uniqueModelId } = setup('doubao')
      mockAssistantGetById.mockReturnValue({ id: 'seedream-assistant', modelId: uniqueModelId })
      await service.generateImage({
        assistantId: 'seedream-assistant',
        prompt: 'a fox',
        cleanupPolicy: 'manual',
        paramValues: { numImages: 4 }
      })
      expect(mockGenerateImage.mock.calls[0][2]).toMatchObject({ n: 1, providerOptions: { bytedance: { size: '1K' } } })
    })

    it.each([
      ['doubao', 'doubao-seedream-5-0-lite'],
      ['doubao', 'doubao-seedream-4-0'],
      ['other-provider', 'other-image-model'],
      ['doubao-seedream-5-5', 'unrelated-model'],
      ['ppio', 'doubao-seedream-5-0-lite']
    ])('preserves non-target parameters for %s / %s', async (providerId, modelId) => {
      const { service, uniqueModelId, enqueueTx } = setup(providerId, modelId)
      await service.generateImage({
        uniqueModelId,
        prompt: 'a fox',
        cleanupPolicy: 'manual',
        paramValues: polluted
      })
      if (providerId === 'ppio') {
        expect(enqueueTx.mock.calls[0][2]).toMatchObject({
          n: 4,
          providerParams: {
            sequentialImageGeneration: 'auto',
            maxImages: 4,
            stream: true,
            webSearch: true,
            tools: [{ type: 'web_search' }]
          }
        })
      } else {
        const options = mockGenerateImage.mock.calls[0][2]
        expect(options.n).toBe(4)
        expect(options.providerOptions[providerId === 'doubao' ? 'bytedance' : providerId]).toEqual({
          sequentialImageGeneration: 'auto',
          maxImages: 4,
          stream: true,
          webSearch: true,
          tools: [{ type: 'web_search' }]
        })
      }
    })

    it.each([
      { imageResolution: '1K', size: '960x960' },
      { imageResolution: '2K', customSize_width: 960, customSize_height: 960 },
      { imageResolution: 'custom', customSize_width: 960 }
    ])('does not sanitize invalid size sources into an accepted request', (params) => {
      expect(validateSeedreamImageParams(params)).toBe('size')
      expect(validateSeedreamImageParams(sanitizeSeedreamImageParams(params))).toBe('size')
    })
  })

  // The direct (non-job) image path observes the actual ImageModel doGenerate
  // call in aiCore. These tests pin both the usage payload and the fact that
  // local persistence happens after the provider output has been recorded.
  describe('generateImage — AI usage record (direct path)', () => {
    function stubDirectImage(service: InstanceType<typeof AiService>) {
      vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
        sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-model' },
        model: { id: 'test-provider::test-model', providerId: 'test-provider' }
      })
      mockGenerateImage.mockResolvedValue({ images: [{ base64: 'abc123', mediaType: 'image/png' }] })
      const fileEntry = { id: 'file-1', origin: 'internal', ext: 'png', name: 'img', size: 3, createdAt: 0 }
      mockApplicationGet.mockImplementation((name: string) =>
        name === 'FileManager' ? { createInternalEntry: vi.fn().mockResolvedValue(fileEntry) } : undefined
      )
      return fileEntry
    }

    it.each([false, true])('selects the concrete image operation when edit inputs are %s', async (editing) => {
      const service = createService()
      stubDirectImage(service)
      await service.generateImage({
        uniqueModelId: 'test-provider::test-model',
        prompt: 'draw a cat',
        cleanupPolicy: 'delete_when_unreferenced',
        paramValues: {},
        ...(editing ? { inputImages: ['data:image/png;base64,QUJD'] } : {})
      })
      expect((service as unknown as AiServicePrivate).resolveTransportFor).toHaveBeenCalledWith(
        expect.anything(),
        editing ? ENDPOINT_TYPE.OPENAI_IMAGE_EDIT : ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION
      )
    })

    it('records the provider output count with modality "image"', async () => {
      const service = createService()
      stubDirectImage(service)

      await service.generateImage({
        uniqueModelId: 'test-provider::test-model',
        prompt: 'draw a cat',
        cleanupPolicy: 'delete_when_unreferenced',
        paramValues: {}
      })

      expect(mockRecordRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({ modelId: 'test-model' }),
          modality: 'image',
          imageCount: 1
        })
      )
    })

    it('records the provider output before local file persistence can fail', async () => {
      const service = createService()
      mockAssistantGetById.mockReturnValue({
        id: 'assistant-1',
        name: 'Image Assistant',
        emoji: '🎨'
      })
      vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
        sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-model' },
        model: { id: 'test-provider::test-model', providerId: 'test-provider' },
        assistant: { id: 'assistant-1', name: 'Image Assistant', emoji: '🎨' }
      })
      mockGenerateImage.mockResolvedValue({
        images: [
          { base64: 'first', mediaType: 'image/png' },
          { base64: 'second', mediaType: 'image/png' }
        ]
      })
      const createInternalEntry = vi.fn().mockRejectedValue(new Error('disk full'))
      mockApplicationGet.mockImplementation((name: string) =>
        name === 'FileManager' ? { createInternalEntry } : undefined
      )

      await expect(
        service.generateImage({
          uniqueModelId: 'test-provider::test-model',
          assistantId: 'assistant-1',
          prompt: 'draw a cat',
          cleanupPolicy: 'delete_when_unreferenced',
          paramValues: {}
        })
      ).rejects.toThrow('disk full')

      expect(mockRecordRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          modality: 'image',
          imageCount: 2,
          context: expect.objectContaining({
            source: { type: 'assistant', id: 'assistant-1', name: 'Image Assistant', icon: '🎨' }
          })
        })
      )
      expect(mockRecordRequest.mock.invocationCallOrder[0]).toBeLessThan(
        createInternalEntry.mock.invocationCallOrder[0]
      )
    })
  })

  // Assistant-bound image models reach generateImage without an explicit
  // uniqueModelId — the transport routing must survive that shape (a bare
  // `request.uniqueModelId` gate dropped them onto the generic image path).
  describe('generateImage — transport routing via assistant model', () => {
    it('routes an assistantId-only request for a transport provider through the job path', async () => {
      const service = createService()
      mockAssistantGetById.mockReturnValue({ id: 'assistant-1', name: 'Image Assistant', modelId: 'ppio::qwen-image' })
      mockProviderGetByProviderId.mockReturnValue({ id: 'ppio', name: 'PPIO', presetProviderId: undefined })
      mockModelGetByKey.mockReturnValue({
        id: 'ppio::qwen-image',
        providerId: 'ppio',
        apiModelId: 'qwen-image',
        name: 'Qwen Image',
        capabilities: []
      })
      const viaJob = vi
        .spyOn(
          service as unknown as {
            generateImageViaJob: (request: { uniqueModelId?: string }) => Promise<{ images: string[] }>
          },
          'generateImageViaJob'
        )
        .mockResolvedValue({ images: [] })

      await service.generateImage({
        assistantId: 'assistant-1',
        prompt: 'draw a cat',
        cleanupPolicy: 'delete_when_unreferenced',
        paramValues: {}
      })

      expect(viaJob).toHaveBeenCalledTimes(1)
      // The job payload must carry the assistant-resolved model, not undefined.
      expect(viaJob.mock.calls[0][0]).toMatchObject({ uniqueModelId: 'ppio::qwen-image' })
      expect(mockGenerateImage).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['dedicated base URL', 'https://embedding.fixture.invalid/v1'],
    ['shared base URL', undefined]
  ] as const)('uses the declared embeddings route when Responses is listed first (%s)', async (_, embeddingBaseUrl) => {
    const sharedBaseUrl = 'https://chat.fixture.invalid/v1'
    const expectedUrl = `${embeddingBaseUrl ?? sharedBaseUrl}/embeddings`
    const provider = makeProvider({
      id: 'fixture',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: sharedBaseUrl },
        ...(embeddingBaseUrl && { [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]: { baseUrl: embeddingBaseUrl } })
      }
    })
    const model = makeModel({
      id: 'fixture::dual-mode-model',
      providerId: provider.id,
      apiModelId: 'dual-mode-model',
      capabilities: [MODEL_CAPABILITY.EMBEDDING],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
    })
    mockModelGetByKey.mockReturnValue(model)
    mockProviderGetByProviderId.mockReturnValue(provider)
    const { customFetch } = await import('../utils/customFetch')
    vi.mocked(customFetch).mockImplementationOnce(async (input) =>
      String(input) === expectedUrl
        ? Response.json({ data: [{ embedding: [0.2, 0.3] }], usage: { prompt_tokens: 3 } })
        : Response.json({ error: { message: 'Route not found' } }, { status: 404 })
    )
    mockEmbedMany.mockImplementationOnce(
      async (
        providerId: string,
        settings: Parameters<typeof createOpenAICompatible>[0],
        { model, values }: { model: string; values: string[] }
      ) => {
        expect(providerId).toBe('openai-compatible')
        return createOpenAICompatible(settings).embeddingModel(model).doEmbed({ values })
      }
    )

    await mockApplicationGet.withImplementation(
      (name: string) => (name === 'PreferenceService' ? defaultServiceInstances.PreferenceService : undefined),
      async () => {
        const result = await createService().embedMany({ uniqueModelId: model.id, values: ['knowledge query'] })
        expect(result.embeddings).toEqual([[0.2, 0.3]])
      }
    )
    const [url, request] = vi.mocked(customFetch).mock.lastCall!
    expect(String(url)).toBe(expectedUrl)
    expect(JSON.parse(request?.body as string)).toMatchObject({ model: 'dual-mode-model', input: ['knowledge query'] })
  })

  // `embedMany`'s usage-record write had zero coverage before this: neither the payload
  // shape (modality/token count) nor the failure-must-not-disrupt-the-request
  // contract was tested.
  describe('embedMany — AI usage record', () => {
    function stubEmbedding(service: InstanceType<typeof AiService>) {
      vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
        sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-embedding-model' },
        credentialReceipt: {
          attribution: 'explicit',
          id: 'key-a',
          label: 'Primary',
          masked: 'sk-a****aaaa'
        },
        provider: {
          id: 'test-provider',
          name: 'Test Provider',
          reportsActualCost: false
        },
        model: {
          id: 'test-provider::test-embedding-model',
          providerId: 'test-provider',
          apiModelId: 'test-embedding-model',
          name: 'Test Embedding Model'
        },
        assistant: { id: 'assistant-1', name: 'Embedding Assistant', emoji: '📚' }
      })
      mockEmbedMany.mockResolvedValue({ embeddings: [[0.1, 0.2]], usage: { tokens: 42 } })
    }

    it('returns embedding usage without reporting tokens to analytics', async () => {
      const service = createService()
      stubEmbedding(service)
      const trackTokenUsage = vi.fn()
      mockApplicationGet.mockReturnValue({ trackTokenUsage })

      const result = await service.embedMany({
        uniqueModelId: 'test-provider::test-embedding-model',
        values: ['hello']
      })

      expect(result).toEqual({ embeddings: [[0.1, 0.2]], usage: { tokens: 42 } })
      expect(trackTokenUsage).not.toHaveBeenCalled()
    })

    it('records the usage entry with modality "embedding" and the token count', async () => {
      const service = createService()
      stubEmbedding(service)

      await service.embedMany({ uniqueModelId: 'test-provider::test-embedding-model', values: ['hello'] })

      expect(mockRecordRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'ai-core:embedding:test',
          context: expect.objectContaining({
            credentialReceipt: {
              attribution: 'explicit',
              id: 'key-a',
              label: 'Primary',
              masked: 'sk-a****aaaa'
            },
            source: { type: 'assistant', id: 'assistant-1', name: 'Embedding Assistant', icon: '📚' }
          }),
          modality: 'embedding',
          usage: { inputTokens: 42, totalTokens: 42 }
        })
      )
    })

    it('records an embedding request when the provider explicitly reports zero tokens', async () => {
      const service = createService()
      stubEmbedding(service)
      mockEmbedMany.mockResolvedValue({ embeddings: [[0.1, 0.2]], usage: { tokens: 0 } })

      await service.embedMany({ uniqueModelId: 'test-provider::test-embedding-model', values: ['hello'] })

      expect(mockRecordRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          modality: 'embedding',
          usage: { inputTokens: 0, totalTokens: 0 }
        })
      )
    })
  })
})

describe('AiService.onInit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'JobManager'
        ? { registerHandler: vi.fn() }
        : name === 'PreferenceService'
          ? defaultServiceInstances.PreferenceService
          : undefined
    )
    mockSyncExternalExports.mockResolvedValue(undefined)
    mockReconcileSkills.mockResolvedValue(undefined)
  })

  it('subscribes to export preference changes and catches sync failures', async () => {
    MockMainPreferenceServiceUtils.resetMocks()
    mockInstallBuiltinSkills.mockResolvedValue(undefined)
    mockSyncExternalExports.mockRejectedValueOnce(new Error('sync failed'))
    const service = createService()
    await service._doInit()
    expect(defaultServiceInstances.PreferenceService.subscribeChange).toHaveBeenCalledWith(
      'agent.skills.external_export.enabled',
      expect.any(Function)
    )
    MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
    await vi.waitFor(() => expect(mockSyncExternalExports).toHaveBeenCalledOnce())
    await vi.waitFor(() =>
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Failed to sync external skill exports after preference change',
        { error: expect.any(Error) }
      )
    )
  })

  it('logs and continues to reconcile when installBuiltinSkills rejects', async () => {
    mockInstallBuiltinSkills.mockRejectedValue(new Error('disk full'))
    const service = createService()

    await expect(service._doInit()).resolves.toBeUndefined()
    await vi.waitFor(() => expect(mockReconcileSkills).toHaveBeenCalled())
  })
})

describe('AiService tool approval', () => {
  /** A fake renderer event whose `sender` satisfies `WebContentsListener`'s constructor. */
  function fakeEvent() {
    return {
      sender: {
        id: 1,
        once: vi.fn(),
        isDestroyed: () => false,
        send: vi.fn()
      }
    } as never
  }

  /** A minimal `approval-requested` tool UI part (passes `isToolUIPart`). */
  function pendingToolPart(approvalId: string, toolName = 'mcp_write') {
    return {
      type: `tool-${toolName}`,
      toolCallId: `tc-${approvalId}`,
      state: 'approval-requested',
      input: {},
      approval: { id: approvalId }
    }
  }

  function approvalMutationResult(
    parts: unknown[],
    appliedApprovalIds: string[] = [],
    alreadySettledApprovalIds: string[] = []
  ) {
    return { parts, appliedApprovalIds, alreadySettledApprovalIds }
  }

  /**
   * The `ai.tool.respond_approval` flow lives in `AiService.respondToolApproval(payload, senderWc)`
   * (the IpcApi handler in `handlers/ai.ts` resolves the WebContents from `ctx.senderId` and calls
   * it). Adapt to the old `(event, payload)` call shape so the cases below read unchanged.
   */
  function getApprovalHandler() {
    const service = createService()
    return (
      event: { sender: Electron.WebContents },
      payload: {
        approvalId: string
        approved: boolean
        reason?: string
        updatedInput?: Record<string, unknown>
        topicId?: string
        anchorId?: string
      }
    ) => service.respondToolApproval(payload, event.sender)
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('takes the Claude-Agent fast-path when the live registry dispatches the decision', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: true }))
    const dispatch = vi.fn()
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })
    const getById = vi.spyOn(messageService, 'getById')

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'agent-approval-1',
      approved: true
    })

    expect(result).toEqual({ ok: true })
    expect(respondToolApproval).toHaveBeenCalledWith(
      'agent-approval-1',
      {
        approved: true,
        reason: undefined,
        updatedInput: undefined
      },
      undefined,
      undefined
    )
    // Fast-path short-circuits before any DB read or continue dispatch.
    expect(getById).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it.each(['undelivered', 'rejected'] as const)('preserves the agent approval outcome: %s', async (reason) => {
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'AgentSessionRuntimeService' ? { respondToolApproval: () => ({ ok: false, reason }) } : undefined
    )
    expect(
      await getApprovalHandler()(fakeEvent(), {
        approvalId: 'approval-1',
        approved: true,
        topicId: 'agent-session:session-1',
        anchorId: 'message-1'
      })
    ).toEqual({ ok: false, reason })
  })

  it('returns { ok: false } when there is no live entry and no anchor context', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    mockApplicationGet.mockImplementation((name: string) =>
      name === 'AgentSessionRuntimeService' ? { respondToolApproval } : undefined
    )
    const getById = vi.spyOn(messageService, 'getById')

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'orphan-approval-1',
      approved: true
      // no topicId / anchorId
    })

    expect(result).toEqual({ ok: false, reason: 'rejected' })
    expect(getById).not.toHaveBeenCalled()
  })

  it('applies the decision atomically and dispatches continue-conversation when nothing is left pending', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi.fn().mockResolvedValue(undefined)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })

    // The serialized atomic mutation returns the committed parts with the decision applied; the
    // handler computes "still pending" from THESE committed parts, not a local stale copy.
    const committed = [
      { type: 'text', text: 'hello' },
      { ...pendingToolPart('mcp-approval-1'), state: 'approval-responded', input: { command: 'pwd' } }
    ]
    const apply = vi
      .spyOn(messageService, 'applyToolApprovalDecisions')
      .mockReturnValue(approvalMutationResult(committed, ['mcp-approval-1']) as never)

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-1',
      approved: true,
      updatedInput: { command: 'pwd' },
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(result).toEqual({ ok: true })
    // The decision goes through the serialized read-modify-write, not an ad-hoc getById+update.
    expect(apply).toHaveBeenCalledWith('anchor-1', [
      { approvalId: 'mcp-approval-1', approved: true, updatedInput: { command: 'pwd' } }
    ])
    // Nothing left pending → resume via continue-conversation.
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'continue-conversation',
        topicId: 'topic-1',
        parentAnchorId: 'anchor-1',
        approvalDecisions: [{ approvalId: 'mcp-approval-1', approved: true, updatedInput: { command: 'pwd' } }]
      })
    )
  })

  it('skips the continuation (ok:false) when there is no caller window to stream it to', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi.fn().mockResolvedValue(undefined)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })
    const committed = [{ ...pendingToolPart('mcp-approval-1'), state: 'approval-responded' }]
    vi.spyOn(messageService, 'applyToolApprovalDecisions').mockReturnValue(
      approvalMutationResult(committed, ['mcp-approval-1']) as never
    )

    // No managed window → senderWc undefined: the continuation has nothing to surface on.
    const handler = getApprovalHandler()
    const result = await handler({ sender: undefined } as never, {
      approvalId: 'mcp-approval-1',
      approved: true,
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(result).toEqual({ ok: false, reason: 'rejected' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('refuses (ok:false) without mutating the row when a stream is still live on the topic', async () => {
    // The approval card is clickable the moment the chunk arrives (live overlay), so a response can
    // land while a sibling exec / another continuation is still live. Dispatching continue-conversation
    // then would hit send()'s inject path and silently swallow the approved turn. Gate it: refuse
    // before touching the row, so the card stays actionable and the renderer can retry post-settle.
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi.fn().mockResolvedValue(undefined)
    const hasLiveStream = vi.fn(() => true)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream }
      return undefined
    })
    const apply = vi.spyOn(messageService, 'applyToolApprovalDecisions')

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-1',
      approved: true,
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(result).toEqual({ ok: false, reason: 'rejected' })
    expect(hasLiveStream).toHaveBeenCalledWith('topic-1')
    // Row is NOT mutated and no continuation is dispatched.
    expect(apply).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('still dispatches when the committed parts report nothing pending (overlay-only decision)', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi.fn().mockResolvedValue(undefined)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })

    // Overlay-only: the target part isn't on the row, so the committed parts carry no pending approval.
    const apply = vi
      .spyOn(messageService, 'applyToolApprovalDecisions')
      .mockReturnValue(approvalMutationResult([{ type: 'text', text: 'hello' }]) as never)

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-missing',
      approved: false,
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(result).toEqual({ ok: true })
    expect(apply).toHaveBeenCalledWith('anchor-1', [{ approvalId: 'mcp-approval-missing', approved: false }])
    // The decision still rides the continue dispatch idempotently.
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'continue-conversation',
        approvalDecisions: [{ approvalId: 'mcp-approval-missing', approved: false }]
      })
    )
  })

  it('does not finalize while another approval on the turn is still pending', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi.fn().mockResolvedValue(undefined)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })

    // Committed parts: this approval decided, but a sibling is still approval-requested.
    vi.spyOn(messageService, 'applyToolApprovalDecisions').mockReturnValue(
      approvalMutationResult(
        [
          { ...pendingToolPart('mcp-approval-1'), state: 'approval-responded' },
          pendingToolPart('mcp-approval-2', 'mcp_read')
        ],
        ['mcp-approval-1']
      ) as never
    )

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-1',
      approved: true,
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(result).toEqual({ ok: true })
    // The still-pending sibling gates the resume.
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('ignores duplicate already-settled approval responses without dispatching another continuation', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi.fn().mockResolvedValue(undefined)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })

    const apply = vi
      .spyOn(messageService, 'applyToolApprovalDecisions')
      .mockReturnValue(
        approvalMutationResult(
          [{ ...pendingToolPart('mcp-approval-1'), state: 'approval-responded' }],
          [],
          ['mcp-approval-1']
        ) as never
      )

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-1',
      approved: true,
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(result).toEqual({ ok: true })
    expect(apply).toHaveBeenCalledWith('anchor-1', [{ approvalId: 'mcp-approval-1', approved: true }])
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('returns { ok: false } when the anchor message is missing or deleted', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi.fn().mockResolvedValue(undefined)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })

    // A stale click on a deleted message: the atomic mutation reports the anchor is gone (null).
    const apply = vi.spyOn(messageService, 'applyToolApprovalDecisions').mockReturnValue(null)

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-1',
      approved: true,
      topicId: 'topic-1',
      anchorId: 'deleted-anchor'
    })

    // Resolves gracefully through the documented result shape instead of throwing.
    expect(result).toEqual({ ok: false, reason: 'rejected' })
    expect(apply).toHaveBeenCalledWith('deleted-anchor', [{ approvalId: 'mcp-approval-1', approved: true }])
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('refuses MCP tool approval before mutating DB when provider is disabled so re-enabling can still resume (#29970)', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi.fn().mockResolvedValue(undefined)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })

    vi.spyOn(messageService, 'getById').mockReturnValue({
      id: 'anchor-1',
      topicId: 'topic-1',
      role: 'assistant',
      modelId: 'aimock::gpt-4o-mini'
    } as never)
    mockProviderGetByProviderId
      .mockReturnValueOnce({ id: 'aimock', isEnabled: false })
      .mockReturnValueOnce({ id: 'aimock', isEnabled: true })
    const committed = [{ ...pendingToolPart('mcp-approval-1'), state: 'approval-responded' }]
    const apply = vi
      .spyOn(messageService, 'applyToolApprovalDecisions')
      .mockReturnValue(approvalMutationResult(committed, ['mcp-approval-1']) as never)

    const handler = getApprovalHandler()
    const blocked = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-1',
      approved: true,
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(blocked).toEqual({ ok: false, reason: 'rejected' })
    expect(apply).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()

    // Once the provider is re-enabled, submitting the same approval settles and resumes cleanly.
    const resumed = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-1',
      approved: true,
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(mockProviderGetByProviderId).toHaveBeenCalledWith('aimock')
    expect(resumed).toEqual({ ok: true })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('reverts applied tool approval decisions if dispatch rejects with PROVIDER_DISABLED in the TOCTOU window (#29970)', async () => {
    const respondToolApproval = vi.fn(() => ({ ok: false, reason: 'rejected' }))
    const dispatch = vi
      .fn()
      .mockRejectedValueOnce(new AiStreamAdmissionError(aiStreamAdmissionReasons.PROVIDER_DISABLED))
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') return { respondToolApproval }
      if (name === 'AiStreamManager') return { dispatchCommand: dispatch, hasLiveStream: () => false }
      return undefined
    })

    vi.spyOn(messageService, 'getById').mockReturnValue({
      id: 'anchor-1',
      topicId: 'topic-1',
      role: 'assistant',
      modelId: 'aimock::gpt-4o-mini'
    } as never)
    mockProviderGetByProviderId.mockReturnValueOnce({ id: 'aimock', isEnabled: true })
    const committed = [{ ...pendingToolPart('mcp-approval-race'), state: 'approval-responded' }]
    vi.spyOn(messageService, 'applyToolApprovalDecisions').mockReturnValue(
      approvalMutationResult(committed, ['mcp-approval-race']) as never
    )

    const handler = getApprovalHandler()
    const result = await handler(fakeEvent(), {
      approvalId: 'mcp-approval-race',
      approved: true,
      topicId: 'topic-1',
      anchorId: 'anchor-1'
    })

    expect(result).toEqual({ ok: false, reason: 'rejected' })
    expect(mockMessageRevertApproval).toHaveBeenCalledWith('anchor-1', ['mcp-approval-race'])
  })

  // Payload validation (empty `approvalId`, missing `approved`) now lives in the IpcApi router's
  // zod parse of `ai.tool.respond_approval`, not in `respondToolApproval` — so the invalid-payload
  // case is no longer unit-tested here (a thin schema contract; see ipc-usage.md "Testing").

  it('routes rerank requests through ai-core rerank', async () => {
    const service = createService()
    const abortController = new AbortController()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: {
        providerId: 'test-provider',
        providerSettings: {},
        modelId: 'test-reranker'
      },
      options: {
        headers: { 'x-test': 'yes' },
        maxRetries: 0
      },
      credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
      provider: {
        id: 'test-provider',
        name: 'Test Provider',
        reportsActualCost: false
      },
      model: {
        id: 'test-provider::test-reranker',
        providerId: 'test-provider',
        name: 'Test Reranker'
      }
    })

    mockRerank.mockResolvedValue({
      ranking: [
        { originalIndex: 1, score: 0.9, document: 'beta' },
        { originalIndex: 0, score: 0.2, document: 'alpha' }
      ]
    })

    await expect(
      service.rerank({
        uniqueModelId: 'test-provider::test-reranker',
        query: 'hello',
        documents: ['alpha', 'beta'],
        topN: 2,
        requestOptions: {
          headers: { 'x-test': 'yes' },
          maxRetries: 0,
          signal: abortController.signal
        }
      })
    ).resolves.toEqual({
      ranking: [
        { originalIndex: 1, score: 0.9 },
        { originalIndex: 0, score: 0.2 }
      ]
    })

    expect((service as unknown as AiServicePrivate).resolveTransportFor).toHaveBeenCalledWith(
      expect.any(Object),
      ENDPOINT_TYPE.JINA_RERANK
    )

    expect(mockRerank).toHaveBeenCalledWith(
      'test-provider',
      {},
      expect.objectContaining({
        model: 'test-reranker',
        query: 'hello',
        documents: ['alpha', 'beta'],
        topN: 2,
        headers: { 'x-test': 'yes' },
        maxRetries: 0,
        abortSignal: abortController.signal
      })
    )
    expect(mockRecordRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'ai-core:rerank:test',
        modality: 'rerank',
        metrics: { timeCompletionMs: 10 }
      })
    )
  })

  it('caps embedMany parallelism and derives maxRetries from the retry preference', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'trackUsage').mockReturnValue(undefined)
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-embed' },
      credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
      provider: { id: 'test-provider', name: 'Test Provider', reportsActualCost: false },
      model: { id: 'test-provider::test-embed', name: 'Test Embed' }
    })
    mockReadRetryPolicy.mockReturnValue({
      enabled: true,
      maxAttempts: 3,
      backoffEnabled: false,
      fallbackModelIds: []
    })
    mockEmbedMany.mockResolvedValue({ embeddings: [[0.1]], usage: { tokens: 4 } })

    await service.embedMany({ uniqueModelId: 'test-provider::test-embed', values: ['a', 'b'] })
    expect((service as unknown as AiServicePrivate).resolveTransportFor).toHaveBeenCalledWith(
      expect.any(Object),
      ENDPOINT_TYPE.OPENAI_EMBEDDINGS
    )

    expect(mockEmbedMany).toHaveBeenCalledWith(
      'test-provider',
      {},
      expect.objectContaining({
        model: 'test-embed',
        values: ['a', 'b'],
        maxRetries: 3
      })
    )
  })

  it('derives rerank maxRetries from the retry preference (0 when disabled)', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-reranker' },
      credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
      provider: { id: 'test-provider', name: 'Test Provider', reportsActualCost: false },
      model: { id: 'test-provider::test-reranker', name: 'Test Reranker' },
      options: {}
    })
    // Retry enabled with 4 retries → rerank passes maxRetries: 4.
    mockReadRetryPolicy.mockReturnValue({
      enabled: true,
      maxAttempts: 4,
      backoffEnabled: false,
      fallbackModelIds: []
    })
    mockRerank.mockResolvedValue({ ranking: [{ originalIndex: 0, score: 1 }] })

    await service.rerank({ uniqueModelId: 'test-provider::test-reranker', query: 'q', documents: ['a'] })

    expect(mockRerank.mock.calls[0][2]).toEqual(expect.objectContaining({ maxRetries: 4 }))
  })

  it('keeps rerank retries disabled when the retry feature is disabled', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'resolveTransportFor').mockResolvedValue({
      sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-reranker' },
      credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
      provider: { id: 'test-provider', name: 'Test Provider', reportsActualCost: false },
      model: { id: 'test-provider::test-reranker', name: 'Test Reranker' },
      options: {}
    })
    mockReadRetryPolicy.mockReturnValue({
      enabled: false,
      maxAttempts: 3,
      backoffEnabled: false,
      fallbackModelIds: []
    })
    mockRerank.mockResolvedValue({ ranking: [{ originalIndex: 0, score: 1 }] })

    await service.rerank({ uniqueModelId: 'test-provider::test-reranker', query: 'q', documents: ['a'] })

    expect(mockRerank.mock.calls[0][2]).toEqual(expect.objectContaining({ maxRetries: 0 }))
  })

  it('wires API key failover when model retry is disabled', async () => {
    const service = createService()
    const keyFallback = vi.fn()
    mockBuildApiKeyFallbackModels.mockReturnValueOnce([keyFallback])
    mockReadRetryPolicy.mockReturnValue({
      enabled: false,
      maxAttempts: 3,
      backoffEnabled: true,
      fallbackModelIds: []
    })
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-model' },
      credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
      provider: { id: 'test-provider', name: 'Test Provider', reportsActualCost: false },
      model: { id: 'test-provider::test-model', name: 'Test Model', capabilities: [] },
      tools: undefined,
      plugins: [],
      system: undefined,
      options: {},
      hookParts: [],
      assistant: undefined,
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
      fileAttachments: []
    })

    await service.streamText({
      conversation: { id: 'conversation-1', topicId: 'topic-1' },
      trigger: 'submit-message',
      messages: [],
      requestOptions: { signal: new AbortController().signal }
    })

    expect(mockCreateRetryableWrap).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKeyFallbacks: [keyFallback],
        retryPolicy: expect.objectContaining({ enabled: false })
      })
    )
  })

  it('normalizes explicit fractional retries with API key failover when model retry is disabled', async () => {
    const service = createService()
    const keyFallback = vi.fn()
    mockAgentGenerate.mockResolvedValue({
      text: 'ok',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokenDetails: {}, outputTokenDetails: {} },
      steps: []
    })
    mockCreateAgent.mockResolvedValue({ generate: mockAgentGenerate })
    mockBuildApiKeyFallbackModels.mockReturnValueOnce([keyFallback]).mockReturnValueOnce([keyFallback])
    mockCreateRetryableWrap.mockReturnValue((model) => model)
    mockReadRetryPolicy.mockReturnValue({
      enabled: false,
      maxAttempts: 3,
      backoffEnabled: true,
      fallbackModelIds: ['fallback::model']
    })
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-model' },
      credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
      provider: { id: 'test-provider', name: 'Test Provider', reportsActualCost: false },
      model: { id: 'test-provider::test-model', name: 'Test Model', capabilities: [] },
      tools: undefined,
      plugins: [],
      system: undefined,
      options: { maxRetries: 0.5 },
      hookParts: [],
      assistant: undefined,
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
      fileAttachments: []
    })

    await service.streamText({
      conversation: { id: 'conversation-1', topicId: 'topic-1' },
      trigger: 'submit-message',
      messages: [],
      requestOptions: { maxRetries: 0.5, signal: new AbortController().signal }
    })
    await service.generateText({
      uniqueModelId: 'test-provider::test-model',
      prompt: 'hello',
      requestOptions: { maxRetries: 0.5 }
    } as never)

    expect(mockCreateRetryableWrap).toHaveBeenCalledTimes(2)
    for (const [retryOptions] of mockCreateRetryableWrap.mock.calls) {
      expect(retryOptions).toEqual(
        expect.objectContaining({
          apiKeyFallbacks: [keyFallback],
          retryPolicy: {
            enabled: true,
            maxAttempts: 1,
            backoffEnabled: true,
            fallbackModelIds: []
          }
        })
      )
    }
    expect(mockBuildFallbackModels).toHaveBeenCalledTimes(2)
    for (const [fallbackOptions] of mockBuildFallbackModels.mock.calls) {
      expect(fallbackOptions).toEqual(
        expect.objectContaining({
          retryPolicy: expect.objectContaining({ enabled: true, maxAttempts: 1, fallbackModelIds: [] })
        })
      )
    }
  })

  it('switches tool-call repair to the activated fallback credential', async () => {
    const service = createService()
    const primaryRepair = vi.fn().mockResolvedValue(null)
    const fallbackRepair = vi.fn().mockResolvedValue(null)
    mockCreateRetryableWrap.mockReturnValueOnce((model) => model)
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-model' },
      credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
      provider: { id: 'test-provider', name: 'Test Provider', reportsActualCost: false },
      model: { id: 'test-provider::test-model', name: 'Test Model', capabilities: [] },
      tools: undefined,
      plugins: [],
      system: undefined,
      options: { repairToolCall: primaryRepair },
      hookParts: [],
      assistant: undefined,
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false }
    })

    await service.generateText({ uniqueModelId: 'test-provider::test-model', prompt: 'hello' } as never)

    const retryOptions = mockCreateRetryableWrap.mock.calls[0][0]
    const agentOptions = mockCreateAgent.mock.calls[0][0] as {
      agentSettings: { experimental_repairToolCall: (options: never) => Promise<null> }
    }
    const repair = agentOptions.agentSettings.experimental_repairToolCall
    await repair({} as never)
    expect(primaryRepair).toHaveBeenCalledOnce()

    const fallbackModel = createOpenAICompatible({ name: 'test-fallback', baseURL: 'https://fixture.invalid' })(
      'fallback'
    )
    retryOptions.onFallbackActivated!({ model: fallbackModel, repairToolCall: fallbackRepair })
    await repair({} as never)
    expect(fallbackRepair).toHaveBeenCalledOnce()

    retryOptions.onPrimaryActivated!()
    await repair({} as never)
    expect(primaryRepair).toHaveBeenCalledTimes(2)
  })

  it('passes an explicit API key override to key-pool resolution', async () => {
    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'test-provider', providerSettings: {}, modelId: 'test-model' },
      credentialReceipt: { attribution: 'matched', id: 'key-a', masked: 'sk-a****aaaa' },
      provider: { id: 'test-provider', name: 'Test Provider', reportsActualCost: false },
      model: { id: 'test-provider::test-model', name: 'Test Model', capabilities: [] },
      tools: undefined,
      plugins: [],
      system: undefined,
      options: {},
      hookParts: [],
      assistant: undefined,
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false }
    })

    await service.generateText({
      uniqueModelId: 'test-provider::test-model',
      prompt: 'hello',
      apiKeyOverride: 'sk-selected'
    } as never)

    expect(mockBuildApiKeyFallbackModels).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ apiKeyOverride: 'sk-selected' }) })
    )
  })

  it('applies Radeon 5 MiB hardBodyLimit pre-fitting in generateText so non-streaming vision requests fit under cap', async () => {
    const sharp = (await import('sharp')).default
    const raw = Buffer.alloc(1600 * 1600 * 3)
    let seed = 0x12345678
    for (let i = 0; i < raw.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      raw[i] = seed & 0xff
      if (i + 1 < raw.length) raw[i + 1] = (seed >>> 8) & 0xff
      if (i + 2 < raw.length) raw[i + 2] = (seed >>> 16) & 0xff
      if (i + 3 < raw.length) raw[i + 3] = (seed >>> 24) & 0xff
    }
    const oversizedPngB64 = (
      await sharp(raw, { raw: { width: 1600, height: 1600, channels: 3 } })
        .png({ compressionLevel: 1 })
        .toBuffer()
    ).toString('base64')
    expect(oversizedPngB64.length).toBeGreaterThan(5 * 1024 * 1024)

    const service = createService()
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'radeon-cloud', providerSettings: {}, modelId: 'radeon-vision' },
      credentialReceipt: { attribution: 'matched', id: 'key-r', masked: 'sk-r****rrrr' },
      provider: {
        id: 'radeon-cloud',
        presetProviderId: 'radeon-cloud',
        name: 'Radeon Cloud',
        reportsActualCost: false
      },
      model: {
        id: 'radeon-cloud::radeon-vision',
        name: 'Radeon Vision',
        capabilities: ['vision'],
        inputModalities: ['text', 'image']
      },
      tools: undefined,
      plugins: [],
      system: undefined,
      options: {},
      hookParts: [],
      assistant: undefined,
      nativeFileSupport: { image: true, pdf: false, audio: false, video: false }
    })

    await service.generateText({
      uniqueModelId: 'radeon-cloud::radeon-vision',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this screenshot' },
            { type: 'image', image: oversizedPngB64, mediaType: 'image/png' }
          ]
        }
      ]
    } as never)

    const agentParams = mockCreateAgent.mock.calls.at(-1)?.[0]
    expect(agentParams).toBeDefined()
    const dispatchedMessages = mockAgentGenerate.mock.calls.at(-1)?.[0]?.messages as Array<{
      content: Array<{ type: string; image?: string }>
    }>
    expect(Buffer.byteLength(JSON.stringify(dispatchedMessages), 'utf8')).toBeLessThanOrEqual(5 * 1024 * 1024)
    expect(dispatchedMessages[0].content[1].image!.length).toBeLessThan(oversizedPngB64.length)
  })

  it('checks rerank models with rerank before embedding or text generation', async () => {
    const service = createService()
    const rerankSpy = vi.spyOn(service, 'rerank').mockResolvedValue({ ranking: [{ originalIndex: 0, score: 1 }] })
    const embedSpy = vi.spyOn(service, 'embedMany')
    const generateSpy = vi.spyOn(service, 'generateText')

    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-reranker',
      providerId: 'test-provider',
      apiModelId: 'test-reranker',
      name: 'Test Reranker',
      capabilities: [MODEL_CAPABILITY.RERANK, MODEL_CAPABILITY.EMBEDDING],
      supportsStreaming: false,
      isEnabled: true,
      isHidden: false
    })

    await service.checkModel({
      uniqueModelId: 'test-provider::test-reranker'
    })

    expect(rerankSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'test',
        documents: ['test'],
        topN: 1
      })
    )
    expect(embedSpy).not.toHaveBeenCalled()
    expect(generateSpy).not.toHaveBeenCalled()
  })

  it('checks NewAPI chat models advertised with embeddings through text generation', async () => {
    const provider = makeProvider({
      id: 'new-api',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://new-api.example.com/v1' },
        [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]: { baseUrl: 'https://new-api.example.com/v1' }
      }
    })
    // Listing runs on the provider fetch (`customFetch` → Electron `net.fetch`), which the
    // module mock above stubs — feed it the `/models` payload directly.
    const { customFetch } = await import('../utils/customFetch')
    vi.mocked(customFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'deepseek-v4-flash',
              supported_endpoint_types: ['embeddings', 'openai']
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    try {
      const {
        models: [listedModel]
      } = await listModelsFromProviderActual(provider)
      expect(listedModel).toMatchObject({
        apiModelId: 'deepseek-v4-flash',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_EMBEDDINGS],
        capabilities: []
      })
      expect(isGatewayRoutableModel(listedModel as Model)).toBe(true)

      const service = createService()
      const embedSpy = vi.spyOn(service, 'embedMany').mockResolvedValue({ embeddings: [[1]] })
      const generateSpy = vi
        .spyOn(service as unknown as AiServicePrivate, 'generateTextWithMode')
        .mockResolvedValue({ text: 'ok', finishReason: 'stop' })
      mockModelGetByKey.mockReturnValue({
        ...listedModel,
        capabilities: [MODEL_CAPABILITY.EMBEDDING]
      })

      await service.checkModel({ uniqueModelId: 'new-api::deepseek-v4-flash' })

      expect(embedSpy).not.toHaveBeenCalled()
      expect(generateSpy).toHaveBeenCalledWith(expect.objectContaining({ system: 'test', prompt: 'hi' }), [], 'stream')
    } finally {
      vi.mocked(customFetch).mockReset()
    }
  })

  it.each([
    { preset: false, supportsStreaming: false },
    { preset: false, supportsStreaming: true },
    { preset: true, supportsStreaming: false },
    { preset: true, supportsStreaming: true }
  ])('uses a compatible reasoning setting for a chat probe (%j)', async ({ preset, supportsStreaming }) => {
    const service = createService()
    const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const provider = makeProvider({
      id: 'self-hosted',
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { baseUrl: 'https://provider.test/v1' } },
      ...(preset && { presetProviderId: 'openai' })
    })
    mockProviderGetByProviderId.mockReturnValueOnce(provider)
    mockIsRegistryProvider.mockImplementationOnce((id) => id === 'openai')
    const uniqueModelId = createUniqueModelId(provider.id, 'qwen3.8-27b')
    mockModelGetByKey.mockReturnValueOnce(
      makeModel({
        id: uniqueModelId,
        providerId: provider.id,
        apiModelId: 'qwen3.8-27b',
        supportsStreaming,
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: { selectableEfforts: ['none', 'low', 'medium', 'xhigh'] }
      })
    )
    const runProbe = async ({ reasoningEffort }: Parameters<typeof service.generateText>[0]) => {
      if (!preset && reasoningEffort === 'none') throw new Error('Unexpected reasoning effort none')
      expect(reasoningEffort).toBe(preset ? 'none' : undefined)
      return { text: 'ok', finishReason: 'stop' } as const
    }
    if (supportsStreaming) {
      vi.spyOn(service as unknown as AiServicePrivate, 'generateTextWithMode').mockImplementation(runProbe)
    } else {
      vi.spyOn(service, 'generateText').mockImplementation(runProbe)
    }

    await expect(service.checkModel({ uniqueModelId })).resolves.toEqual({ latency: expect.any(Number) })
  })

  it('passes the selected API key override into text health checks', async () => {
    const service = createService()
    const generateSpy = vi
      .spyOn(service as unknown as AiServicePrivate, 'generateTextWithMode')
      .mockResolvedValue({ text: 'ok', finishReason: 'stop' })
    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-model',
      providerId: 'test-provider',
      apiModelId: 'test-model',
      name: 'Test Model',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    await service.checkModel({
      uniqueModelId: 'test-provider::test-model',
      apiKeyOverride: 'sk-selected'
    })

    expect(generateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKeyOverride: 'sk-selected',
        system: 'test',
        prompt: 'hi'
      }),
      [],
      'stream'
    )
  })

  it.each([true, false])('completes the supported wire protocol (supportsStreaming=%s)', async (supportsStreaming) => {
    const service = createService()
    const model = makeModel({ supportsStreaming })
    mockModelGetByKey.mockReturnValue(model)
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string)
      expect(body.stream === true).toBe(supportsStreaming)
      expect(body.model).toBe('gpt-4')
      return new Response(
        supportsStreaming
          ? 'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          : '{"choices":[{"index":0,"message":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}'
      )
    })
    const sdkModel = createOpenAICompatible({ name: 'probe', baseURL: 'https://probe.invalid/v1', fetch }).chatModel(
      'gpt-4'
    )
    vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'gpt-4' },
      credentialReceipt: { attribution: 'unknown' },
      provider: makeProvider(),
      model,
      tools: undefined,
      plugins: [],
      system: 'test',
      options: { maxRetries: 0 },
      hookParts: [],
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false }
    })
    mockCreateAgent.mockResolvedValue({
      generate: (options: Parameters<typeof generateText>[0]) => generateText({ ...options, model: sdkModel }),
      stream: (options: Parameters<typeof streamText>[0]) =>
        streamText({ ...options, model: sdkModel, onError: () => {} })
    })
    await expect(service.checkModel({ uniqueModelId: model.id, requestOptions: { maxRetries: 0 } })).resolves.toEqual({
      latency: expect.any(Number)
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('aborts the streaming probe at the total deadline', async () => {
    vi.useFakeTimers()
    try {
      const service = createService()
      let probeSignal: AbortSignal | undefined
      vi.spyOn(service as unknown as AiServicePrivate, 'generateTextWithMode').mockImplementation((input) => {
        probeSignal = (input as { requestOptions: { signal: AbortSignal } }).requestOptions.signal
        return new Promise((_, reject) =>
          probeSignal!.addEventListener('abort', () => reject(probeSignal!.reason), { once: true })
        )
      })
      const result = expect(service.checkModel({ uniqueModelId: 'test-provider::test-model' })).rejects.toThrow(
        'Check model timeout'
      )
      await vi.advanceTimersByTimeAsync(15000)
      await result
      expect(probeSignal?.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes the probe transport after a streaming failure', async () => {
    const service = createService()
    let probeSignal: AbortSignal | undefined
    const error = new Error('upstream stream error')
    vi.spyOn(service as unknown as AiServicePrivate, 'generateTextWithMode').mockImplementation((input) => {
      probeSignal = (input as { requestOptions: { signal: AbortSignal } }).requestOptions.signal
      return Promise.reject(error)
    })
    await expect(service.checkModel({ uniqueModelId: 'test-provider::test-model' })).rejects.toBe(error)
    expect(probeSignal?.aborted).toBe(true)
  })

  it('checks embedding models with the normal embedding path', async () => {
    const service = createService()
    const embedSpy = vi.spyOn(service, 'embedMany').mockResolvedValue({ embeddings: [[1]] })
    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-embedding',
      providerId: 'test-provider',
      apiModelId: 'test-embedding',
      name: 'Test Embedding',
      capabilities: [MODEL_CAPABILITY.EMBEDDING],
      supportsStreaming: false,
      isEnabled: true,
      isHidden: false
    })

    await service.checkModel({
      uniqueModelId: 'test-provider::test-embedding'
    })

    expect(embedSpy).toHaveBeenCalledWith(expect.objectContaining({ values: ['test'] }))
  })

  it('checks image-only models through the image endpoint, not chat', async () => {
    const service = createService()
    const imageSpy = vi.spyOn(service, 'generateImage').mockResolvedValue({ files: [] })
    const generateSpy = vi.spyOn(service, 'generateText').mockResolvedValue({ text: 'ok', finishReason: 'stop' })
    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-image',
      providerId: 'test-provider',
      apiModelId: 'test-image',
      name: 'Test Image',
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
      supportsStreaming: false,
      isEnabled: true,
      isHidden: false
    })

    await service.checkModel({ uniqueModelId: 'test-provider::test-image' })

    expect(imageSpy).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.any(String) }))
    expect(imageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ requestOptions: expect.objectContaining({ maxRetries: 0 }) })
    )
    expect(generateSpy).not.toHaveBeenCalled()
  })

  it('checks chat models that can also generate images through text generation', async () => {
    const service = createService()
    const imageSpy = vi.spyOn(service, 'generateImage').mockResolvedValue({ files: [] })
    const generateSpy = vi
      .spyOn(service as unknown as AiServicePrivate, 'generateTextWithMode')
      .mockResolvedValue({ text: 'ok', finishReason: 'stop' })
    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-multimodal',
      providerId: 'test-provider',
      apiModelId: 'test-multimodal',
      name: 'Test Multimodal',
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    await service.checkModel({ uniqueModelId: 'test-provider::test-multimodal' })

    expect(generateSpy).toHaveBeenCalled()
    expect(imageSpy).not.toHaveBeenCalled()
  })

  // Edit-only image models (qwen-image-edit / wan2.5-i2i / qwen-mt-image …) serve no
  // `generate` mode — the bare default leaves the job path without a transport
  // descriptor and the check failed before any provider request.
  it('probes edit-only image models with their declared mode, an inline input image, and materialized param defaults', async () => {
    const service = createService()
    const imageSpy = vi.spyOn(service, 'generateImage').mockResolvedValue({ files: [] })
    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-edit-image',
      providerId: 'test-provider',
      apiModelId: 'test-edit-image',
      name: 'Test Edit Image',
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      supportsStreaming: false,
      isEnabled: true,
      isHidden: false
    })
    // Defaults must be materialized main-side: qwen-mt-image's source/target langs and
    // wanx2.1-imageedit's function are REQUIRED vendor params the transport omits
    // when the bag is empty, so a bare `paramValues: {}` probe still fails server-side.
    mockGetImageGenerationSupport.mockReturnValueOnce({
      modes: {
        edit: {
          supports: {
            addWatermark: { default: false, type: 'switch' },
            sourceLang: { default: 'auto', options: ['auto', 'en'], type: 'enum' },
            targetLang: { default: 'en', options: ['en', 'zh'], type: 'enum' }
          },
          vendorTransport: { endpoint: '/api/v1/services/aigc/image2image/image-synthesis' }
        }
      }
    })

    await service.checkModel({ uniqueModelId: 'test-provider::test-edit-image' })

    expect(mockGetImageGenerationSupport).toHaveBeenCalledWith('test-provider', 'test-edit-image')
    expect(imageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'edit',
        inputImages: [expect.stringContaining('data:image/png;base64,')],
        paramValues: { addWatermark: false, sourceLang: 'auto', targetLang: 'en' }
      })
    )
  })

  // Transport models route their job through a handler that re-selects a serving
  // key, dropping the health check's apiKeyOverride — the probe could run with a
  // different rotated credential than the one being reported. The check probes
  // inline instead, resolving the config WITH the caller's key.
  it('probes transport image models inline with the caller API-key override', async () => {
    const service = createService()
    mockProviderGetByProviderId.mockReturnValueOnce(makeProvider({ id: 'ppio', name: 'PPIO' }))
    mockModelGetByKey.mockReturnValue({
      id: 'ppio::qwen-image-edit',
      providerId: 'ppio',
      apiModelId: 'qwen-image-edit',
      name: 'Qwen Image Edit',
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      supportsStreaming: false,
      isEnabled: true,
      isHidden: false
    })
    mockGetImageGenerationSupport.mockReturnValueOnce({
      modes: {
        edit: {
          supports: { sourceLang: { default: 'auto', options: ['auto', 'en'], type: 'enum' } },
          vendorTransport: { endpoint: '/api/v1/services/aigc/multimodal-generation/generation', isSync: true }
        }
      }
    })
    const submit = vi.fn().mockResolvedValue({ imageUrls: ['https://example.test/img.png'] })
    mockResolveImageTransport.mockReturnValueOnce({ submit })

    await service.checkModel({
      uniqueModelId: 'ppio::qwen-image-edit',
      apiKeyOverride: 'sk-selected'
    })

    expect(mockProviderResolveApiKey).toHaveBeenCalledWith('ppio', 'sk-selected')
    expect(mockResolveImageTransport).toHaveBeenCalledWith('ppio', 'qwen-image-edit', expect.anything())
    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'qwen-image-edit',
        modelDescriptor: {
          id: 'qwen-image-edit',
          endpoint: '/api/v1/services/aigc/multimodal-generation/generation',
          isSync: true,
          mode: 'edit'
        },
        providerParams: { sourceLang: 'auto' },
        files: [{ type: 'file', mediaType: 'image/png', data: expect.any(String) }]
      })
    )
  })

  it('uses the image endpoint consistently for DashScope probes despite a saved Responses default', async () => {
    const service = createService()
    mockProviderGetByProviderId.mockReturnValueOnce(
      makeProvider({
        id: 'dashscope',
        presetProviderId: 'dashscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://dashscope.aliyuncs.com' },
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://responses.example/v1' }
        }
      })
    )
    mockModelGetByKey.mockReturnValue(
      makeModel({
        id: 'dashscope::qwen-image-3.0',
        providerId: 'dashscope',
        apiModelId: 'qwen-image-3.0',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_RESPONSES]
      })
    )
    const submit = vi.fn().mockResolvedValue({ imageUrls: ['https://example.test/image.png'] })
    mockResolveImageTransport.mockReturnValueOnce({ submit })
    await service.checkModel({ uniqueModelId: 'dashscope::qwen-image-3.0', apiKeyOverride: 'sk-selected' })
    expect(mockResolveImageTransport).toHaveBeenCalledWith('dashscope', 'qwen-image-3.0', expect.anything())
    expect(mockProviderResolveApiKey).toHaveBeenCalledWith('dashscope', 'sk-selected')
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('cancels the job an image probe queued', async () => {
    const service = createService()
    mockProviderGetByProviderId.mockReturnValueOnce(makeProvider({ id: 'ppio', name: 'PPIO' }))
    mockModelGetByKey.mockReturnValue({
      id: 'ppio::qwen-image-edit',
      providerId: 'ppio',
      apiModelId: 'qwen-image-edit',
      name: 'Qwen Image Edit',
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      supportsStreaming: false,
      isEnabled: true,
      isHidden: false
    })
    mockGetImageGenerationSupport.mockReturnValueOnce({
      modes: {
        edit: {
          supports: { sourceLang: { default: 'auto', options: ['auto', 'en'], type: 'enum' } },
          vendorTransport: { endpoint: '/api/v1/services/aigc/multimodal-generation/generation', isSync: false }
        }
      }
    })
    const cancel = vi.fn().mockResolvedValue(undefined)
    const submit = vi.fn().mockResolvedValue({ taskId: 'queued-1' })
    mockResolveImageTransport.mockReturnValueOnce({ submit, cancel })

    await service.checkModel({
      uniqueModelId: 'ppio::qwen-image-edit',
      apiKeyOverride: 'sk-selected'
    })

    expect(submit).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledWith('queued-1')
  })

  it('keeps generate-capable image probes mode-less', async () => {
    const service = createService()
    const imageSpy = vi.spyOn(service, 'generateImage').mockResolvedValue({ files: [] })
    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-image',
      providerId: 'test-provider',
      apiModelId: 'test-image',
      name: 'Test Image',
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
      supportsStreaming: false,
      isEnabled: true,
      isHidden: false
    })
    mockGetImageGenerationSupport.mockReturnValueOnce({
      modes: {
        generate: {
          supports: { numImages: { default: 1, max: 4, min: 1, type: 'range' } },
          vendorTransport: { endpoint: '/v1/images/generations' }
        }
      }
    })

    await service.checkModel({ uniqueModelId: 'test-provider::test-image' })

    expect(imageSpy).toHaveBeenCalledWith(expect.not.objectContaining({ mode: expect.anything() }))
    expect(imageSpy).toHaveBeenCalledWith(expect.not.objectContaining({ inputImages: expect.anything() }))
    // Generate-capable models still materialize their generate-mode defaults.
    expect(imageSpy).toHaveBeenCalledWith(expect.objectContaining({ paramValues: { numImages: 1 } }))
  })

  it('fails rerank health checks when the probe returns an empty ranking', async () => {
    const service = createService()
    vi.spyOn(service, 'rerank').mockResolvedValue({ ranking: [] })

    mockModelGetByKey.mockReturnValue({
      id: 'test-provider::test-reranker',
      providerId: 'test-provider',
      apiModelId: 'test-reranker',
      name: 'Test Reranker',
      capabilities: [MODEL_CAPABILITY.RERANK],
      supportsStreaming: false,
      isEnabled: true,
      isHidden: false
    })

    await expect(
      service.checkModel({
        uniqueModelId: 'test-provider::test-reranker'
      })
    ).rejects.toThrow('Rerank health check returned empty ranking')
  })

  it.each([false, true])('uses /api/show to check Ollama when provider isEnabled=%s', async (isEnabled) => {
    mockProviderResolveApiKey.mockReturnValueOnce({ value: '', apiKeySelection: { attribution: 'unknown' } })
    const service = createService()
    const generateSpy = vi.spyOn(service, 'generateText')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }))

    mockProviderGetByProviderId.mockReturnValue({
      id: 'ollama',
      presetProviderId: 'ollama',
      name: 'Ollama',
      apiKeys: [],
      authType: 'api-key',
      reportsActualCost: false,
      settings: {},
      isEnabled,
      endpointConfigs: {
        'ollama-chat': { baseUrl: 'http://localhost:11434' }
      },
      defaultChatEndpoint: 'ollama-chat'
    })
    mockModelGetByKey.mockReturnValue({
      id: 'ollama::llama3',
      providerId: 'ollama',
      apiModelId: 'llama3',
      name: 'Llama 3',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    const result = await service.checkModel({ uniqueModelId: 'ollama::llama3' })

    expect(fetchSpy).toHaveBeenCalledWith(
      'http://localhost:11434/api/show',
      expect.objectContaining({
        method: 'POST',
        signal: expect.any(AbortSignal),
        body: JSON.stringify({ model: 'llama3' })
      })
    )
    expect(generateSpy).not.toHaveBeenCalled()
    expect(result.latency).toBeGreaterThanOrEqual(0)
  })

  it('passes apiKeyOverride into the Ollama probe', async () => {
    mockProviderResolveApiKey.mockReturnValueOnce({ value: 'sk-selected', apiKeySelection: { attribution: 'unknown' } })
    const service = createService()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }))

    mockProviderGetByProviderId.mockReturnValue({
      id: 'ollama',
      presetProviderId: 'ollama',
      name: 'Ollama',
      apiKeys: [],
      authType: 'api-key',
      reportsActualCost: false,
      settings: {},
      isEnabled: true,
      endpointConfigs: {
        'ollama-chat': { baseUrl: 'http://localhost:11434' }
      },
      defaultChatEndpoint: 'ollama-chat'
    })
    mockModelGetByKey.mockReturnValue({
      id: 'ollama::llama3',
      providerId: 'ollama',
      apiModelId: 'llama3',
      name: 'Llama 3',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    await service.checkModel({
      uniqueModelId: 'ollama::llama3',
      apiKeyOverride: 'sk-selected'
    })

    expect(mockProviderResolveApiKey).toHaveBeenCalledWith('ollama', 'sk-selected')
    const [url, init] = fetchSpy.mock.calls.at(-1) as [string, RequestInit]
    expect(url).toContain('/api/show')
    expect(new Headers(init.headers).get('x-api-key')).toBe('sk-selected')
  })

  it('surfaces Ollama string error from /api/show', async () => {
    mockProviderResolveApiKey.mockReturnValueOnce({ value: '', apiKeySelection: { attribution: 'unknown' } })
    const service = createService()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'model "nope" not found' }), { status: 404 })
    )

    mockProviderGetByProviderId.mockReturnValue({
      id: 'ollama',
      presetProviderId: 'ollama',
      name: 'Ollama',
      apiKeys: [],
      authType: 'api-key',
      reportsActualCost: false,
      settings: {},
      isEnabled: true,
      endpointConfigs: {
        'ollama-chat': { baseUrl: 'http://localhost:11434' }
      },
      defaultChatEndpoint: 'ollama-chat'
    })
    mockModelGetByKey.mockReturnValue({
      id: 'ollama::nope',
      providerId: 'ollama',
      apiModelId: 'nope',
      name: 'Nope',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    await expect(service.checkModel({ uniqueModelId: 'ollama::nope' })).rejects.toThrow('model "nope" not found')
  })

  describe('checkModel — OpenRouter rerank', () => {
    let service: InstanceType<typeof AiService>
    let fetchMock: ReturnType<typeof vi.mocked<typeof CustomFetchModule.customFetch>>
    const uniqueModelId = 'openrouter::cohere/rerank-4-pro'
    const apiKey = 'openrouter-health-check-key'

    beforeEach(async () => {
      // Keep the existing service/HTTP harness, but load AiService against real ai-core.
      vi.doUnmock('@cherrystudio/ai-core')
      vi.resetModules()
      const { AiService: RealAiService } = await import('../AiService')
      const { BaseService: RealBaseService } = await import('@main/core/lifecycle/BaseService')
      RealBaseService.resetInstances()
      service = new (RealAiService as any)()
      const { customFetch } = await import('../utils/customFetch')
      fetchMock = vi.mocked(customFetch)
      fetchMock.mockReset()
      fetchMock.mockResolvedValue(Response.json({ results: [{ index: 0, relevance_score: 0.91 }] }))
      mockApplicationGet.mockImplementation(
        (name: keyof typeof defaultServiceInstances) => defaultServiceInstances[name]
      )
      mockProviderGetByProviderId.mockReturnValue(
        makeProvider({
          id: 'openrouter',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
              adapterFamily: 'openrouter',
              baseUrl: 'https://openrouter.ai/api/v1/'
            }
          }
        })
      )
      mockModelGetByKey.mockReturnValue(
        makeModel({
          id: uniqueModelId,
          providerId: 'openrouter',
          apiModelId: 'cohere/rerank-4-pro',
          name: 'Cohere Rerank 4 Pro',
          capabilities: [MODEL_CAPABILITY.RERANK]
        })
      )
      mockProviderResolveApiKey.mockReturnValue({ value: apiKey, apiKeySelection: { attribution: 'unknown' } })
    })

    afterEach(() => fetchMock.mockReset())

    it('reranks through the OpenRouter provider factory', async () => {
      const result = await service.checkModel({ uniqueModelId })

      expect(result.latency).toEqual(expect.any(Number))
      expect(result.latency).toBeGreaterThanOrEqual(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]
      expect(String(url)).toBe('https://openrouter.ai/api/v1/rerank')
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toEqual({
        model: 'cohere/rerank-4-pro',
        query: 'test',
        documents: ['test'],
        top_n: 1
      })
      expect(new Headers(init?.headers).get('Authorization') === `Bearer ${apiKey}`).toBe(true)
    })

    it('surfaces an empty ranking from the real path', async () => {
      fetchMock.mockResolvedValue(Response.json({ results: [] }))

      await expect(service.checkModel({ uniqueModelId })).rejects.toThrow('Rerank health check returned empty ranking')
    })

    it('normalizes a proxy base URL with a trailing slash', async () => {
      mockProviderGetByProviderId.mockReturnValue(
        makeProvider({
          id: 'openrouter',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
              adapterFamily: 'openrouter',
              baseUrl: 'http://127.0.0.1:11435/openrouter/api/v1/'
            }
          }
        })
      )

      await expect(service.checkModel({ uniqueModelId })).resolves.toEqual({ latency: expect.any(Number) })

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:11435/openrouter/api/v1/rerank')
    })
  })
})

describe('imageInputEntryParams', () => {
  it('maps a base64 data URL to a base64 entry', () => {
    expect(imageInputEntryParams('data:image/png;base64,AAAA')).toEqual({
      source: 'base64',
      data: 'data:image/png;base64,AAAA',
      cleanupPolicy: 'delete_when_unreferenced'
    })
  })

  it('maps an http(s) URL to a url entry (preserves the inputImages URL contract)', () => {
    expect(imageInputEntryParams('https://cdn.example.com/in.png')).toEqual({
      source: 'url',
      url: 'https://cdn.example.com/in.png',
      cleanupPolicy: 'delete_when_unreferenced'
    })
  })
})

describe('AiService.generateImage — custom async transport (job path)', () => {
  beforeEach(() => {
    mockAddFileRefsTx.mockReset()
  })

  // Force the job branch by resolving to a custom-transport provider id; real
  // hasImageTransport('ppio', …) routes through generateImageViaJob before
  // buildAgentParamsFor can select and rotate a serving key.
  function stubResolution(service: InstanceType<typeof AiService>) {
    mockProviderGetByProviderId.mockReturnValue({ id: 'ppio' })
    mockModelGetByKey.mockReturnValue({
      id: 'ppio::qwen-image',
      providerId: 'ppio',
      apiModelId: 'qwen-image'
    })
    mockAssistantGetById.mockReturnValue({
      id: 'assistant-1',
      name: 'Image Assistant',
      emoji: '🎨'
    })
    return vi
      .spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor')
      .mockRejectedValue(new Error('job path must not select a serving key before execution'))
  }

  it('forwards the vendor knobs to the transport via providerParams (camelCase)', async () => {
    // Regression guard: negativePrompt / numInferenceSteps / guidanceScale are NOT
    // AI SDK native options — they must reach the transport in `providerParams`
    // (the canonical camelCase vendorBag), not get dropped into `structured`.
    // The boundary tests hand-build providerParams, so only this split→transport
    // assertion catches a mis-classified native binding.
    const service = createService()
    stubResolution(service)
    const enqueue = vi.fn().mockReturnValue({
      id: 'job-1',
      snapshot: {},
      finished: Promise.resolve({ status: 'completed', output: { files: [] }, error: null })
    })
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'FileManager') return { createInternalEntry: vi.fn(), permanentDelete: vi.fn() }
      if (name === 'JobManager') return { enqueue, enqueueTx: (...a: any[]) => enqueue(...a.slice(1)), cancel: vi.fn() }
      if (name === 'DbService')
        return { withWriteTx: (fn: any) => fn({ insert: () => ({ values: () => ({ run: vi.fn() }) }) }) }
      return undefined
    })

    await service.generateImage({
      uniqueModelId: 'ppio::qwen-image',
      cleanupPolicy: 'delete_when_unreferenced',
      prompt: 'a cat',
      paramValues: {
        numImages: 1,
        size: '1024x1024',
        seed: 9,
        negativePrompt: 'blurry',
        numInferenceSteps: 30,
        guidanceScale: 4.5,
        promptExtend: true
      },
      requestOptions: { signal: new AbortController().signal }
    })

    expect(enqueue).toHaveBeenCalledWith(
      'image-generation.generate',
      expect.objectContaining({
        n: 1,
        size: '1024x1024',
        seed: 9,
        // native n/size/seed travel as payload fields; the knobs ride the bag
        providerParams: { negativePrompt: 'blurry', numInferenceSteps: 30, guidanceScale: 4.5, promptExtend: true }
      })
    )
  })

  it('derives modelDescriptor { id, endpoint, isSync, mode } from the registry vendorTransport (non-default mode)', async () => {
    // Async PPIO/DashScope jobs resume against the endpoint / response-family carried
    // in the payload; guard that a non-default mode routes through ITS OWN
    // vendorTransport and the derived descriptor reaches the enqueued job. Without
    // this, a restart-resume (or an edit-mode job) would hit the wrong endpoint.
    const service = createService()
    stubResolution(service)
    mockGetImageGenerationSupport.mockReturnValueOnce({
      modes: {
        edit: { vendorTransport: { endpoint: '/v1/models/qianfan/qwen-image-edit/predictions', isSync: false } }
      }
    })
    const enqueue = vi.fn().mockReturnValue({
      id: 'job-1',
      snapshot: {},
      finished: Promise.resolve({ status: 'completed', output: { files: [] }, error: null })
    })
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'FileManager') return { createInternalEntry: vi.fn(), permanentDelete: vi.fn() }
      if (name === 'JobManager') return { enqueue, enqueueTx: (...a: any[]) => enqueue(...a.slice(1)), cancel: vi.fn() }
      if (name === 'DbService')
        return { withWriteTx: (fn: any) => fn({ insert: () => ({ values: () => ({ run: vi.fn() }) }) }) }
      return undefined
    })

    await service.generateImage({
      uniqueModelId: 'ppio::qwen-image',
      cleanupPolicy: 'delete_when_unreferenced',
      prompt: 'a cat',
      mode: 'edit',
      paramValues: {},
      requestOptions: { signal: new AbortController().signal }
    })

    // The descriptor is derived from the registry (main-hosted), keyed by the
    // resolved mode — NOT laundered through paramValues.
    expect(mockGetImageGenerationSupport).toHaveBeenCalledWith('ppio', 'qwen-image')
    expect(enqueue).toHaveBeenCalledWith(
      'image-generation.generate',
      expect.objectContaining({
        modelDescriptor: {
          id: 'qwen-image',
          endpoint: '/v1/models/qianfan/qwen-image-edit/predictions',
          isSync: false,
          mode: 'edit'
        }
      })
    )
  })

  it('maps a failed job snapshot to a thrown error', async () => {
    const service = createService()
    stubResolution(service)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'FileManager')
        return { createInternalEntry: vi.fn(), permanentDelete: vi.fn().mockResolvedValue(undefined) }
      if (name === 'JobManager') {
        return {
          enqueueTx: () => ({
            id: 'job-1',
            snapshot: {},
            finished: Promise.resolve({ status: 'failed', output: null, error: { message: 'vendor exploded' } })
          }),
          cancel: vi.fn()
        }
      }
      if (name === 'DbService')
        return { withWriteTx: (fn: any) => fn({ insert: () => ({ values: () => ({ run: vi.fn() }) }) }) }
      return undefined
    })

    await expect(
      service.generateImage({
        uniqueModelId: 'ppio::qwen-image',
        prompt: 'a cat',
        paramValues: {},
        cleanupPolicy: 'delete_when_unreferenced'
      })
    ).rejects.toThrow('vendor exploded')
  })

  it('cancels the job and throws AbortError when the request is aborted', async () => {
    const service = createService()
    stubResolution(service)
    const controller = new AbortController()
    controller.abort()
    const cancel = vi.fn().mockResolvedValue({ outcome: 'cancelled' })
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'FileManager')
        return { createInternalEntry: vi.fn(), permanentDelete: vi.fn().mockResolvedValue(undefined) }
      if (name === 'JobManager') {
        return {
          enqueueTx: () => ({
            id: 'job-1',
            snapshot: {},
            finished: Promise.resolve({ status: 'cancelled', output: null, error: null })
          }),
          cancel
        }
      }
      if (name === 'DbService')
        return { withWriteTx: (fn: any) => fn({ insert: () => ({ values: () => ({ run: vi.fn() }) }) }) }
      return undefined
    })

    await expect(
      service.generateImage({
        uniqueModelId: 'ppio::qwen-image',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'a cat',
        paramValues: {},
        requestOptions: { signal: controller.signal }
      })
    ).rejects.toThrow(/abort/i)
    expect(cancel).toHaveBeenCalledWith('job-1', expect.any(String))
  })

  it('enqueues the job, returns its output files, and classifies the temp input copy for GC reclaim', async () => {
    const service = createService()
    stubResolution(service)

    // Distinct ids per create so the input and mask rows are told apart below.
    const createInternalEntry = vi.fn().mockResolvedValueOnce({ id: 'in-1' }).mockResolvedValueOnce({ id: 'mask-1' })
    const outputFiles = [{ id: 'out-1', origin: 'internal', ext: 'png', name: 'img', size: 3, createdAt: 0 }]
    const enqueue = vi.fn().mockReturnValue({
      id: 'job-1',
      snapshot: {},
      finished: Promise.resolve({ status: 'completed', output: { files: outputFiles }, error: null })
    })
    const tx = {}
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'FileManager') return { createInternalEntry }
      if (name === 'JobManager') return { enqueue, enqueueTx: (...a: any[]) => enqueue(...a.slice(1)), cancel: vi.fn() }
      if (name === 'DbService') return { withWriteTx: (fn: any) => fn(tx) }
      return undefined
    })

    const result = await service.generateImage({
      uniqueModelId: 'ppio::qwen-image',
      // Carries the assistant so the payload's `source` snapshot resolves — the
      // job path must still attribute usage to its caller.
      assistantId: 'assistant-1',
      prompt: 'a cat',
      paramValues: {},
      inputImages: ['data:image/png;base64,AAAA'],
      mask: 'data:image/png;base64,BBBB',
      cleanupPolicy: 'delete_when_unreferenced',
      requestOptions: { signal: new AbortController().signal }
    })

    expect(enqueue).toHaveBeenCalledWith(
      'image-generation.generate',
      expect.objectContaining({
        uniqueModelId: 'ppio::qwen-image',
        prompt: 'a cat',
        inputFileIds: ['in-1'],
        maskFileId: 'mask-1',
        source: { type: 'assistant', id: 'assistant-1', name: 'Image Assistant', icon: '🎨' }
      })
    )
    expect(result).toEqual({ files: outputFiles })
    // No FileManager ref holds the temp input copy — it must be classified
    // 'delete_when_unreferenced' so the cleanup pass reclaims it instead of
    // relying on an ad-hoc delete.
    expect(createInternalEntry).toHaveBeenCalledWith(
      expect.objectContaining({ cleanupPolicy: 'delete_when_unreferenced' })
    )
    // AiService owns the image job's scratch-input resource semantics. It uses
    // the handle id returned by enqueueTx and writes both roles through
    // JobService in the exact same transaction.
    expect(mockAddFileRefsTx).toHaveBeenCalledWith(tx, [
      { fileEntryId: 'in-1', sourceId: 'job-1', role: 'input' },
      { fileEntryId: 'mask-1', sourceId: 'job-1', role: 'mask' }
    ])
  })

  it('never stamps the caller output policy on the temp input / mask copies', async () => {
    // Regression: the builtin chat tool sends cleanupPolicy 'manual' for its *outputs*
    // (they carry no ref yet — #17169). That must not reach the job's input/mask scratch
    // copies: a zero-ref 'manual' entry is skipped by findCleanupCandidates and only
    // reported (never deleted) by the orphan sweep, so pruning the job row would strand
    // one copy per generation forever.
    const service = createService()
    stubResolution(service)

    const createInternalEntry = vi.fn().mockResolvedValue({ id: 'in-1' })
    const enqueue = vi.fn().mockReturnValue({
      id: 'job-1',
      snapshot: {},
      finished: Promise.resolve({ status: 'completed', output: { files: [] }, error: null })
    })
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'FileManager') return { createInternalEntry }
      if (name === 'JobManager') return { enqueue, enqueueTx: (...a: any[]) => enqueue(...a.slice(1)), cancel: vi.fn() }
      if (name === 'DbService')
        return { withWriteTx: (fn: any) => fn({ insert: () => ({ values: () => ({ run: vi.fn() }) }) }) }
      return undefined
    })

    await service.generateImage({
      uniqueModelId: 'ppio::qwen-image',
      prompt: 'edit',
      paramValues: {},
      inputImages: ['data:image/png;base64,AAAA'],
      mask: 'data:image/png;base64,BBBB',
      cleanupPolicy: 'manual'
    })

    // Both scratch copies (input + mask) stay reclaimable once the job row is pruned.
    expect(createInternalEntry).toHaveBeenCalledTimes(2)
    for (const [params] of createInternalEntry.mock.calls) {
      expect(params).toMatchObject({ cleanupPolicy: 'delete_when_unreferenced' })
    }
    // The caller's policy still governs the outputs the handler persists.
    expect(enqueue).toHaveBeenCalledWith(
      'image-generation.generate',
      expect.objectContaining({ cleanupPolicy: 'manual' })
    )
  })

  it('cleans up already-created temp input entries when setup fails before enqueue', async () => {
    const service = createService()
    stubResolution(service)
    const permanentDelete = vi.fn().mockResolvedValue(undefined)
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'FileManager') {
        return { createInternalEntry: vi.fn().mockResolvedValue({ id: 'in-1' }), permanentDelete }
      }
      // enqueueTx fails after the temp input entry was already created → the entry is in
      // no payload, so generateImageViaJob's setup catch must delete it.
      if (name === 'JobManager')
        return {
          enqueueTx: () => {
            throw new Error('enqueue boom')
          },
          cancel: vi.fn()
        }
      if (name === 'DbService')
        return { withWriteTx: (fn: any) => fn({ insert: () => ({ values: () => ({ run: vi.fn() }) }) }) }
      return undefined
    })

    await expect(
      service.generateImage({
        uniqueModelId: 'ppio::qwen-image',
        cleanupPolicy: 'delete_when_unreferenced',
        prompt: 'edit',
        paramValues: {},
        inputImages: ['data:image/png;base64,AAAA']
      }),
      expect.anything()
    ).rejects.toThrow('enqueue boom')
    expect(permanentDelete).toHaveBeenCalledWith('in-1')
  })

  it('reclaims the temp inputs when registering the job refs fails', async () => {
    const service = createService()
    stubResolution(service)
    const permanentDelete = vi.fn().mockResolvedValue(undefined)
    const enqueueTx = vi.fn().mockReturnValue({
      id: 'job-1',
      snapshot: {},
      finished: new Promise(() => {})
    })
    mockAddFileRefsTx.mockImplementationOnce(() => {
      throw new Error('ref insert boom')
    })
    // AiService composes the ref write with enqueueTx inside withWriteTx. If
    // the resource-owner write fails, the transaction throws and the setup
    // catch must reclaim the scratch copy created before the transaction.
    mockApplicationGet.mockImplementation((name: string) => {
      if (name === 'FileManager')
        return { createInternalEntry: vi.fn().mockResolvedValue({ id: 'in-1' }), permanentDelete }
      if (name === 'JobManager') return { enqueueTx, cancel: vi.fn() }
      if (name === 'DbService') return { withWriteTx: (fn: any) => fn({}) }
      return undefined
    })

    await expect(
      service.generateImage({
        uniqueModelId: 'ppio::qwen-image',
        prompt: 'edit',
        paramValues: {},
        inputImages: ['data:image/png;base64,AAAA'],
        cleanupPolicy: 'delete_when_unreferenced'
      })
    ).rejects.toThrow('ref insert boom')
    expect(permanentDelete).toHaveBeenCalledWith('in-1')
  })
})

describe('mergeProviderModelsWithRegistry', () => {
  it.each(['vendor/fast', ' FAST '])('supplements only missing models when the API excludes %s', (excluded) => {
    const fast = makeModel({ apiModelId: 'vendor/fast' })
    const turbo = makeModel({ apiModelId: 'vendor/turbo' })
    const control = { apiModelId: 'control' }

    expect(mergeProviderModelsWithRegistry([control], [fast, turbo], [excluded])).toEqual([control, turbo])
  })

  it.each(['vendor/fast', 'fast'])('keeps %s when a different publisher excludes other/fast', (apiModelId) => {
    const model = makeModel({ apiModelId })
    expect(mergeProviderModelsWithRegistry([], [model], ['other/fast'])).toEqual([model])
  })

  it('keeps a registry route alongside a live model with the same last segment', () => {
    const live = { apiModelId: 'accounts/fireworks/models/kimi-k2p6-fast' }
    const route = makeModel({ apiModelId: 'accounts/fireworks/routers/kimi-k2p6-fast' })
    expect(mergeProviderModelsWithRegistry([live], [route])).toEqual([live, route])
  })

  it('ignores case and surrounding whitespace when excluding a full ID', () => {
    const route = makeModel({ apiModelId: 'accounts/fireworks/routers/kimi-k2p6-fast' })
    expect(mergeProviderModelsWithRegistry([], [route], [' Accounts/Fireworks/Routers/Kimi-K2P6-Fast '])).toEqual([])
  })
})

describe('AiService.listModels', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns the shipped registry catalog for a registry-sourced provider without calling the API', async () => {
    const service = createService()
    const registryModels = [{ id: 'claude-code::haiku' }, { id: 'claude-code::sonnet' }]
    mockProviderGetByProviderId.mockReturnValue({ id: 'claude-code', modelListSource: 'registry' })
    mockListProviderRegistryModels.mockReturnValue(registryModels)

    const result = await service.listModels({ providerId: 'claude-code' })

    expect(result).toEqual({ models: registryModels })
    expect(mockListProviderRegistryModels).toHaveBeenCalledWith({
      providerId: 'claude-code',
      presetProviderId: null
    })
    expect(mockListModelsFromProvider).not.toHaveBeenCalled()
  })

  it.each([
    { id: 'openai' },
    { id: 'custom', modelListSource: 'api', supplementModelsFromRegistry: false },
    { id: 'deepseek', modelListSource: 'api' },
    { id: 'custom-deepseek', presetProviderId: 'deepseek', modelListSource: 'api' }
  ])('uses the API catalog without resurrecting registry-only models for $id', async (provider) => {
    const service = createService()
    const apiModels = ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-future'].map((apiModelId) => ({
      id: `${provider.id}::${apiModelId}`,
      apiModelId
    }))
    mockProviderGetByProviderId.mockReturnValue(provider)
    mockListModelsFromProvider.mockResolvedValue({ models: apiModels })
    mockListProviderRegistryModels.mockReturnValue(
      ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].map((apiModelId) => ({
        id: `${provider.id}::${apiModelId}`,
        apiModelId
      }))
    )

    expect(await service.listModels({ providerId: provider.id })).toEqual({ models: apiModels })

    mockListModelsFromProvider.mockResolvedValue({ models: [] })
    expect(await service.listModels({ providerId: provider.id })).toEqual({ models: [] })

    mockListModelsFromProvider.mockRejectedValue(new Error('Unauthorized'))
    await expect(service.listModels({ providerId: provider.id, throwOnError: true })).rejects.toThrow('Unauthorized')
  })

  it('keeps exclusions internal and forwards skipped files without supplementation', async () => {
    mockProviderGetByProviderId.mockReturnValue({ id: 'custom', supplementModelsFromRegistry: false })
    mockListModelsFromProvider.mockResolvedValueOnce({
      models: [],
      excludedModelIds: ['decision-only'],
      skippedModels: ['invalid.json']
    })

    expect(await createService().listModels({ providerId: 'custom' })).toStrictEqual({
      models: [],
      skippedModels: ['invalid.json']
    })
  })

  it('keeps the Fireworks Fast route unless its own ID is declared decision-only', async () => {
    const service = createService()
    const providerId = 'fireworks'
    const base = 'accounts/fireworks/models/kimi-k2p6'
    const fast = 'accounts/fireworks/routers/kimi-k2p6-fast'
    const turbo = 'accounts/fireworks/routers/kimi-k2p6-turbo'
    const other = 'accounts/another-publisher/models/kimi-k2p6-fast'
    const control = { id: 'control-text-model', output: ['text'] }
    mockProviderGetByProviderId.mockReturnValue(
      makeProvider({
        id: providerId,
        supplementModelsFromRegistry: true,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'http://127.0.0.1:8080/v1' } }
      })
    )
    mockListProviderRegistryModels.mockReturnValue([base, fast, turbo].map((apiModelId) => ({ apiModelId })))
    const { customFetch } = await import('../utils/customFetch')
    const sync = async (data: { id: string; output: string[] }[]) => {
      mockListModelsFromProvider.mockImplementationOnce(listModelsFromProviderActual)
      vi.mocked(customFetch).mockResolvedValueOnce(Response.json({ data }))
      const { models } = await service.listModels({ providerId, throwOnError: true })
      return models.map((model) => model.apiModelId)
    }

    expect(await sync([])).toEqual([base, fast, turbo])
    expect(await sync([{ id: other, output: ['decision'] }, control])).toEqual([control.id, base, fast, turbo])
    expect(await sync([{ id: fast, output: ['decision'] }, control])).toEqual([control.id, base, turbo])
  })

  it('does not restore decision-only Fireworks routers on repeated sync and accepts live text models again', async () => {
    const service = createService()
    const providerId = 'temporary-fireworks'
    const fast = 'accounts/fireworks/routers/kimi-k2p6-fast'
    const turbo = 'accounts/fireworks/routers/kimi-k2p6-turbo'
    mockProviderGetByProviderId.mockReturnValue(
      makeProvider({
        id: providerId,
        presetProviderId: 'fireworks',
        supplementModelsFromRegistry: true,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'http://127.0.0.1:8080/v1' } }
      })
    )
    mockListProviderRegistryModels.mockReturnValue([
      { apiModelId: fast, name: 'Kimi K2.6 Fast' },
      { apiModelId: turbo, name: 'Kimi K2.6 Turbo' }
    ])
    const { customFetch } = await import('../utils/customFetch')
    const sync = async (output: string) => {
      mockListModelsFromProvider.mockImplementationOnce(listModelsFromProviderActual)
      vi.mocked(customFetch).mockResolvedValueOnce(
        Response.json({
          data: [
            { id: fast, name: 'Live Fast', architecture: { output_modalities: [output] } },
            { id: 'custom-decision-only', output: ['decisions'] },
            { id: 'control-text-model', output: ['text'] }
          ]
        })
      )
      return service.listModels({ providerId, throwOnError: true })
    }

    const first = await sync('decision')
    expect(first.models.map((model) => model.apiModelId)).toEqual(['control-text-model', turbo])
    expect(Object.keys(first)).toEqual(['models'])
    expect(await sync('decision')).toStrictEqual(first)

    const text = await sync('text')
    expect(text.models.map((model) => model.apiModelId)).toEqual([fast, 'control-text-model', turbo])
    expect(text.models[0].name).toBe('Live Fast')
  })

  it('does not impose a service-level timeout on model listing', async () => {
    vi.useFakeTimers()
    const service = createService()
    const provider = { id: 'openai', modelListSource: 'api' }
    const apiModels = [{ id: 'openai::slow-model', apiModelId: 'slow-model' }]
    mockProviderGetByProviderId.mockReturnValue(provider)
    mockListModelsFromProvider.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ models: apiModels }), 31_000))
    )
    mockListProviderRegistryModels.mockReturnValue([])

    const result = expect(service.listModels({ providerId: 'openai', throwOnError: true })).resolves.toEqual({
      models: apiModels
    })

    await vi.advanceTimersByTimeAsync(31_000)
    await result
  })

  it('appends registry-only models the API never returns, deduping enrichment twins by bare id (publisher prefix)', async () => {
    const service = createService()
    const provider = { id: 'ppio', modelListSource: 'api', supplementModelsFromRegistry: true }
    // Live /models returns the chat model with a flat id.
    const apiModels = [{ id: 'ppio::qwen3-235b-a22b-thinking-2507', apiModelId: 'qwen3-235b-a22b-thinking-2507' }]
    mockProviderGetByProviderId.mockReturnValue(provider)
    mockListModelsFromProvider.mockResolvedValue({ models: apiModels })
    mockListProviderRegistryModels.mockReturnValue([
      // Same model as the API's, but registry keeps the publisher prefix → must dedup, not double-list.
      { id: 'ppio::qwen', apiModelId: 'qwen/qwen3-235b-a22b-thinking-2507', name: 'Qwen3 235B A22B Thinking' },
      // Vendor-exclusive image model the API never lists → must be appended.
      { id: 'ppio::z-image-turbo', apiModelId: 'z-image-turbo', name: 'Z-Image Turbo' }
    ])

    const { models } = await service.listModels({ providerId: 'ppio' })

    expect(models.map((m) => m.apiModelId)).toEqual(['qwen3-235b-a22b-thinking-2507', 'z-image-turbo'])
    expect(models[0]).toEqual(apiModels[0])

    mockListModelsFromProvider.mockRejectedValue(new Error('Unauthorized'))
    await expect(service.listModels({ providerId: 'ppio', throwOnError: true })).rejects.toThrow('Unauthorized')
  })

  it('aborts all in-flight one-shot requests when the service stops', async () => {
    const service = createService()
    const observedSignals: AbortSignal[] = []
    const generateSpy = vi.spyOn(service, 'generateText').mockImplementation(
      (req) =>
        new Promise((_resolve, reject) => {
          const signal = req.requestOptions?.signal
          if (signal) {
            observedSignals.push(signal)
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          }
        })
    )

    const p1 = service.runTextRequest('req-1', {
      uniqueModelId: 'openai::gpt-4o',
      conversation: { id: 'shutdown-test' },
      prompt: 'hi'
    })
    const p2 = service.runTextRequest('req-2', {
      uniqueModelId: 'openai::gpt-4o',
      conversation: { id: 'shutdown-test' },
      prompt: 'hi'
    })

    expect(generateSpy).toHaveBeenCalledTimes(2)
    expect(observedSignals).toHaveLength(2)
    expect(observedSignals.every((s) => !s.aborted)).toBe(true)

    await service._doStop()

    expect(observedSignals.every((s) => s.aborted)).toBe(true)
    await expect(p1).rejects.toThrow('aborted')
    await expect(p2).rejects.toThrow('aborted')
  })
})

describe('promptProgressSink gating in streamSdkText', () => {
  afterEach(() => vi.restoreAllMocks())

  async function invokeStreamTextAndCaptureSink(overrides: Partial<AiStreamRequest>) {
    const service = createService()
    const spy = vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'local-model' },
      provider: makeProvider({ id: 'my-llama' }),
      model: makeModel({
        providerId: 'my-llama',
        apiModelId: 'local-model',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      }),
      plugins: [],
      options: {},
      hookParts: [],
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
      fileAttachments: []
    })
    vi.spyOn(Agent.prototype, 'stream').mockReturnValue(new ReadableStream())
    await service.streamText({
      conversation: { id: 'conversation-1', topicId: 'topic-1' },
      trigger: 'submit-message',
      messages: [],
      requestOptions: { signal: new AbortController().signal },
      ...overrides
    })
    return (spy.mock.calls[0] as unknown[])[4]
  }

  it('passes promptProgressSink for regular chat requests with messageId', async () => {
    const sink = await invokeStreamTextAndCaptureSink({ messageId: 'msg-chat-1' })
    expect(typeof sink).toBe('function')
  })

  it('omits promptProgressSink for caller-owned requests without messageId', async () => {
    const sink = await invokeStreamTextAndCaptureSink({ contextOwner: 'caller' })
    expect(sink).toBeUndefined()
  })

  it('omits promptProgressSink for caller-owned requests even with messageId', async () => {
    const sink = await invokeStreamTextAndCaptureSink({ contextOwner: 'caller', messageId: 'msg-caller-1' })
    expect(sink).toBeUndefined()
  })

  it('omits promptProgressSink for utility tasks', async () => {
    const sink = await invokeStreamTextAndCaptureSink({ utilityTask: true, messageId: 'msg-util' })
    expect(sink).toBeUndefined()
  })

  it('omits promptProgressSink when messageId is absent', async () => {
    const sink = await invokeStreamTextAndCaptureSink({ messageId: undefined })
    expect(sink).toBeUndefined()
  })

  it('detaches promptProgressSink when the stream completes, errors, or is cancelled', async () => {
    const openStreamWithWriteSpy = async (
      makeStream: () => {
        stream: ReadableStream<UIMessageChunk>
        close?: () => void
      }
    ) => {
      const service = createService()
      const buildSpy = vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
        sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'local-model' },
        provider: makeProvider({ id: 'my-llama' }),
        model: makeModel({
          providerId: 'my-llama',
          apiModelId: 'local-model',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        }),
        plugins: [],
        options: {},
        hookParts: [],
        nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
        fileAttachments: []
      })
      const created = makeStream()
      const streamSpy = vi.spyOn(Agent.prototype, 'stream').mockReturnValueOnce(created.stream)
      const source = await service.streamText({
        messageId: 'msg-detach',
        conversation: { id: 'conversation-1', topicId: 'topic-1' },
        trigger: 'submit-message',
        messages: [],
        requestOptions: { signal: new AbortController().signal }
      })
      if (source.kind !== 'chunks') throw new Error('expected chunk stream')
      const sink = (buildSpy.mock.calls.at(-1) as unknown[])[4] as (
        data: { percent: number; etaMs: number } | null
      ) => void
      const agent = streamSpy.mock.instances.at(-1) as InstanceType<typeof Agent>
      const writeSpy = vi.spyOn(agent, 'write').mockImplementation(() => {})
      buildSpy.mockRestore()
      streamSpy.mockRestore()
      return { sink, writeSpy, stream: source.stream, close: created.close }
    }

    // Normal completion
    let completeController!: ReadableStreamDefaultController<UIMessageChunk>
    const completed = await openStreamWithWriteSpy(() => ({
      stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          completeController = controller
        }
      }),
      close: () => completeController.close()
    }))
    completed.sink({ percent: 50, etaMs: 1000 })
    expect(completed.writeSpy).toHaveBeenCalledTimes(1)
    expect(completed.writeSpy).toHaveBeenCalledWith({
      type: 'data-prompt-progress',
      id: 'prompt-progress',
      data: { percent: 50, etaMs: 1000 }
    })
    completed.close!()
    const reader = completed.stream.getReader()
    while (!(await reader.read()).done) {
      // drain
    }
    completed.sink({ percent: 80, etaMs: 200 })
    expect(completed.writeSpy).toHaveBeenCalledTimes(1)

    // Stream error
    const errored = await openStreamWithWriteSpy(() => ({
      stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.error(new Error('boom'))
        }
      })
    }))
    const errorReader = errored.stream.getReader()
    await expect(errorReader.read()).rejects.toThrow('boom')
    errored.sink({ percent: 30, etaMs: 500 })
    expect(errored.writeSpy).not.toHaveBeenCalled()

    // Stream cancel
    const cancelled = await openStreamWithWriteSpy(() => ({
      stream: new ReadableStream<UIMessageChunk>({
        start() {}
      })
    }))
    await cancelled.stream.cancel('user-stop')
    cancelled.sink({ percent: 40, etaMs: 400 })
    expect(cancelled.writeSpy).not.toHaveBeenCalled()
  })

  it('detaches promptProgressSink via agent terminal hooks (onFinish, onAbort, onError)', async () => {
    const runHook = async (hook: 'onFinish' | 'onAbort' | 'onError') => {
      const service = createService()
      const buildSpy = vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
        sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'local-model' },
        provider: makeProvider({ id: 'my-llama' }),
        model: makeModel({
          providerId: 'my-llama',
          apiModelId: 'local-model',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        }),
        plugins: [],
        options: {},
        hookParts: [],
        nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
        fileAttachments: []
      })
      const streamSpy = vi.spyOn(Agent.prototype, 'stream').mockReturnValueOnce(new ReadableStream())
      await service.streamText({
        messageId: `msg-hook-${hook}`,
        conversation: { id: 'conversation-1', topicId: 'topic-1' },
        trigger: 'submit-message',
        messages: [],
        requestOptions: { signal: new AbortController().signal }
      })
      const sink = (buildSpy.mock.calls.at(-1) as unknown[])[4] as (
        data: { percent: number; etaMs: number } | null
      ) => void
      const agent = streamSpy.mock.instances.at(-1) as InstanceType<typeof Agent>
      const writeSpy = vi.spyOn(agent, 'write').mockImplementation(() => {})
      const composed = composeHooks(agent.params.hookParts ?? [])
      if (hook === 'onError') {
        const decision = await composed.onError?.({ error: new Error('fail') })
        expect(decision).toBe('abort')
      } else if (hook === 'onFinish') {
        await composed.onFinish?.()
      } else {
        await composed.onAbort?.()
      }
      sink({ percent: 25, etaMs: 3000 })
      expect(writeSpy).not.toHaveBeenCalled()
      buildSpy.mockRestore()
      streamSpy.mockRestore()
    }

    await runHook('onFinish')
    await runHook('onAbort')
    await runHook('onError')
  })

  it('allows the completed Agent and request payload to be garbage collected while promptProgressSink remains cached', async () => {
    const v8 = await import('node:v8')
    const vm = await import('node:vm')
    v8.setFlagsFromString('--expose-gc')
    const gc = vm.runInNewContext('gc') as () => void

    const service = createService()
    const buildSpy = vi.spyOn(service as unknown as AiServicePrivate, 'buildAgentParamsFor').mockResolvedValue({
      sdkConfig: { providerId: 'openai-compatible', providerSettings: {}, modelId: 'local-model' },
      provider: makeProvider({ id: 'my-llama' }),
      model: makeModel({
        providerId: 'my-llama',
        apiModelId: 'local-model',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      }),
      plugins: [],
      options: {},
      hookParts: [],
      nativeFileSupport: { image: false, pdf: false, audio: false, video: false },
      fileAttachments: []
    })
    const streamSpy = vi.spyOn(Agent.prototype, 'stream').mockReturnValueOnce(
      new ReadableStream({
        start(controller) {
          controller.close()
        }
      })
    )

    const retainedProviderCache: Array<unknown> = []
    let agentWeak!: WeakRef<object>
    let payloadWeak!: WeakRef<object>
    const runTurn = async () => {
      const payload = { blob: 'x'.repeat(64) }
      payloadWeak = new WeakRef(payload)
      const source = await service.streamText({
        messageId: 'msg-gc-check',
        conversation: { id: 'conversation-1', topicId: 'topic-1' },
        trigger: 'submit-message',
        messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }], metadata: payload } as never],
        requestOptions: { signal: new AbortController().signal }
      })
      const sink = (buildSpy.mock.calls.at(-1) as unknown[])[4]
      const agent = streamSpy.mock.instances.at(-1) as object
      agentWeak = new WeakRef(agent)
      retainedProviderCache.push(sink)
      if (source.kind === 'chunks') {
        const reader = source.stream.getReader()
        while (!(await reader.read()).done) {
          // drain
        }
      }
      // Clear spy call/instance history so only retainedProviderCache can hold references.
      buildSpy.mockClear()
      buildSpy.mockRestore()
      streamSpy.mockClear()
      streamSpy.mockRestore()
      mockCreateRetryableWrap.mockClear()
      mockBuildFallbackModels.mockClear()
      mockBuildApiKeyFallbackModels.mockClear()
    }

    await runTurn()
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      gc()
    }

    expect(retainedProviderCache).toHaveLength(1)
    expect(agentWeak.deref()).toBeUndefined()
    expect(payloadWeak.deref()).toBeUndefined()
  })
})
