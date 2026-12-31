import { createServer } from 'node:http'
import { resolve } from 'node:path'

import { normalizeContext } from '@earendil-works/pi-ai'
import type { Message } from '@earendil-works/pi-ai'
import { imageLimits } from '@earendil-works/pi-durable/tools'
import { setupTestDatabase } from '@test-helpers/db'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { AiService, type AiSingleStepStreamInput } from '@main/ai/AiService'
import { modelRouterRegistry } from '@main/ai/routing'
import type * as CustomFetch from '@main/ai/utils/customFetch'
import { serializeError } from '@main/ai/utils/serializeError'
import { BaseService } from '@main/core/lifecycle'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, type Model, MODEL_CAPABILITY, ModelSchema } from '@shared/data/types/model'
import { type AuthConfig, type Provider, ProviderSchema } from '@shared/data/types/provider'
import { getRawModelId } from '@shared/utils/model'

import { resolveEffectiveEndpoint } from '../../provider/endpoint'
import { resolveReplayRouteId } from '../../provider/sdkConfig'
import { createPiGatewayModelBinding, PI_TOOL_IMAGE_RESIZE } from './gatewayModelBinding'
import type { ReplayAssistantMessage } from './replayHistory'

const dbh = setupTestDatabase()

function registerGatewayModels(provider: Provider, models: Model[], authConfig?: AuthConfig) {
  dbh.db
    .insert(userProviderTable)
    .values({
      providerId: provider.id,
      name: provider.name,
      isEnabled: true,
      apiKeys: [{ id: 'fixture-key-1', key: 'fixture-secret', isEnabled: true }],
      authConfig,
      defaultChatEndpoint: provider.defaultChatEndpoint,
      endpointConfigs: provider.endpointConfigs,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(userModelTable)
    .values(
      models.map((model, index) => ({
        id: model.id,
        providerId: provider.id,
        modelId: getRawModelId(model),
        name: model.name,
        capabilities: model.capabilities,
        endpointTypes: model.endpointTypes,
        maxOutputTokens: model.maxOutputTokens,
        supportsStreaming: model.supportsStreaming,
        isEnabled: true,
        orderKey: `a${index}`
      }))
    )
    .run()
}

const gateway = vi.hoisted(() => ({
  baseUrl: '',
  captured: [] as AiSingleStepStreamInput[],
  aiService: undefined as AiService | undefined,
  wireFetch: undefined as typeof fetch | undefined,
  respondStream: undefined as
    | ((input: AiSingleStepStreamInput) => ReturnType<AiService['streamSingleStep']>)
    | undefined
}))
const autoRoute = vi.hoisted(() => vi.fn())
vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    ...defaultServiceInstances,
    AiService: {
      streamSingleStep: async (input: AiSingleStepStreamInput) => {
        gateway.captured.push(input)
        if (gateway.respondStream) return gateway.respondStream(input)
        if (!gateway.baseUrl && !gateway.wireFetch) throw new Error('request capture')
        return gateway.aiService!.streamSingleStep(input)
      }
    },
    ApiGatewayService: {
      resolveInProcessAgentUsage: (arg: { sessionId: string; headers?: Record<string, string | null> }) => ({
        agentSessionId: arg.headers?.['x-cherry-agent-session-id']?.trim() || arg.sessionId
      }),
      getAgentSessionUsageHeaders: (id: string) => ({ 'x-cherry-agent-session-id': id })
    },
    CherryCloudService: { getApiOrigin: () => 'https://cloud.invalid' }
  }
  return mockApplicationFactory(overrides)
})

const realFetch = globalThis.fetch
vi.mock('@main/ai/utils/customFetch', async (original) => ({
  ...(await original<typeof CustomFetch>()),
  customFetch: (async (url: string | URL | Request, init?: RequestInit) => {
    if (gateway.wireFetch) return gateway.wireFetch(url, init)
    if (!gateway.baseUrl) throw new Error('request capture')
    const parsed = new URL(typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url)
    const targetUrl = new URL(parsed.pathname + parsed.search, gateway.baseUrl)
    return realFetch(targetUrl, init)
  }) as typeof CustomFetch.customFetch
}))

beforeEach(() => {
  BaseService.resetInstances()
  gateway.captured.length = 0
  gateway.baseUrl = ''
  gateway.wireFetch = undefined
  gateway.respondStream = undefined
  gateway.aiService = new AiService()
  const getPath = vi.mocked(application.getPath).getMockImplementation()!
  vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
    key === 'feature.provider_registry.data' && filename
      ? resolve(process.cwd(), 'packages/provider-registry/data', filename)
      : key === 'app.root'
        ? filename
          ? resolve(process.cwd(), filename)
          : process.cwd()
        : getPath(key, filename)
  )
  providerRegistryService.clearCache()
})

afterEach(() => {
  modelRouterRegistry.clearForTest()
  vi.restoreAllMocks()
  providerRegistryService.clearCache()
})

