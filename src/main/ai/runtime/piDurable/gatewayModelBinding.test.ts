import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { normalizeContext } from '@earendil-works/pi-ai'
import type { Message } from '@earendil-works/pi-ai'
import { CompactionEntry, Harness, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { obj } from '@earendil-works/pi-schema'
import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { ENDPOINT_TYPE, type Model, ModelSchema } from '@shared/data/types/model'
import { type AuthConfig, type Provider, ProviderSchema } from '@shared/data/types/provider'
import { getRawModelId } from '@shared/utils/model'

import { resolveEffectiveEndpoint } from '../../provider/endpoint'
import { resolveReplayRouteId } from '../../provider/sdkConfig'
import { createPiGatewayModelBinding } from './gatewayModelBinding'
import type { ReplayAssistantMessage } from './replayHistory'

const dbh = setupTestDatabase()

function registerGatewayModels(provider: Provider, models: Model[], authConfig?: AuthConfig) {
  dbh.db
    .insert(userProviderTable)
    .values({
      providerId: provider.id,
      name: provider.name,
      isEnabled: true,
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
  requests: [] as { api: string; body: unknown }[]
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    ...defaultServiceInstances,
    ApiGatewayService: {
      createAgentObjectTransports: (input: { headers?: Record<string, string | null>; reasoningEffort?: string }) =>
        Object.fromEntries(
          ['anthropic-messages', 'openai-completions', 'openai-responses', 'google-generative-ai'].map((api) => [
            api,
            async (body: unknown) => {
              gateway.requests.push({ api, body })
              if (!gateway.baseUrl) throw new Error('request capture')
              const request = body as { model: string; contents?: unknown; config?: Record<string, unknown> }
              const path =
                api === 'anthropic-messages'
                  ? '/v1/messages'
                  : api === 'openai-responses'
                    ? '/v1/responses'
                    : api === 'google-generative-ai'
                      ? '/v1beta/models/' + request.model + ':streamGenerateContent?alt=sse'
                      : '/v1/chat/completions'
              const headers = new Headers()
              for (const [name, value] of Object.entries(input.headers ?? {}))
                if (value !== null) headers.set(name, value)
              headers.set('x-cherry-reasoning-effort', input.reasoningEffort ?? 'default')
              const response = await fetch(gateway.baseUrl + path, {
                method: 'POST',
                headers,
                body: JSON.stringify(
                  api === 'google-generative-ai' ? { contents: request.contents, ...request.config } : body
                )
              })
              if (!response.ok) throw new Error(await response.text())
              const values = (await response.text())
                .split('\n')
                .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
                .map((line) => JSON.parse(line.slice(6)))
              return {
                status: response.status,
                headers: response.headers,
                events: (async function* () {
                  yield* values
                })()
              }
            }
          ])
        ),
      getAgentSessionUsageHeaders: (id: string) => ({ 'x-cherry-agent-session-id': id })
    }
  }
  return mockApplicationFactory(overrides)
})

beforeEach(() => {
  gateway.requests.length = 0
  gateway.baseUrl = ''
  const getPath = vi.mocked(application.getPath).getMockImplementation()!
  vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
    key === 'feature.provider_registry.data' && filename
      ? resolve(process.cwd(), 'packages/provider-registry/data', filename)
      : getPath(key, filename)
  )
  providerRegistryService.clearCache()
})

afterEach(() => {
  vi.restoreAllMocks()
  providerRegistryService.clearCache()
})