it.each([
  ['anthropic-messages', 'anthropic', 'anthropic-messages', { expected: 8192 }],
  ['openai-chat-completions', 'openai-compatible', 'openai-completions', { expected: undefined }],
  ['openai-chat-completions', 'openai-compatible', 'openai-completions', { model: 32768, expected: 32768 }],
  ['openai-chat-completions', 'openai-compatible', 'openai-completions', { call: 4096, expected: 4096 }],
  [undefined, 'openai-compatible', 'openai-completions', { expected: undefined }],
  [undefined, 'openai-compatible', 'openai-completions', { model: 32768, expected: 32768 }],
  [undefined, 'openai-compatible', 'openai-completions', { call: 4096, expected: 4096 }],
  ['openai-responses', 'openai', 'openai-responses', { expected: undefined }],
  ['openai-responses', 'openai', 'openai-responses', { call: 12000, expected: 12000 }],
  ['google-generate-content', 'google', 'google-generative-ai', { expected: undefined }],
  ['google-generate-content', 'google', 'google-generative-ai', { call: 12000, expected: 12000 }],
  ['openai-chat-completions', 'azure', 'openai-chat-completions'],
  ['openai-responses', 'azure-responses', 'openai-responses'],
  ['anthropic-messages', 'bedrock', 'anthropic-messages'],
  ['google-generate-content', 'google-vertex', 'google-generate-content'],
  ['anthropic-messages', 'google-vertex-anthropic', 'anthropic-messages'],
  ['ollama-chat', 'ollama', 'ollama-chat']
] as const)(
  'routes %s / %s directly with native api %s (%j)',
  async (endpointType, adapterFamily, expectedApi, budget?) => {
    const provider = ProviderSchema.parse({
      isEnabled: true,
      apiKeys: [],
      authType: 'api-key',
      settings: {},
      id: 'route-fixture',
      name: 'Route fixture',
      reportsActualCost: false,
      defaultChatEndpoint: endpointType,
      endpointConfigs: {
        [endpointType ?? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily, baseUrl: 'https://upstream.invalid' }
      }
    })
    const model = ModelSchema.parse({
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true,
      id: 'route-fixture::logical-model',
      providerId: provider.id,
      name: 'Route fixture',
      apiModelId: 'wire-model',
      maxOutputTokens: budget && 'model' in budget ? budget.model : undefined,
      capabilities: []
    })
    registerGatewayModels(
      provider,
      [model],
      adapterFamily.startsWith('google-vertex')
        ? { type: 'iam-gcp', project: 'fixture-project', location: 'global' }
        : undefined
    )
    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
    expect(binding.model.api).toBe(expectedApi)
    const reply = await binding.modelRuntime.completeSimple(
      binding.model,
      normalizeContext({ messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] }),
      { maxTokens: budget && 'call' in budget ? budget.call : undefined }
    )
    expect(gateway.captured, reply.errorMessage).toHaveLength(1)
    expect(gateway.captured[0].resolvedModel?.model.apiModelId).toBe('wire-model')
    if (budget) {
      expect(
        gateway.captured[0].callOverrides?.maxOutputTokens ?? gateway.captured[0].resolvedModel?.model.maxOutputTokens
      ).toBe(budget.expected)
    }
    if (budget && budget.expected === undefined) expect(binding.model.maxTokens).toBe(0)
  }
)

it('logs the cause stack when a gateway model request cannot start (#27853)', async () => {
  const provider = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'route-fixture',
    name: 'Route fixture',
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        adapterFamily: 'openai-compatible',
        baseUrl: 'https://upstream.invalid'
      }
    }
  })
  const model = ModelSchema.parse({
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true,
    id: 'route-fixture::logical-model',
    providerId: provider.id,
    name: 'Route fixture',
    apiModelId: 'wire-model',
    capabilities: []
  })
  // Deliberately not registered: resolving the gateway address throws inside the stream attempt.
  const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
  mockMainLoggerService.error.mockClear()
  const reply = await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] }),
    {}
  )
  expect(reply.stopReason).toBe('error')
  expect(reply.errorMessage).toContain('not available through the API gateway')
  const logged = mockMainLoggerService.error.mock.calls.find(
    ([message]) => message === 'Pi gateway model request failed'
  )
  expect(logged).toBeDefined()
  const error = (logged![1] as { error: unknown }).error
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).stack).toContain('resolveGatewayModelAddress')
})

it('does not stack-log a deliberate tool continuation route error (#27853)', async () => {
  const provider = ProviderSchema.parse({
    id: 'switch-fixture',
    name: 'Switch fixture',
    reportsActualCost: false,
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: {
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic', baseUrl: 'https://anthropic.invalid/v1' }
    }
  })
  const target = ModelSchema.parse({
    id: 'switch-fixture::target',
    providerId: provider.id,
    name: 'Target',
    apiModelId: 'target',
    endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
    capabilities: [],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  registerGatewayModels(provider, [target])
  const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, target)
  const assistant: ReplayAssistantMessage = {
    role: 'assistant',
    api: 'anthropic-messages',
    provider: provider.id,
    // The pinned origin model is gone, so continuation cannot resolve its route.
    model: 'switch-fixture:gone',
    cherryReplayRouteId: 'route-1',
    stopReason: 'toolUse',
    timestamp: 2,
    usage: {
      input: 10,
      output: 2,
      totalTokens: 12,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 }
    },
    content: [
      { type: 'thinking', thinking: 'Signed reasoning', thinkingSignature: 'sig-1' },
      { type: 'toolCall', id: 'call_1', name: 'echo', arguments: { value: 1 } }
    ]
  }
  mockMainLoggerService.error.mockClear()
  const reply = await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({
      messages: [
        { role: 'user', content: 'Call echo', timestamp: 1 },
        assistant,
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'echo',
          content: [{ type: 'text', text: '1' }],
          isError: false,
          timestamp: 3
        }
      ]
    })
  )
  expect(reply.stopReason).toBe('error')
  expect(reply.errorMessage).toContain('route required to continue this tool call is unavailable')
  expect(mockMainLoggerService.error).not.toHaveBeenCalledWith('Pi gateway model request failed', expect.anything())
})

it.each(['grok-cli', 'openai-codex'])('registers %s OAuth models with internal credentials', async (providerId) => {
  const provider = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: providerId,
    name: 'OAuth fixture',
    reportsActualCost: false,
    authMethods: ['oauth'],
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES
  })
  const model = ModelSchema.parse({
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true,
    id: `${providerId}::model`,
    providerId,
    name: 'Fixture',
    capabilities: []
  })
  const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
  expect(binding.model.api).toBe('openai-responses')
})

it('prefers a model protocol over the provider default', async () => {
  const provider = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'protocol-fixture',
    name: 'Protocol fixture',
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      'openai-chat-completions': { adapterFamily: 'openai-compatible' },
      'anthropic-messages': { adapterFamily: 'anthropic', baseUrl: 'https://upstream.invalid' },
      'openai-responses': { adapterFamily: 'openai' }
    }
  })
  for (const endpointTypes of [
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
    [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
  ]) {
    const model = ModelSchema.parse({
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true,
      id: 'protocol-fixture::model',
      providerId: provider.id,
      name: 'Fixture',
      capabilities: [],
      endpointTypes
    })
    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
    expect(binding.model.api).toBe(
      endpointTypes[0] === ENDPOINT_TYPE.OPENAI_RESPONSES ? 'openai-responses' : 'anthropic-messages'
    )
  }
})