it.each([
  ['anthropic-messages', 'anthropic', '/v1/messages', { expected: 8192 }],
  ['openai-chat-completions', 'openai-compatible', '/v1/chat/completions', { expected: undefined }],
  ['openai-chat-completions', 'openai-compatible', '/v1/chat/completions', { model: 32768, expected: 32768 }],
  ['openai-chat-completions', 'openai-compatible', '/v1/chat/completions', { call: 4096, expected: 4096 }],
  [undefined, 'openai-compatible', '/v1/chat/completions', { expected: undefined }],
  [undefined, 'openai-compatible', '/v1/chat/completions', { model: 32768, expected: 32768 }],
  [undefined, 'openai-compatible', '/v1/chat/completions', { call: 4096, expected: 4096 }],
  ['openai-responses', 'openai', '/v1/responses', { expected: undefined }],
  ['openai-responses', 'openai', '/v1/responses', { call: 12000, expected: 12000 }],
  ['google-generate-content', 'google', '/v1beta/', { expected: undefined }],
  ['google-generate-content', 'google', '/v1beta/', { call: 12000, expected: 12000 }],
  ['openai-chat-completions', 'azure', '/v1/chat/completions'],
  ['openai-responses', 'azure-responses', '/v1/chat/completions'],
  ['anthropic-messages', 'bedrock', '/v1/chat/completions'],
  ['google-generate-content', 'google-vertex', '/v1/chat/completions'],
  ['anthropic-messages', 'google-vertex-anthropic', '/v1/chat/completions'],
  ['ollama-chat', 'ollama', '/v1/chat/completions']
] as const)('routes %s / %s through %s (%j)', async (endpointType, adapterFamily, path, budget?) => {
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
  const reply = await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] }),
    { maxTokens: budget && 'call' in budget ? budget.call : undefined }
  )
  expect(gateway.requests, reply.errorMessage).toHaveLength(1)
  expect(gateway.requests[0].api).toBe(
    path.includes('messages')
      ? 'anthropic-messages'
      : path.includes('responses')
        ? 'openai-responses'
        : path.includes('v1beta')
          ? 'google-generative-ai'
          : 'openai-completions'
  )
  expect(gateway.requests[0].body).toMatchObject({ model: 'route-fixture:wire-model' })
  if (budget) {
    const body = JSON.parse(JSON.stringify(gateway.requests[0].body))
    expect(
      body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? body.config?.maxOutputTokens
    ).toBe(budget.expected)
  }
  if (budget && budget.expected === undefined) expect(binding.model.maxTokens).toBe(0)
})