it('keeps space for the first local tool result and its answer in a 32K slot', async () => {
  const provider = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'local-llm',
    name: 'Local',
    reportsActualCost: false
  })
  const model = ModelSchema.parse({
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true,
    id: 'local-llm::lfm2.5-1.2b-q4_k_m',
    providerId: provider.id,
    name: 'LFM',
    contextWindow: 32768,
    capabilities: []
  })
  const binding = await createPiGatewayModelBinding(
    { sessionId: 'session-1' },
    provider,
    model,
    undefined,
    undefined,
    undefined,
    { nativeProviders: ['cherry-gateway/agent'] }
  )
  const policy = binding.compaction?.modelOverrides?.[binding.model.provider + '/' + binding.model.id]
  expect(policy).toBeDefined()
  const available = binding.model.contextWindow - policy!.reserveTokens! - policy!.backgroundTokens!
  expect(available).toBeGreaterThan(24576)
  expect(policy!.reserveTokens).toBeGreaterThanOrEqual(4096)
  expect(policy!.keepRecentTokens).toBeLessThan(8192)
})

it.each([{ capabilities: ['image-recognition'] }, { capabilities: [], inputModalities: ['image'] }])(
  'registers image and capacity facts used by native execution',
  async (imageSupport) => {
    const provider = ProviderSchema.parse({
      isEnabled: true,
      apiKeys: [],
      authType: 'api-key',
      settings: {},
      id: 'capacity-fixture',
      name: 'Fixture',
      reportsActualCost: false
    })
    const model = ModelSchema.parse({
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true,
      id: 'capacity-fixture::model',
      providerId: provider.id,
      name: 'Fixture',
      contextWindow: 200_000,
      maxOutputTokens: 32_768,
      ...imageSupport
    })
    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
    expect(binding.model).toMatchObject({ input: ['text', 'image'], contextWindow: 200_000, maxTokens: 32_768 })
    // The read tool and fit-images hook size transcript images from these limits, not pi's 2000 px / 4.5 MiB default.
    expect(imageLimits(binding.model)).toEqual(PI_TOOL_IMAGE_RESIZE)
  }
)

it.each([
  { dialect: { streamOptions: false }, expected: false },
  { dialect: { streamOptions: true }, expected: true },
  { dialect: {}, expected: true }
])(
  'controls OpenAI Completions stream_options.include_usage from endpoint dialect ($expected)',
  async ({ dialect, expected }) => {
    const bodies: Array<Record<string, unknown>> = []
    gateway.wireFetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(
        `data: ${JSON.stringify({ id: 'r', model: 'm', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      )
    }
    const provider = ProviderSchema.parse({
      isEnabled: true,
      apiKeys: [],
      authType: 'api-key',
      settings: {},
      id: 'stream-usage-fixture',
      name: 'Fixture',
      reportsActualCost: false,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        'openai-chat-completions': { adapterFamily: 'openai-compatible', baseUrl: 'https://u.test/v1', dialect }
      }
    })
    const model = ModelSchema.parse({
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true,
      id: 'stream-usage-fixture::model',
      providerId: provider.id,
      name: 'Fixture',
      capabilities: [],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    registerGatewayModels(provider, [model])
    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
    expect(binding.model.api).toBe('openai-completions')
    await binding.modelRuntime.completeSimple(
      binding.model,
      normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })
    )
    expect(bodies).toHaveLength(1)
    if (expected) {
      expect(bodies[0].stream_options).toEqual({ include_usage: true })
    } else {
      expect(bodies[0]).not.toHaveProperty('stream_options')
    }
  }
)

it('does not send stream_options for non-completions protocols', async () => {
  const bodies: Array<Record<string, unknown>> = []
  gateway.wireFetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', model: 'm', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }
    )
  }
  const provider = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'stream-usage-responses',
    name: 'Fixture',
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
    endpointConfigs: {
      'openai-responses': { adapterFamily: 'openai', baseUrl: 'https://u.test/v1', dialect: { streamOptions: false } }
    }
  })
  const model = ModelSchema.parse({
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true,
    id: 'stream-usage-responses::model',
    providerId: provider.id,
    name: 'Fixture',
    capabilities: [],
    endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
  })
  registerGatewayModels(provider, [model])
  const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
  expect(binding.model.api).toBe('openai-responses')
  await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })
  )
  expect(bodies).toHaveLength(1)
  expect(bodies[0]).not.toHaveProperty('stream_options')
})

it('routes built-in deepseek deepseek-flash through the internal gateway', async () => {
  dbh.db
    .insert(userProviderTable)
    .values({
      providerId: 'deepseek',
      presetProviderId: 'deepseek',
      name: 'DeepSeek',
      isEnabled: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'deepseek::deepseek-flash',
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
      presetModelId: 'deepseek-flash',
      isEnabled: true,
      orderKey: 'a0'
    })
    .run()
  const provider = providerService.getByProviderId('deepseek')
  const model = modelService.getByKey('deepseek', 'deepseek-flash')
  const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
  const reply = await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] })
  )
  expect(gateway.captured, reply.errorMessage).toHaveLength(1)
  expect(binding.model.api).toBe('anthropic-messages')
  expect(gateway.captured[0].resolvedModel?.model).toMatchObject({
    apiModelId: 'deepseek-flash',
    endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
  })
})

it.each(['custom:anthropic', 'claude-code'])(
  'rejects an unroutable provider %s as a local error',
  async (providerId) => {
    const provider = ProviderSchema.parse({
      isEnabled: true,
      apiKeys: [],
      authType: 'api-key',
      settings: {},
      id: providerId,
      name: 'Fixture',
      reportsActualCost: false,
      ...(providerId === 'claude-code' ? { authMethods: ['external-cli'] } : {})
    })
    const model = ModelSchema.parse({
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true,
      id: `${providerId}::model`,
      providerId,
      name: 'Fixture',
      capabilities: []
    })
    let failure: unknown
    try {
      await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    expect(serializeError(failure)).toMatchObject({
      errorSource: 'local',
      message: `Provider "${providerId}" cannot be routed through the internal gateway for pi agents`
    })
  }
)

it('names the model and provider in a local error when a model on a routable provider is rejected', async () => {
  const provider = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'deepseek',
    name: 'DeepSeek',
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  })
  const model = ModelSchema.parse({
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true,
    id: 'deepseek::deepseek-flash',
    providerId: 'deepseek',
    apiModelId: 'deepseek-flash',
    name: 'DeepSeek V4.1 Flash',
    capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
  })
  let failure: unknown
  try {
    await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(Error)
  expect(serializeError(failure)).toMatchObject({
    errorSource: 'local',
    message: 'Model "deepseek-flash" on provider "deepseek" cannot be routed through the internal gateway for pi agents'
  })
})

it('preserves a per-call output cap and Cherry reasoningEffort over Pi native reasoning option', async () => {
  const requests: { maxTokens: number; thinkingBudget?: number }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push({
      maxTokens: body.max_tokens,
      thinkingBudget: body.thinking?.budget_tokens
    })
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'fixture captures the request without running a model' } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  )
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test listener')
  gateway.baseUrl = `http://127.0.0.1:${address.port}`
  const provider = ProviderSchema.parse({
    id: 'anthropic-fixture',
    name: 'Anthropic fixture',
    isEnabled: true,
    reportsActualCost: false,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: {
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: gateway.baseUrl, adapterFamily: 'anthropic' }
    }
  })
  const model = ModelSchema.parse({
    id: 'anthropic-fixture::claude-sonnet-4-5',
    providerId: provider.id,
    name: 'Budget fixture',
    apiModelId: 'claude-sonnet-4-5',
    capabilities: ['reasoning'],
    contextWindow: 128000,
    maxOutputTokens: 32768,
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  registerGatewayModels(provider, [model])
  const binding = await createPiGatewayModelBinding(
    { sessionId: 'session-1', reasoningEffort: 'none' },
    provider,
    model
  )
  await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({
      messages: [{ role: 'user', content: 'fixture', timestamp: 1 }]
    }),
    { reasoning: 'high', maxTokens: 256 }
  )
  expect(gateway.captured[0]?.reasoningEffort).toBe('none')
  expect(requests).toEqual([{ maxTokens: 256, thinkingBudget: undefined }])
})

it.each(['same', 'provider', 'model', 'api'])(
  'replays Google signatures with %s history ownership after reconnect',
  async (ownership) => {
    type Part = { functionCall?: { id: string; name: string; args: unknown }; text?: string; thoughtSignature?: string }
    const requests: Array<{ contents: Array<{ role: string; parts: Part[] }> }> = []
    const signature = Buffer.from('fixture-tool-signature').toString('base64')
    const nextSignature = Buffer.from('fixture-next-tool-signature').toString('base64')
    const textSignature = Buffer.from('fixture-text-signature').toString('base64')
    const call = (id: string, thoughtSignature?: string): Part => ({
      functionCall: { id, name: 'read', args: { path: `${id}.txt` } },
      ...(thoughtSignature ? { thoughtSignature } : {})
    })
    const responses: Part[][] = [
      [call('a', signature), call('b')],
      [call('c', nextSignature)],
      [{ text: 'complete', thoughtSignature: textSignature }],
      [{ text: 'continued' }]
    ]
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      requests.push(JSON.parse(raw))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: responses[requests.length - 1] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
        })}\n\n`
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        })
    )
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No test listener')
    gateway.baseUrl = `http://127.0.0.1:${address.port}`
    const provider = ProviderSchema.parse({
      id: 'google-fixture',
      name: 'Google fixture',
      reportsActualCost: false,
      isEnabled: true,
      apiKeys: [],
      authType: 'api-key',
      settings: {},
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      endpointConfigs: {
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: gateway.baseUrl, adapterFamily: 'google' }
      }
    })
    const model = ModelSchema.parse({
      id: 'google-fixture::gemini-4-argon',
      providerId: provider.id,
      name: 'Gemini fixture',
      apiModelId: 'gemini-4-argon',
      capabilities: ['function-call'],
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true
    })
    registerGatewayModels(provider, [model])
    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
    const history: Message[] = [{ role: 'user', content: 'Read fixtures.', timestamp: 1 }]
    for (let step = 0; step < 3; step++) {
      const answer = await binding.modelRuntime.completeSimple(binding.model, normalizeContext({ messages: history }))
      expect(answer.stopReason, answer.errorMessage).toBe(step < 2 ? 'toolUse' : 'stop')
      history.push(answer)
      for (const part of answer.content) {
        if (part.type !== 'toolCall') continue
        history.push({
          role: 'toolResult',
          toolCallId: part.id,
          toolName: part.name,
          content: [{ type: 'text', text: 'fixture content' }],
          isError: false,
          timestamp: step + 2
        })
      }
    }
    const calls = (request: (typeof requests)[number]) =>
      request.contents.flatMap((content) => content.parts.filter((part) => part.functionCall))
    expect(calls(requests[1])).toEqual([call('a', signature), call('b')])
    expect(calls(requests[2])).toEqual([call('a', signature), call('b'), call('c', nextSignature)])

    const restored: Message[] = JSON.parse(JSON.stringify(history))
    for (const message of restored) {
      if (message.role !== 'assistant') continue
      if (ownership !== 'same') delete (message as ReplayAssistantMessage).cherryReplayRouteId
      if (ownership === 'provider') message.provider = 'foreign-provider'
      if (ownership === 'model') message.model = 'google-fixture:other-model'
      if (ownership === 'api') message.api = 'openai-completions'
    }
    restored.push({ role: 'user', content: 'Continue.', timestamp: 5 })
    const saved = JSON.stringify(restored)
    const reopened = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
    const result = await reopened.modelRuntime.completeSimple(reopened.model, normalizeContext({ messages: restored }))
    expect(result.stopReason, result.errorMessage).toBe('stop')
    expect(JSON.stringify(restored)).toBe(saved)
    expect(calls(requests[3])).toEqual(
      ownership === 'same'
        ? [call('a', signature), call('b'), call('c', nextSignature)]
        : [call('a'), call('b'), call('c')]
    )
    expect(requests[3].contents.flatMap((content) => content.parts).filter((part) => part.text === 'complete')).toEqual(
      [ownership === 'same' ? { text: 'complete', thoughtSignature: textSignature } : { text: 'complete' }]
    )
  }
)