it.each(['grok-cli', 'openai-codex'])('registers %s OAuth models with internal credentials', async (providerId) => {
  gateway.baseUrl = 'http://127.0.0.1:23333'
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
  gateway.baseUrl = 'http://127.0.0.1:23333'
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

it.each([{ capabilities: ['image-recognition'] }, { capabilities: [], inputModalities: ['image'] }])(
  'registers image and capacity facts used by native execution',
  async (imageSupport) => {
    gateway.baseUrl = 'http://127.0.0.1:23333'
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
  }
)

it.each([
  { dialect: { streamOptions: false }, expected: false },
  { dialect: { streamOptions: true }, expected: true },
  { dialect: {}, expected: true }
])('maps endpoint streamOptions to pi supportsUsageInStreaming ($expected)', async ({ dialect, expected }) => {
  gateway.baseUrl = 'http://127.0.0.1:23333'
  const provider = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'stream-usage-fixture',
    name: 'Fixture',
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: { 'openai-chat-completions': { adapterFamily: 'openai-compatible', dialect } }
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
  const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
  expect(binding.model.api).toBe('openai-completions')
  expect((binding.model as unknown as { compat?: Record<string, unknown> }).compat).toMatchObject({
    supportsUsageInStreaming: expected
  })
})

it('does not set supportsUsageInStreaming for non-completions protocols', async () => {
  gateway.baseUrl = 'http://127.0.0.1:23333'
  const provider = ProviderSchema.parse({
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    id: 'stream-usage-responses',
    name: 'Fixture',
    reportsActualCost: false,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
    endpointConfigs: { 'openai-responses': { adapterFamily: 'openai', dialect: { streamOptions: false } } }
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
  const binding = await createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)
  expect(binding.model.api).toBe('openai-responses')
  expect((binding.model as unknown as { compat?: Record<string, unknown> }).compat ?? {}).not.toHaveProperty(
    'supportsUsageInStreaming'
  )
})

it.each(['custom:anthropic', 'claude-code'])('rejects an unroutable provider %s', async (providerId) => {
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
  await expect(createPiGatewayModelBinding({ sessionId: 'session-1' }, provider, model)).rejects.toThrow(
    'cannot be routed through the internal gateway'
  )
})

it('preserves a per-call output cap when native reasoning disagrees with the gateway selection', async () => {
  const requests: { maxTokens: number; thinkingBudget?: number; reasoning?: string }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push({
      maxTokens: body.max_tokens,
      thinkingBudget: body.thinking?.budget_tokens,
      reasoning: req.headers['x-cherry-reasoning-effort']?.toString()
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
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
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
    { sessionId: 'session-1', reasoningEffort: 'ultra' },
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
  expect(requests).toEqual([{ maxTokens: 256, thinkingBudget: undefined, reasoning: 'ultra' }])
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
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })
    const model = ModelSchema.parse({
      id: 'google-fixture::gemini-4-argon',
      providerId: provider.id,
      name: 'Gemini fixture',
      apiModelId: 'gemini-4-argon',
      capabilities: [],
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
    expect(result.stopReason).toBe('stop')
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
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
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
      body: { model: 'local:wire-name', messages: [{ role: 'user', content: 'Hello' }] }
    }
  ])
  const childAnswer = await child.modelRuntime.completeSimple(
    child.model,
    normalizeContext({ messages: [{ role: 'user', content: 'Child task', timestamp: 2 }] }),
    { sessionId: 'child-session' }
  )
  expect(childAnswer.stopReason).toBe('stop')
  expect(requests[1]).toMatchObject({ body: { model: 'local:child-wire' } })
  const prediction = await binding.modelRuntime.completeSimple(
    binding.model,
    normalizeContext({ messages: [{ role: 'user', content: 'Predict', timestamp: 3 }] }),
    { sessionId: 'native-child', readOnlyFork: true, skipCacheWrite: true, disableContinuation: true }
  )
  expect(prediction.stopReason).toBe('stop')
  expect(requests[2]).toMatchObject({ body: { model: 'local:wire-name' } })

  expect(usages).toEqual([{ sessionId: 'native-child', responseId: 'r', tokens: 15 }])
})

// A direct-provider replay workaround must not invent a thinking signature from a gateway message ID.
it.each([false, true])('replays CherryIN thinking only when present (empty signature: %s)', async (hasThinking) => {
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
          model: 'cherryin:anthropic/claude-sonnet-4.6',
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
    id: 'cherryin',
    name: 'CherryIN',
    reportsActualCost: false,
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {}
  })
  const model = ModelSchema.parse({
    id: 'cherryin::anthropic/claude-sonnet-4.6',
    providerId: 'cherryin',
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
            provider: 'cherryin',
            model: binding.model.id,
            responseId: 'msg_gateway_generated_id',
            content: [
              ...(hasThinking ? [{ type: 'thinking' as const, thinking: 'Read the file', thinkingSignature: '' }] : []),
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
})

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
  expect(gateway.requests).toHaveLength(1)
  expect(gateway.requests[0].api).toBe('anthropic-messages')
  expect(gateway.requests[0].body).toMatchObject({ model: 'switch-fixture:deepseek-flash' })
  expect(JSON.stringify(gateway.requests[0].body)).not.toContain('Plain reasoning')

  // A bound signature still pins back to the origin model.
  gateway.requests.length = 0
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
  expect(gateway.requests).toHaveLength(1)
  expect(gateway.requests[0].api).toBe('openai-completions')
  expect(gateway.requests[0].body).toMatchObject({ model: 'switch-fixture:deepseek-v4.1-flash' })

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
  gateway.requests.length = 0
  await targetBinding.modelRuntime.completeSimple(targetBinding.model, multiStepContext)
  expect(gateway.requests).toHaveLength(1)
  expect(gateway.requests[0].api).toBe('anthropic-messages')
  expect(gateway.requests[0].body).toMatchObject({ model: 'switch-fixture:deepseek-flash' })
  expect(JSON.stringify(gateway.requests[0].body)).not.toContain('Plain reasoning')
  expect(JSON.stringify(gateway.requests[0].body)).toContain('anth-sig')

  gateway.requests.length = 0
  await thirdBinding.modelRuntime.completeSimple(thirdBinding.model, multiStepContext)
  expect(gateway.requests).toHaveLength(1)
  expect(gateway.requests[0].body).toMatchObject({ model: 'switch-fixture:deepseek-flash' })
})

it('measures the final OpenAI tool-loop response across SQLite reopen after compaction', async () => {
  const wireModel = 'deepseek-v4.1-flash'
  const responses = [
    { content: 'History one', tokens: 100 },
    { content: 'History two', tokens: 200 },
    { content: 'History summary', tokens: 300 },
    { tokens: 588_934 },
    { content: 'Final answer', tokens: 136_254 }
  ]
  let responseIndex = 0
  const server = createServer((req, res) => {
    req.resume()
    const index = responseIndex++
    const response = responses[index]
    if (!response) {
      res.writeHead(500).end()
      return
    }
    const isTool = response.content === undefined
    const delta = isTool
      ? {
          reasoning_content: 'Use the fixture tool',
          tool_calls: [
            {
              index: 0,
              id: 'call_read',
              type: 'function',
              function: { name: 'read_fixture', arguments: '{}' }
            }
          ]
        }
      : { content: response.content }
    const event = {
      id: 'response-' + index,
      model: wireModel,
      choices: [{ index: 0, delta, finish_reason: isTool ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: response.tokens - 5, completion_tokens: 5, total_tokens: response.tokens }
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(event)}

data: [DONE]

`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test listener')
  gateway.baseUrl = `http://127.0.0.1:${address.port}`
  const provider = ProviderSchema.parse({
    id: 'opencode',
    name: 'OpenCode',
    reportsActualCost: false,
    isEnabled: true,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai-compatible' } }
  })
  const model = ModelSchema.parse({
    id: `opencode::${wireModel}`,
    providerId: provider.id,
    name: wireModel,
    apiModelId: wireModel,
    capabilities: ['function-call', 'reasoning'],
    contextWindow: 1_048_576,
    maxOutputTokens: 393_216,
    isEnabled: true,
    isHidden: false,
    supportsStreaming: true
  })
  registerGatewayModels(provider, [model])
  const binding = await createPiGatewayModelBinding({ sessionId: 'restart-fixture' }, provider, model)
  const registry = createRegistry()
  let toolRuns = 0
  registry.install(
    defineExtension({
      name: 'restart-fixture',
      tools: [
        defineTool({
          name: 'read_fixture',
          description: 'Read the restart fixture',
          parameters: obj({}),
          replay: 'safe',
          execute: async () => {
            toolRuns++
            return { output: [{ type: 'text', text: 'fixture result' }] }
          }
        })
      ]
    })
  )
  const directory = await mkdtemp(join(tmpdir(), 'pi-gateway-restart-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const open = async () => {
    const native = await Harness.open(
      await openNodeSqliteStorage(join(directory, 'durable.db')),
      {
        models: binding.modelRuntime,
        registry,
        settings: { compaction: { enabled: false, keepRecentTokens: 1 } }
      },
      context
    )
    return native
  }
  const native = await open()
  let id
  let before
  try {
    const root = await native.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: { model: { provider: binding.model.provider, modelId: binding.model.id } }
      },
      context
    )
    id = root.id
    const send = async (content: string) => {
      await root.submit({ type: 'input', content, whenBusy: 'followUp' }, context)
      await root.waitForIdle(context)
    }
    await send('First research question')
    await send('Second research question')
    await native.waitForTask(await root.compact(undefined, context), context)
    const entries = await root.entries({}, 100, undefined, context)
    expect(JSON.stringify(entries)).toContain(CompactionEntry.kind)
    await send('Read the fixture and give a final answer')
    before = await root.contextUsage(context)
    const assistant = before?.messages.filter((entry) => entry.role === 'assistant')
    expect(assistant?.slice(-2).map((entry) => entry.usage.totalTokens)).toEqual([588_934, 136_254])
    expect(assistant?.at(-2)?.content.some((part) => part.type === 'thinking')).toBe(true)
    expect(toolRuns).toBe(1)
  } finally {
    await native.close(context)
  }
  const reopened = await open()
  try {
    const root = (await reopened.conversation(id, context))!
    const after = await root.contextUsage(context)
    expect([before?.tokens, after?.tokens]).toEqual([136_254, 136_254])
    expect(responseIndex).toBe(responses.length)
  } finally {
    await reopened.close(context)
  }
})