it('preserves each model route and usage owner when a child shares the native gateway registry', async () => {
  const requests: {
    url?: string
    body: unknown
  }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({
      url: req.url,
      body: JSON.parse(raw)
    })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({ id: 'r', model: 'wire-name', choices: [{ index: 0, delta: { content: 'Native answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  )
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test listener')
  gateway.baseUrl = `http://127.0.0.1:${address.port}`
  const provider = ProviderSchema.parse({
    id: 'local',
    name: 'Local',
    reportsActualCost: false,
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: gateway.baseUrl, adapterFamily: 'openai-compatible' }
    }
  })
  const model = ModelSchema.parse({
    id: 'local::logical-name',
    providerId: 'local',
    name: 'Logical',
    apiModelId: 'wire-name',
    capabilities: [],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  const childModel = ModelSchema.parse({ ...model, id: 'local::child', apiModelId: 'child-wire' })
  registerGatewayModels(provider, [model, childModel])
  const usages: Array<{ sessionId: string | undefined; responseId: string | undefined; tokens: number }> = []
  const binding = await createPiGatewayModelBinding(
    { sessionId: 'session-1', reasoningEffort: 'high', serviceTier: 'flex', fastMode: true },
    provider,
    model,
    (usage, sessionId, responseId) => usages.push({ sessionId, responseId, tokens: usage.totalTokens })
  )
  const child = await createPiGatewayModelBinding(
    { sessionId: 'session-1', reasoningEffort: 'low' },
    provider,
    childModel,
    undefined,
    binding.modelRuntime
  )
  expect(binding.modelRuntime.getModel(binding.model.provider, binding.model.id)).toBeDefined()
  expect(binding.modelRuntime.getModel(child.model.provider, child.model.id)).toBeDefined()
  const answer = await binding.modelRuntime
    .streamSimple(binding.model, normalizeContext({ messages: [{ role: 'user', content: 'Hello', timestamp: 1 }] }), {
      sessionId: 'native-child'
    })
    .result()
  expect(usages).toEqual([{ sessionId: 'native-child', responseId: 'r', tokens: 15 }])
  expect(answer).toMatchObject({
    api: 'openai-completions',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Native answer' }],
    usage: { input: 10, output: 5 }
  })
  expect(requests).toMatchObject([
    {
      url: '/v1/chat/completions',
      body: { model: 'wire-name', messages: [{ role: 'user', content: 'Hello' }] }
    }
  ])
  const childAnswer = await child.modelRuntime.completeSimple(
    child.model,
    normalizeContext({ messages: [{ role: 'user', content: 'Child task', timestamp: 2 }] }),
    { sessionId: 'child-session' }
  )
  expect(childAnswer.stopReason).toBe('stop')
  expect(requests[1]).toMatchObject({ body: { model: 'child-wire' } })
  const prediction = await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'Predict', timestamp: 3 }] }),
    { sessionId: 'native-child', readOnlyFork: true, skipCacheWrite: true, disableContinuation: true }
  )
  expect(prediction.stopReason).toBe('stop')
  expect(requests[2]).toMatchObject({ body: { model: 'wire-name' } })

  expect(usages).toEqual([{ sessionId: 'native-child', responseId: 'r', tokens: 15 }])
})

// A direct-provider replay workaround must not invent a thinking signature from a gateway message ID.
it.each([
  { providerId: 'cherryin', presetProviderId: undefined, hasThinking: false },
  { providerId: 'cherryin', presetProviderId: undefined, hasThinking: true },
  { providerId: 'copied-cherryin', presetProviderId: 'cherryin', hasThinking: false },
  { providerId: 'copied-cherryin', presetProviderId: 'cherryin', hasThinking: true }
])(
  'replays CherryIN thinking only when present ($providerId, empty signature: $hasThinking)',
  async ({ providerId, presetProviderId, hasThinking }) => {
    let body: { messages: Array<{ role: string; content: unknown[] }> } | undefined
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      body = JSON.parse(raw)
      const events = [
        {
          type: 'message_start',
          message: {
            id: 'msg_gateway_answer',
            type: 'message',
            role: 'assistant',
            model: `${providerId}:anthropic/claude-sonnet-4.6`,
            content: [],
            usage: { input_tokens: 10, output_tokens: 0 }
          }
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Read confirmed' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' }
      ]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.closeAllConnections()
      server.close()
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No test listener')
    gateway.baseUrl = `http://127.0.0.1:${address.port}`
    const provider = ProviderSchema.parse({
      id: providerId,
      ...(presetProviderId ? { presetProviderId } : {}),
      name: 'CherryIN',
      reportsActualCost: false,
      isEnabled: true,
      apiKeys: [],
      authType: 'api-key',
      settings: {},
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: gateway.baseUrl, adapterFamily: 'anthropic' }
      }
    })
    const model = ModelSchema.parse({
      id: `${providerId}::anthropic/claude-sonnet-4.6`,
      providerId,
      name: 'Claude Sonnet 4.6',
      apiModelId: 'anthropic/claude-sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      capabilities: [],
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true
    })
    registerGatewayModels(provider, [model])
    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
    const answer = await binding.modelRuntime
      .streamSimple(
        binding.model,
        normalizeContext({
          messages: [
            { role: 'user', content: 'Read facts.txt', timestamp: 1 },
            {
              role: 'assistant',
              api: 'anthropic-messages',
              provider: providerId,
              model: binding.model.id,
              responseId: 'msg_gateway_generated_id',
              content: [
                ...(hasThinking
                  ? [{ type: 'thinking' as const, thinking: 'Read the file', thinkingSignature: '' }]
                  : []),
                { type: 'toolCall', id: 'call_read', name: 'read', arguments: { path: 'facts.txt' } }
              ],
              stopReason: 'toolUse',
              timestamp: 2,
              usage: {
                input: 10,
                output: 2,
                totalTokens: 12,
                cacheRead: 0,
                cacheWrite: 0,
                cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 }
              }
            },
            {
              role: 'toolResult',
              toolCallId: 'call_read',
              toolName: 'read',
              content: [{ type: 'text', text: 'Orchard' }],
              isError: false,
              timestamp: 3
            }
          ]
        })
      )
      .result()
    expect(answer.stopReason, answer.errorMessage).toBe('stop')
    expect(body?.messages.find((message) => message.role === 'assistant')?.content).toEqual([
      ...(hasThinking ? [{ type: 'thinking', thinking: 'Read the file', signature: '' }] : []),
      { type: 'tool_use', id: 'call_read', name: 'read', input: { path: 'facts.txt' } }
    ])
  }
)

it('switches a plain-reasoning DeepSeek tool continuation to Anthropic while pinning signed continuations', async () => {
  const provider = ProviderSchema.parse({
    id: 'switch-fixture',
    name: 'Switch fixture',
    reportsActualCost: false,
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai-compatible', baseUrl: 'https://ds.invalid/v1' },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic', baseUrl: 'https://anthropic.invalid/v1' }
    }
  })
  const deepseekOrigin = ModelSchema.parse({
    id: 'switch-fixture::deepseek-v4.1-flash',
    providerId: provider.id,
    name: 'DeepSeek Origin',
    apiModelId: 'deepseek-v4.1-flash',
    endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    capabilities: [],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  const anthropicTarget = ModelSchema.parse({
    id: 'switch-fixture::deepseek-flash',
    providerId: provider.id,
    name: 'DeepSeek Anthropic',
    apiModelId: 'deepseek-flash',
    endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
    capabilities: [],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  const thirdAnthropic = ModelSchema.parse({
    id: 'switch-fixture::claude-other',
    providerId: provider.id,
    name: 'Third Anthropic',
    apiModelId: 'claude-other',
    endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
    capabilities: [],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  registerGatewayModels(provider, [deepseekOrigin, anthropicTarget, thirdAnthropic])
  const originRouteId = await resolveReplayRouteId(
    provider,
    deepseekOrigin,
    resolveEffectiveEndpoint(provider, deepseekOrigin)
  )
  const anthropicRouteId = await resolveReplayRouteId(
    provider,
    anthropicTarget,
    resolveEffectiveEndpoint(provider, anthropicTarget)
  )
  const targetBinding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, anthropicTarget)
  const thirdBinding = await createPiGatewayModelBinding(
    { sessionId: 'session-1' },
    provider,
    thirdAnthropic,
    undefined,
    targetBinding.modelRuntime
  )

  const assistantBase: ReplayAssistantMessage = {
    role: 'assistant',
    api: 'openai-completions',
    provider: provider.id,
    model: 'switch-fixture:deepseek-v4.1-flash',
    cherryReplayRouteId: originRouteId,
    cherryRequiresToolReasoning: true,
    stopReason: 'toolUse',
    timestamp: 2,
    usage: {
      input: 10,
      output: 2,
      totalTokens: 12,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 }
    },
    content: [
      { type: 'thinking', thinking: 'Plain reasoning' },
      { type: 'toolCall', id: 'call_1', name: 'echo', arguments: { value: 1 } }
    ]
  }
  const makeContext = (assistant: ReplayAssistantMessage) =>
    normalizeContext({
      messages: [
        { role: 'user', content: 'Call echo', timestamp: 1 },
        assistant,
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'echo',
          content: [{ type: 'text', text: '1' }],
          isError: false,
          timestamp: 3
        }
      ]
    })

  // Plain-reasoning-only DeepSeek continuation switches cleanly to Anthropic without pinning back.
  await targetBinding.modelRuntime.completeSimple(targetBinding.model, makeContext(assistantBase))
  expect(gateway.captured).toHaveLength(1)
  expect(gateway.captured[0].resolvedModel?.model.apiModelId).toBe('deepseek-flash')
  expect(JSON.stringify(gateway.captured[0].messages)).not.toContain('Plain reasoning')

  // A bound signature still pins back to the origin model.
  gateway.captured.length = 0
  await targetBinding.modelRuntime.completeSimple(
    targetBinding.model,
    makeContext({
      ...assistantBase,
      content: [
        { type: 'thinking', thinking: 'Signed reasoning', thinkingSignature: 'sig-1' },
        { type: 'toolCall', id: 'call_1', name: 'echo', arguments: { value: 1 } }
      ]
    })
  )
  expect(gateway.captured).toHaveLength(1)
  expect(gateway.captured[0].resolvedModel?.model.apiModelId).toBe('deepseek-v4.1-flash')

  // Multi-step tool loop: after switching from DeepSeek plain reasoning to signed Anthropic,
  // continuing on Anthropic must not throw ToolContinuationRouteError, and a 3rd model still pins to Anthropic.
  const multiStepContext = normalizeContext({
    messages: [
      { role: 'user', content: 'Run multi-step tool', timestamp: 1 },
      assistantBase,
      {
        role: 'toolResult',
        toolCallId: 'call_1',
        toolName: 'echo',
        content: [{ type: 'text', text: '1' }],
        isError: false,
        timestamp: 3
      },
      {
        ...assistantBase,
        api: 'anthropic-messages',
        model: 'switch-fixture:deepseek-flash',
        cherryReplayRouteId: anthropicRouteId,
        cherryRequiresToolReasoning: false,
        content: [
          { type: 'thinking', thinking: 'Anthropic signed', thinkingSignature: 'anth-sig' },
          { type: 'toolCall', id: 'call_2', name: 'echo', arguments: { value: 2 } }
        ],
        timestamp: 4
      } as ReplayAssistantMessage,
      {
        role: 'toolResult',
        toolCallId: 'call_2',
        toolName: 'echo',
        content: [{ type: 'text', text: '2' }],
        isError: false,
        timestamp: 5
      }
    ]
  })
  gateway.captured.length = 0
  await targetBinding.modelRuntime.completeSimple(targetBinding.model, multiStepContext)
  expect(gateway.captured).toHaveLength(1)
  expect(gateway.captured[0].resolvedModel?.model.apiModelId).toBe('deepseek-flash')
  expect(JSON.stringify(gateway.captured[0].messages)).not.toContain('Plain reasoning')
  expect(JSON.stringify(gateway.captured[0].messages)).toContain('anth-sig')

  gateway.captured.length = 0
  await thirdBinding.modelRuntime.completeSimple(thirdBinding.model, multiStepContext)
  expect(gateway.captured).toHaveLength(1)
  expect(gateway.captured[0].resolvedModel?.model.apiModelId).toBe('deepseek-flash')
})

it('skips SQLite ai_usage_record persistence when bindingOptions.recordUsage is false', async () => {
  const provider = ProviderSchema.parse({
    id: 'usage-opt-out-fixture',
    name: 'Usage Opt Out Fixture',
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://usage.test/v1',
        adapterFamily: 'openai-compatible'
      }
    }
  })
  const model = ModelSchema.parse({
    id: 'usage-opt-out-fixture::chat-model',
    providerId: provider.id,
    name: 'Chat Model',
    capabilities: [],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  registerGatewayModels(provider, [model])

  gateway.wireFetch = async () =>
    new Response(
      [
        `data: ${JSON.stringify({ id: 'resp-1', model: 'chat-model', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ id: 'resp-1', model: 'chat-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}`,
        'data: [DONE]\n'
      ].join('\n\n'),
      { headers: { 'content-type': 'text/event-stream' } }
    )

  const ephemeralBinding = await createPiGatewayModelBinding(
    { sessionId: 'ephemeral-session-1' },
    provider,
    model,
    undefined,
    undefined,
    undefined,
    { recordUsage: false }
  )

  await ephemeralBinding.modelRuntime.completeSimple(
    ephemeralBinding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'hello', timestamp: 1 }] })
  )
  expect(dbh.db.select().from(aiUsageRecordTable).all()).toEqual([])

  const persistentBinding = await createPiGatewayModelBinding({ sessionId: 'durable-session-1' }, provider, model)
  await persistentBinding.modelRuntime.completeSimple(
    persistentBinding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'hello again', timestamp: 2 }] })
  )
  expect(dbh.db.select().from(aiUsageRecordTable).all()).toHaveLength(1)
})

it('enables allowEmptySignature for non-Claude Anthropic models while keeping Claude protected, and enables DeepSeek openai-completions reasoning_content', async () => {
  const deepseekProvider = ProviderSchema.parse({
    id: 'deepseek',
    name: 'DeepSeek',
    reportsActualCost: false,
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://api.deepseek.com',
        adapterFamily: 'deepseek'
      },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        baseUrl: 'https://api.deepseek.com/anthropic',
        adapterFamily: 'anthropic'
      }
    }
  })
  const deepseekAnthropicModel = ModelSchema.parse({
    id: 'deepseek::deepseek-flash',
    providerId: 'deepseek',
    apiModelId: 'deepseek-flash',
    name: 'DeepSeek Flash',
    capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
    endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  const deepseekChatOnlyModel = ModelSchema.parse({
    id: 'deepseek::deepseek-chat',
    providerId: 'deepseek',
    apiModelId: 'deepseek-chat',
    name: 'DeepSeek Chat',
    capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
    endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  const anthropicProvider = ProviderSchema.parse({
    id: 'anthropic',
    name: 'Anthropic',
    reportsActualCost: false,
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: {
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        baseUrl: 'https://api.anthropic.com/v1',
        adapterFamily: 'anthropic'
      }
    }
  })
  const claudeModel = ModelSchema.parse({
    id: 'anthropic::claude-sonnet-4-6',
    providerId: 'anthropic',
    apiModelId: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
    endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })

  const dsAnthropic = await createPiGatewayModelBinding({ sessionId: 's1' }, deepseekProvider, deepseekAnthropicModel)
  expect(dsAnthropic.model.api).toBe('anthropic-messages')
  expect((dsAnthropic.model.compat as Record<string, unknown> | undefined)?.allowEmptySignature).toBe(true)

  const dsChat = await createPiGatewayModelBinding({ sessionId: 's2' }, deepseekProvider, deepseekChatOnlyModel)
  expect(dsChat.model.api).toBe('openai-completions')
  expect(
    (dsChat.model.compat as Record<string, unknown> | undefined)?.requiresReasoningContentOnAssistantMessages
  ).toBe(true)

  const claude = await createPiGatewayModelBinding({ sessionId: 's3' }, anthropicProvider, claudeModel)
  expect(claude.model.api).toBe('anthropic-messages')
  expect((claude.model.compat as Record<string, unknown> | undefined)?.allowEmptySignature).toBeUndefined()
})

describe('Cherry Cloud Auto', () => {
  const cloud = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'cherryai-subscription',
    name: 'Cherry Cloud',
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' } }
  })
  const cloudModel = (modelId: string) =>
    ModelSchema.parse({
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true,
      id: `cherryai-subscription::${modelId}`,
      providerId: cloud.id,
      name: modelId,
      apiModelId: modelId,
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      maxOutputTokens: 8192,
      capabilities: []
    })
  const commit = vi.fn()
  const streamTextResult = (text: string) => ({
    fullStream: (async function* () {
      yield { type: 'text-start' as const, id: 't1' }
      yield { type: 'text-delta' as const, id: 't1', text }
      yield { type: 'text-end' as const, id: 't1' }
      yield {
        type: 'finish' as const,
        finishReason: 'stop' as const,
        totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
      }
    })() as never,
    endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    adapter: 'anthropic',
    providerOptionsKey: 'anthropic',
    replayRouteId: 'route-cloud',
    requiresPlainToolReasoning: false
  })
  const upstreamFailure = new Error('UPSTREAM_UNAVAILABLE')

  beforeEach(() => {
    commit.mockClear()
    registerGatewayModels(cloud, [cloudModel('flash'), cloudModel('reserve')])
    modelRouterRegistry.clearForTest()
    modelRouterRegistry.register({
      modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
      agentConversationId: (sessionId: string) => `agent-session:${sessionId}`,
      route: autoRoute
    })
    autoRoute.mockResolvedValue({
      uniqueModelId: 'cherryai-subscription::flash',
      fallbackModelIds: ['cherryai-subscription::reserve'],
      shouldSwitchModel: (failure: unknown) => failure === upstreamFailure,
      commit,
      wrapAttempt: (model: unknown) => model
    })
  })

  async function autoReply(firstFailure: Error, onUsage?: Parameters<typeof createPiGatewayModelBinding>[3]) {
    gateway.respondStream = async (input) => {
      if (input.uniqueModelId === 'cherryai-subscription::flash') {
        throw firstFailure
      }
      return streamTextResult('From reserve')
    }
    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, cloud, cloudModel('auto'), onUsage)
    return binding.modelRuntime.completeSimple(
      binding.model,
      normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })
    )
  }

  it('binds each step to the routed model and moves on when the first fails before content', async () => {
    const reply = await autoReply(upstreamFailure)

    expect(gateway.captured.map((item) => item.uniqueModelId)).toEqual([
      'cherryai-subscription::flash',
      'cherryai-subscription::reserve'
    ])
    expect(reply.errorMessage).toBeUndefined()
    expect(reply.content).toEqual([expect.objectContaining({ type: 'text', text: 'From reserve' })])
    // The answering model, not Auto, is what a later tool continuation replays against.
    expect(reply.model).toBe('cherryai-subscription:reserve')
    expect(commit).toHaveBeenCalledWith('cherryai-subscription::reserve')
  })

  it.each([
    [
      'reports the model that answered the step with its usage',
      upstreamFailure,
      { id: 'reserve', provider: 'cherryai-subscription' }
    ],
    ['reports no answered model when the step fails before content', new Error('AUTH_REQUIRED'), undefined]
  ])('%s', async (_case, firstFailure, answered) => {
    const onUsage = vi.fn()

    await autoReply(firstFailure, onUsage)

    await vi.waitFor(() => expect(onUsage).toHaveBeenCalledTimes(1))
    expect(onUsage.mock.calls[0][3]).toEqual(answered && expect.objectContaining(answered))
  })

  it('registers each routed model once, however many steps run on it', async () => {
    gateway.respondStream = async () => streamTextResult('Hi')
    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, cloud, cloudModel('auto'))
    const register = vi.spyOn(binding.modelRuntime, 'registerProvider')

    for (const timestamp of [1, 2, 3]) {
      await binding.modelRuntime.completeSimple(
        binding.model,
        normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp }] })
      )
    }

    expect(gateway.captured).toHaveLength(3)
    expect(register).toHaveBeenCalledTimes(1)
    expect(commit).toHaveBeenCalledTimes(3)
  })

  it('ends the step with the error when the policy does not move on', async () => {
    const reply = await autoReply(new Error('AUTH_REQUIRED'))

    expect(gateway.captured).toHaveLength(1)
    expect(reply.stopReason).toBe('error')
    expect(commit).not.toHaveBeenCalled()
  })

  it('switches to the reserve model when the primary stream yields an eligible SDK error part before content', async () => {
    gateway.respondStream = async (input) => {
      if (input.uniqueModelId === 'cherryai-subscription::flash') {
        return {
          fullStream: (async function* () {
            yield { type: 'start' as const }
            yield { type: 'error' as const, error: upstreamFailure }
          })() as never,
          endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
          adapter: 'anthropic',
          providerOptionsKey: 'anthropic',
          replayRouteId: 'route-cloud',
          requiresPlainToolReasoning: false
        }
      }
      return streamTextResult('From reserve after stream error')
    }

    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, cloud, cloudModel('auto'))
    const reply = await binding.modelRuntime.completeSimple(
      binding.model,
      normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })
    )

    expect(gateway.captured.map((item) => item.uniqueModelId)).toEqual([
      'cherryai-subscription::flash',
      'cherryai-subscription::reserve'
    ])
    expect(reply.errorMessage).toBeUndefined()
    expect(reply.content).toEqual([expect.objectContaining({ type: 'text', text: 'From reserve after stream error' })])
    expect(reply.model).toBe('cherryai-subscription:reserve')
    expect(commit).toHaveBeenCalledWith('cherryai-subscription::reserve')
  })

  it('does not switch to the reserve model when an eligible SDK error part arrives after content has flowed', async () => {
    gateway.respondStream = async () => ({
      fullStream: (async function* () {
        yield { type: 'start' as const }
        yield { type: 'text-start' as const, id: 't1' }
        yield { type: 'text-delta' as const, id: 't1', text: 'Partial answer' }
        yield { type: 'error' as const, error: upstreamFailure }
      })() as never,
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      adapter: 'anthropic',
      providerOptionsKey: 'anthropic',
      replayRouteId: 'route-cloud',
      requiresPlainToolReasoning: false
    })

    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, cloud, cloudModel('auto'))
    const reply = await binding.modelRuntime.completeSimple(
      binding.model,
      normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })
    )

    expect(gateway.captured.map((item) => item.uniqueModelId)).toEqual(['cherryai-subscription::flash'])
    expect(reply.stopReason).toBe('error')
    expect(reply.errorMessage).toBe('UPSTREAM_UNAVAILABLE')
    expect(commit).toHaveBeenCalledWith('cherryai-subscription::flash')
  })

  it('does not switch to the reserve model when aborted during stream iteration', async () => {
    const controller = new AbortController()
    gateway.respondStream = async () => ({
      fullStream: (async function* () {
        yield { type: 'start' as const }
        controller.abort()
        yield { type: 'error' as const, error: upstreamFailure }
      })() as never,
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      adapter: 'anthropic',
      providerOptionsKey: 'anthropic',
      replayRouteId: 'route-cloud',
      requiresPlainToolReasoning: false
    })

    const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, cloud, cloudModel('auto'))
    const reply = await binding.modelRuntime.completeSimple(
      binding.model,
      normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }),
      { signal: controller.signal }
    )

    expect(gateway.captured.map((item) => item.uniqueModelId)).toEqual(['cherryai-subscription::flash'])
    expect(reply.stopReason).toBe('aborted')
    expect(commit).not.toHaveBeenCalled()
  })
})

it('pins the resolved Anthropic endpoint through AiService when CherryIN defaults to OpenAI chat completions', async () => {
  const cherryin = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'cherryin',
    name: 'CherryIN',
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        adapterFamily: 'cherryin',
        baseUrl: 'https://open.cherryin.net'
      },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        adapterFamily: 'cherryin',
        baseUrl: 'https://open.cherryin.net'
      }
    }
  })
  const claudeModel = ModelSchema.parse({
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true,
    id: 'cherryin::anthropic/claude-fable-5.2',
    providerId: 'cherryin',
    name: 'Claude Fable 5.2',
    apiModelId: 'anthropic/claude-fable-5.2',
    // Anthropic Messages is already first, with OpenAI Chat Completions also listed.
    endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    maxOutputTokens: 8192,
    capabilities: []
  })
  registerGatewayModels(cherryin, [claudeModel])

  const requestedUrls: string[] = []
  gateway.wireFetch = async (input) => {
    requestedUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"anthropic/claude-fable-5.2","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello from Anthropic"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      ''
    ].join('\n')
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  const binding = await createPiGatewayModelBinding({ sessionId: 'session-cherryin' }, cherryin, claudeModel)
  const reply = await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })
  )

  expect(reply.errorMessage).toBeUndefined()
  expect(reply.stopReason).toBe('stop')
  expect(reply.content).toEqual([expect.objectContaining({ type: 'text', text: 'Hello from Anthropic' })])
  expect(gateway.captured[0]?.resolvedModel?.model.endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
  expect(requestedUrls[0]).toContain('/messages')
})
