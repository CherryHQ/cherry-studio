import { resolve } from 'node:path'

import Anthropic from '@anthropic-ai/sdk'
import type { Message, MessageCreateParamsNonStreaming, MessageParam } from '@anthropic-ai/sdk/resources/messages'
import { InMemoryCredentialStore, normalizeContext } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { obj, opt, str } from '@earendil-works/pi-schema'
import { setupTestDatabase } from '@test-helpers/db'
import { tempDir } from '@test-helpers/piGateway'
import { createTestBehavior } from '@test-helpers/piTestSupport'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { type InputState, type RuntimeMessage, runtimeId } from '@cherrystudio/agent-runtime'
import { createPiDurableRuntime, type PiDurableThreadHandle } from '@cherrystudio/agent-runtime-pi-durable'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { nativeOutcomeTerminal } from '@main/ai/agentSession/nativeSubmission'
import { AiService } from '@main/ai/AiService'
import { clearOutboundMediaVariantCacheForTest } from '@main/ai/messages/outboundMediaBudget'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { createPiGatewayModelBinding } from '@main/ai/runtime/piDurable/gatewayModelBinding'
import { loadPiApiStreamSimple } from '@main/ai/runtime/piDurable/piSdk'
import { wrapSteerReminder } from '@main/ai/steerReminder'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import type * as CustomFetch from '@main/ai/utils/customFetch'
import { serializeError } from '@main/ai/utils/serializeError'
import { BaseService } from '@main/core/lifecycle'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { ProviderSettings } from '@shared/data/types/provider'
import { classifyErrorCategory } from '@shared/utils/errorCategory'

import type { ApiGatewayService } from '../ApiGatewayService'
import { createGatewayObjectTransports } from '../objectStream'
import { processMessage } from '../proxyStream'
import { AGENT_CONTINUATION_TEXT } from '../utils/agentContinuation'

const mocks = vi.hoisted(() => ({
  internal: true,
  activeTurn: true,
  sessionId: 'agent-session',
  transport: vi.fn<typeof fetch>(),
  manager: undefined as AiStreamManager | undefined,
  ai: undefined as AiService | undefined
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    ...defaultServiceInstances,
    AiStreamManager: {
      streamPrompt: (input: Parameters<AiStreamManager['streamPrompt']>[0]) => mocks.manager!.streamPrompt(input),
      abort: (id: string) => mocks.manager!.abort(id, 'client disconnected')
    },
    AiService: { streamText: (input: Parameters<AiService['streamText']>[0]) => mocks.ai!.streamText(input) },
    ApiGatewayService: {
      isInternalRequest: () => mocks.internal,
      getAgentSessionId: () => (mocks.internal ? mocks.sessionId : undefined),
      getCredentialScope: () => undefined,
      createAgentObjectTransports: (input: Parameters<ApiGatewayService['createAgentObjectTransports']>[0]) => {
        const requestHeaders = new Headers()
        for (const [name, value] of Object.entries(input.headers ?? {})) {
          if (value !== null) requestHeaders.set(name, value)
        }
        return createGatewayObjectTransports({
          requestHeaders,
          agentContext: {
            agentSessionId: input.sessionId || mocks.sessionId,
            agentContextId: input.agentContextId,
            cacheSessionId: input.cacheSessionId,
            replayRouteId: input.replayRouteId,
            omitGeminiSignaturesFor: input.omitGeminiSignaturesFor,
            geminiToolSignatures: input.geminiToolSignatures,
            reasoningEffort: input.reasoningEffort ?? 'default',
            serviceTier: input.serviceTier,
            fastMode: input.fastMode === true,
            onRetryEvent: input.onRetryEvent,
            onModelTransportFailure: input.onModelTransportFailure,
            resolveUsage: () =>
              mocks.internal && mocks.activeTurn
                ? { agentSessionId: mocks.sessionId, assistantMessageId: 'answer', source: null }
                : undefined
          }
        })
      },
      resolveAgentSessionUsage: () =>
        mocks.internal && mocks.activeTurn
          ? { agentSessionId: mocks.sessionId, assistantMessageId: 'answer', source: null }
          : undefined
    }
  }
  return mockApplicationFactory(overrides)
})
vi.mock('@main/ai/utils/customFetch', async (original) => ({
  ...(await original<typeof CustomFetch>()),
  customFetch: mocks.transport
}))

function anthropicResponse(tool: boolean): Response {
  const blocks = tool
    ? ([
        { type: 'thinking', thinking: 'Check the tool', signature: 'native-signature' },
        { type: 'tool_use', id: 'tool-1', name: 'echo', input: { value: 7 } }
      ] as const)
    : ([{ type: 'text', text: 'Done' }] as const)
  const events: unknown[] = [
    {
      type: 'message_start',
      message: {
        id: tool ? 'native-1' : 'native-2',
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'wire-model',
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 }
      }
    }
  ]
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'tool_use') {
      events.push(
        { type: 'content_block_start', index, content_block: { ...block, input: {} } },
        { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"value":7}' } }
      )
    } else if (block.type === 'thinking') {
      events.push(
        { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } },
        { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } }
      )
    } else {
      events.push(
        { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }
      )
    }
    events.push({ type: 'content_block_stop', index })
  }
  events.push(
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' }
  )
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' }
  })
}

async function request(
  messages: MessageParam[],
  stream = false,
  overrides: Partial<MessageCreateParamsNonStreaming> = {}
): Promise<Message> {
  const client = new Anthropic({
    apiKey: 'internal-key',
    baseURL: 'http://gateway.test',
    maxRetries: 0,
    fetch: async (_url, init) =>
      processMessage({
        params: JSON.parse(String(init?.body)),
        inputFormat: 'anthropic',
        outputFormat: 'anthropic',
        requestHeaders: new Headers(init?.headers)
      })
  })
  const params: MessageCreateParamsNonStreaming = {
    model: 'wire:wire-model',
    max_tokens: 2048,
    thinking: { type: 'enabled', budget_tokens: 1024 },
    tools: [{ name: 'echo', input_schema: { type: 'object', properties: { value: { type: 'number' } } } }],
    messages,
    ...overrides
  }
  return stream ? client.messages.stream(params).finalMessage() : client.messages.create(params)
}

describe('internal Anthropic agent through the production gateway and SDK', () => {
  const dbh = setupTestDatabase()
  beforeEach(() => {
    BaseService.resetInstances()
    mocks.internal = true
    mocks.activeTurn = true
    mocks.sessionId = 'agent-session'
    mocks.manager = new AiStreamManager()
    mocks.ai = new AiService()
    mocks.transport.mockReset()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'agent-workspace', name: 'Workspace', path: '/workspace', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'agent-session', name: 'Session', workspaceId: 'agent-workspace', orderKey: 'a0' })
      .run()
    prepareClaudeBranch('agent-session', '/workspace/.claude')
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : getPath(key, file)
    )
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'upstream-key', key: 'upstream-secret', isEnabled: true }],
        providerSettings: { extraHeaders: { 'X-Upstream': 'provider-header' } },
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://anthropic.test/v1' },
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.test/v1' },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://google.test/v1beta', adapterFamily: 'google' },
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://openai.test/v1' }
        },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'wire::wire-model',
        providerId: 'wire',
        modelId: 'wire-model',
        name: 'Wire model',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
        pricing: { input: { perMillionTokens: 2, currency: 'USD' }, output: { perMillionTokens: 4, currency: 'USD' } }
      })
      .run()
  })
  afterEach(() => vi.restoreAllMocks())

  function addModel(modelId: string, endpointType: (typeof ENDPOINT_TYPE)[keyof typeof ENDPOINT_TYPE]) {
    dbh.db
      .insert(userModelTable)
      .values({
        id: `wire::${modelId}`,
        providerId: 'wire',
        modelId,
        name: modelId,
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a1',
        endpointTypes: [endpointType]
      })
      .run()
  }

  const cacheModelId = 'claude-opus-5-5'
  const bareCache = { type: 'ephemeral' } as const
  const shortCache = { type: 'ephemeral', ttl: '5m' } as const
  const longCache = { type: 'ephemeral', ttl: '1h' } as const
  const cacheSettings = {
    enabled: true,
    tokenThreshold: 1024,
    cacheLastNMessages: 2,
    cacheSystemMessage: true,
    ttl: '1h'
  } as const
  const toolSchema = { type: 'object', properties: { value: { type: 'string' } } } as const

  function setUpCacheRequest(cacheControl: ProviderSettings['cacheControl']) {
    addModel(cacheModelId, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    dbh.db
      .update(userProviderTable)
      .set({ providerSettings: { cacheControl } })
      .where(eq(userProviderTable.providerId, 'wire'))
      .run()
    mocks.transport.mockImplementation(async () => anthropicResponse(false))
  }

  type Breakpoint = { position: string; value: NonNullable<MessageCreateParamsNonStreaming['cache_control']> }

  function expectOutboundBreakpoints(expected: Breakpoint[]) {
    const captured = mocks.transport.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: init?.method,
      body: JSON.parse(String(init?.body)) as MessageCreateParamsNonStreaming
    }))
    expect(captured).toHaveLength(1)
    expect(captured[0].method).toBe('POST')
    expect(new URL(captured[0].url).pathname).toBe('/v1/messages')
    const { body } = captured[0]
    const actual: Array<{ position: string; value: unknown }> = []
    function collect(position: string, block: { cache_control?: MessageCreateParamsNonStreaming['cache_control'] }) {
      if (block.cache_control !== undefined) actual.push({ position, value: block.cache_control })
    }
    collect('cache_control', body)
    body.tools?.forEach((tool, index) => collect(`tools[${index}]`, tool))
    if (Array.isArray(body.system)) {
      body.system.forEach((block, index) => collect(`system[${index}]`, block))
    }
    body.messages.forEach(({ content }, messageIndex) => {
      if (Array.isArray(content)) {
        content.forEach((block, blockIndex) => {
          if ('cache_control' in block) collect(`messages[${messageIndex}].content[${blockIndex}]`, block)
        })
      }
    })
    expect(actual).toEqual(expected)
    return body
  }

  it('applies configured 1h cache ttl to tools, system and message breakpoints on internal HTTP Anthropic agent requests', async () => {
    setUpCacheRequest(cacheSettings)
    await request([{ role: 'user', content: [{ type: 'text', text: 'Say hello', cache_control: bareCache }] }], false, {
      model: `wire:${cacheModelId}`,
      tools: [
        { name: 'lookup', input_schema: toolSchema },
        { name: 'echo', input_schema: toolSchema, cache_control: bareCache }
      ],
      system: [
        { type: 'text', text: 'You can use tools', cache_control: bareCache },
        { type: 'text', text: 'Keep the answer short' }
      ]
    })
    const body = expectOutboundBreakpoints([
      { position: 'tools[1]', value: longCache },
      { position: 'system[0]', value: longCache },
      { position: 'messages[0].content[0]', value: longCache }
    ])
    expect(body.cache_control).toBeUndefined()
    expect(body.tools?.[0].cache_control).toBeUndefined()
    expect(Array.isArray(body.system) && body.system[1].cache_control).toBeUndefined()
  })

  it('keeps Command Code sessions across HTTP and Pi Durable without active usage', async () => {
    mocks.activeTurn = false
    dbh.db
      .update(userProviderTable)
      .set({ presetProviderId: 'commandcode' })
      .where(eq(userProviderTable.providerId, 'wire'))
      .run()
    addModel(cacheModelId, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    mocks.transport.mockImplementation(async () => anthropicResponse(false))
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'other-session', name: 'Other', workspaceId: 'agent-workspace', orderKey: 'a1' })
      .run()
    prepareClaudeBranch('other-session', '/workspace/.claude')
    for (const sessionId of ['agent-session', 'other-session']) {
      mocks.sessionId = sessionId
      await request([{ role: 'user', content: 'Hi' }], false, { model: 'wire:' + cacheModelId })
      const binding = await createPiGatewayModelBinding(
        { sessionId },
        providerService.getByProviderId('wire'),
        modelService.getByKey('wire', cacheModelId)
      )
      const context = normalizeContext({ messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] })
      const result = await binding.modelRuntime.streamSimple(binding.model, context, {}).result()
      expect(result.stopReason).toBe('stop')
    }
    expect(
      mocks.transport.mock.calls.map(([, init]) => new Headers(init?.headers).get('CommandCode-Session-Id'))
    ).toEqual(['agent-session', 'agent-session', 'other-session', 'other-session'])
  })

  it('applies configured 1h cache ttl to Pi Durable anthropic-messages breakpoints through object transport', async () => {
    setUpCacheRequest(cacheSettings)
    const binding = await createPiGatewayModelBinding(
      { sessionId: mocks.sessionId },
      providerService.getByProviderId('wire'),
      modelService.getByKey('wire', cacheModelId)
    )
    const context = normalizeContext({
      systemPrompt: 'You can use tools',
      tools: [{ name: 'echo', description: 'Echo a value', parameters: obj({ value: str() }) }],
      messages: [{ role: 'user', content: 'Say hello', timestamp: 1 }]
    })
    const result = await binding.modelRuntime.streamSimple(binding.model, context, { cacheRetention: 'short' }).result()
    expect(result.stopReason).toBe('stop')
    const body = expectOutboundBreakpoints([
      { position: 'tools[0]', value: longCache },
      { position: 'system[0]', value: longCache },
      { position: 'messages[0].content[0]', value: longCache }
    ])
    expect(body.cache_control).toBeUndefined()
  })

  const mixedBreakpoints = [shortCache, bareCache, shortCache] as const

  it.each([
    {
      case: 'explicit 1h upgrades bare and 5m markers including top-level 4th breakpoint',
      settings: cacheSettings,
      topLevel: { incoming: bareCache, expected: longCache },
      incoming: mixedBreakpoints,
      expected: [longCache, longCache, longCache]
    },
    {
      case: 'explicit 5m strips ttl from incoming 1h and bare markers',
      settings: { enabled: true, tokenThreshold: 1024, ttl: '5m' },
      incoming: [longCache, longCache, bareCache],
      expected: [bareCache, bareCache, bareCache]
    },
    {
      case: 'disabled (enabled: false) preserves incoming markers even when ttl is 1h',
      settings: { ...cacheSettings, enabled: false },
      incoming: mixedBreakpoints,
      expected: mixedBreakpoints
    },
    {
      case: 'legacy disabled (tokenThreshold: 0) preserves incoming markers even when ttl is 1h',
      settings: { ...cacheSettings, tokenThreshold: 0 },
      incoming: mixedBreakpoints,
      expected: mixedBreakpoints
    },
    {
      case: 'external gateway caller (internal=false) preserves incoming markers even when provider ttl is 1h',
      settings: cacheSettings,
      external: true,
      incoming: mixedBreakpoints,
      expected: mixedBreakpoints
    }
  ] as const)(
    'enforces cache ttl precedence, top-level 4-breakpoint fidelity, and external isolation on Anthropic messages ($case)',
    async (scenario) => {
      setUpCacheRequest(scenario.settings)
      mocks.internal = !('external' in scenario && scenario.external)
      const topLevel = 'topLevel' in scenario ? scenario.topLevel : undefined
      const [toolCache, systemCache, messageCache] = scenario.incoming
      await request(
        [{ role: 'user', content: [{ type: 'text', text: 'Say hello', cache_control: messageCache }] }],
        false,
        {
          model: `wire:${cacheModelId}`,
          cache_control: topLevel?.incoming,
          tools: [{ name: 'echo', input_schema: toolSchema, cache_control: toolCache }],
          system: [{ type: 'text', text: 'You can use tools', cache_control: systemCache }]
        }
      )
      const [expectedTool, expectedSystem, expectedMessage] = scenario.expected
      const body = expectOutboundBreakpoints([
        ...(topLevel ? [{ position: 'cache_control', value: topLevel.expected }] : []),
        { position: 'tools[0]', value: expectedTool },
        { position: 'system[0]', value: expectedSystem },
        { position: 'messages[0].content[0]', value: expectedMessage }
      ])
      expect(body.cache_control).toEqual(topLevel?.expected)
    }
  )

  it('streams a Chat Write argument to an Anthropic SDK caller while the upstream is paused', async () => {
    addModel('streamed-write', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    let upstream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        upstream = controller
      }
    })
    const encoder = new TextEncoder()
    const enqueue = (delta: object, finish_reason: string | null = null) => {
      upstream.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id: 'chatcmpl-write',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'streamed-write',
            choices: [{ index: 0, delta, finish_reason }]
          })}\n\n`
        )
      )
    }
    mocks.transport.mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    enqueue({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'call_write',
          type: 'function',
          function: { name: 'Write', arguments: '{"content":"first chapter' }
        }
      ]
    })
    const client = new Anthropic({
      apiKey: 'internal-key',
      baseURL: 'http://gateway.test',
      maxRetries: 0,
      fetch: async (_url, init) =>
        processMessage({
          params: JSON.parse(String(init?.body)),
          inputFormat: 'anthropic',
          outputFormat: 'anthropic',
          requestHeaders: new Headers(init?.headers)
        })
    })
    const stream = await client.messages.create({
      model: 'wire:streamed-write',
      max_tokens: 256,
      stream: true,
      messages: [{ role: 'user', content: 'Write a chapter' }],
      tools: [{ name: 'Write', input_schema: { type: 'object', properties: { content: { type: 'string' } } } }]
    })
    const iterator = stream[Symbol.asyncIterator]()
    try {
      expect((await iterator.next()).value).toMatchObject({ type: 'message_start' })
      expect((await iterator.next()).value).toMatchObject({
        type: 'content_block_start',
        content_block: { type: 'tool_use', id: 'call_write', name: 'Write' }
      })
      expect((await iterator.next()).value).toMatchObject({
        type: 'content_block_delta',
        delta: { type: 'input_json_delta', partial_json: '{"content":"first chapter' }
      })
      enqueue({ tool_calls: [{ index: 0, function: { arguments: ' done"}' } }] })
      enqueue({}, 'tool_calls')
      upstream.enqueue(encoder.encode('data: [DONE]\n\n'))
      upstream.close()
      expect((await iterator.next()).value).toMatchObject({
        type: 'content_block_delta',
        delta: { type: 'input_json_delta', partial_json: ' done"}' }
      })
      expect((await iterator.next()).value).toMatchObject({ type: 'content_block_stop' })
      expect((await iterator.next()).value).toMatchObject({ type: 'message_delta', delta: { stop_reason: 'tool_use' } })
    } finally {
      await iterator.return?.()
    }
  })

  it('streams a non-strict tool with an oversized maxLength through the CherryIN Chat Completions gateway', async () => {
    const model = 'cherryin-chat-model'
    addModel(model, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    dbh.db
      .update(userProviderTable)
      .set({
        presetProviderId: 'cherryin',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://cherryin.test/v1', adapterFamily: 'cherryin' }
        }
      })
      .where(eq(userProviderTable.providerId, 'wire'))
      .run()

    const parameters = { type: 'object', properties: { script: { type: 'string', maxLength: 10_001 } } }
    const sentParameters: Array<typeof parameters> = []
    mocks.transport.mockImplementation(async (_url, init) => {
      const { tools } = JSON.parse(String(init?.body))
      const schema: typeof parameters = tools[0].function.parameters
      sentParameters.push(schema)
      if (schema.properties.script.maxLength > 10_000) {
        return Response.json(
          {
            error: { message: "tools[0].parameters: 'maxLength' must not exceed 10000.", code: 'invalid_request_error' }
          },
          { status: 400 }
        )
      }
      const chunk = {
        id: 'cherryin-result',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta: { content: 'Model answer' }, finish_reason: 'stop' }]
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' }
      })
    })
    const transport = createGatewayObjectTransports({
      agentContext: {
        agentSessionId: mocks.sessionId,
        reasoningEffort: 'default',
        fastMode: false,
        resolveUsage: () => undefined
      }
    })['openai-completions']
    const response = await transport(
      {
        model: `wire:${model}`,
        messages: [{ role: 'user', content: 'Hello' }],
        tools: [{ type: 'function', function: { name: 'workflow', parameters, strict: false } }],
        stream: true
      },
      {}
    )

    const events = await Array.fromAsync(response.events)
    expect(JSON.stringify(events)).toContain('Model answer')
    expect(sentParameters).toEqual([{ type: 'object', properties: { script: { type: 'string' } } }])
    expect(parameters.properties.script.maxLength).toBe(10_001)
  })

  it('keeps Claude Code runtime reminders after parallel tool results without rewriting the Chat Completions prefix', async () => {
    const model = 'chat-model'
    addModel(model, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    const upstream: Array<{ messages: Array<{ role: string; content?: unknown; tool_call_id?: string }> }> = []
    mocks.transport.mockImplementation(async (_url, init) => {
      upstream.push(JSON.parse(String(init?.body)))
      return new Response(
        `data: ${JSON.stringify({
          id: 'openai-result',
          object: 'chat.completion.chunk',
          created: 1,
          model,
          choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }]
        })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const callIds = ['call_first', 'call_second']
    const history: MessageParam[] = [
      { role: 'user', content: 'Write one chapter' },
      {
        role: 'assistant',
        content: callIds.map((id, value) => ({ type: 'tool_use', id, name: 'echo', input: { value } }))
      },
      {
        role: 'user',
        content: callIds.map((tool_use_id) => ({ type: 'tool_result', tool_use_id, content: 'File saved' }))
      }
    ]
    const initialNotice = { role: 'system', content: 'The file tool is available.' }
    const runtimeNotice = 'MCP server fixture connected.'
    const firstSteer = [
      'The user sent a new message while you were working:',
      wrapSteerReminder('Write at least seven chapters'),
      '',
      'This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.'
    ].join('\n')
    const secondSteer = wrapSteerReminder('Keep the ending')
    const initialized = [history[0], initialNotice, ...history.slice(1)]
    for (const messages of [
      initialized,
      [
        ...initialized,
        { role: 'system', content: [{ type: 'text', text: firstSteer }] },
        { role: 'system', content: runtimeNotice },
        { role: 'system', content: secondSteer }
      ]
    ]) {
      const response = await processMessage({
        params: {
          model: `wire:${model}`,
          max_tokens: 2048,
          system: 'Agent instructions',
          messages,
          tools: [{ name: 'echo', input_schema: { type: 'object' } }]
        },
        inputFormat: 'anthropic',
        outputFormat: 'anthropic',
        requestHeaders: new Headers()
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ content: [{ type: 'text', text: 'Done' }] })
    }
    const [before, after] = upstream.map(({ messages }) => messages)
    expect(before.map(({ role }) => role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool'])
    expect(before[0].content).toBe('Agent instructions\n\nThe file tool is available.')
    expect(before.slice(-2).map(({ tool_call_id }) => tool_call_id)).toEqual(callIds)
    expect(after.slice(0, before.length)).toEqual(before)
    expect(after.slice(before.length)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: `Context from Claude Code runtime:\n${firstSteer}` },
          { type: 'text', text: `Context from Claude Code runtime:\n${runtimeNotice}` },
          { type: 'text', text: `Context from Claude Code runtime:\n${secondSteer}` }
        ]
      }
    ])
  })

  it.each(['openai', 'open-responses'] as const)(
    'preserves the Responses prefix and runtime reminder position through %s',
    async (adapterFamily) => {
      const model = 'o3'
      addModel(model, ENDPOINT_TYPE.OPENAI_RESPONSES)
      dbh.db
        .update(userProviderTable)
        .set({
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
              baseUrl: 'https://openai.test/v1',
              adapterFamily,
              ...(adapterFamily === 'openai' ? { dialect: { developerRole: true } } : {})
            }
          }
        })
        .where(eq(userProviderTable.providerId, 'wire'))
        .run()

      const sent: Array<{ instructions?: string; input: Array<{ role?: string; type?: string; content?: unknown }> }> =
        []
      mocks.transport.mockImplementation(async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)))
        const response = {
          id: 'resp_fixture',
          object: 'response',
          created_at: 1,
          model,
          status: 'completed',
          output: [],
          usage: { input_tokens: 10, output_tokens: 0 }
        }
        return new Response(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`, {
          headers: { 'content-type': 'text/event-stream' }
        })
      })

      const history = [
        { role: 'user', content: 'Use the tool.' },
        { role: 'system', content: 'Initial tool catalog.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_echo', name: 'echo', input: { value: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_echo', content: 'Done.' }] }
      ]
      const notice = 'MCP server fixture connected.'
      for (const messages of [history, [...history, { role: 'system', content: notice }]]) {
        const response = await processMessage({
          params: {
            model: `wire:${model}`,
            max_tokens: 1024,
            system: 'Agent instructions',
            messages,
            tools: [{ name: 'echo', input_schema: { type: 'object' } }]
          },
          inputFormat: 'anthropic',
          outputFormat: 'anthropic',
          requestHeaders: new Headers()
        })
        expect(response.status).toBe(200)
        await response.text()
      }

      const [before, after] = sent
      expect(before.input.at(-1)?.type).toBe('function_call_output')
      expect(after.input.slice(0, before.input.length)).toEqual(before.input)
      if (adapterFamily === 'open-responses') {
        expect(before.instructions).toBe('Agent instructions\nInitial tool catalog.')
        expect(after.instructions).toBe(before.instructions)
        expect(after.input.at(-1)).toMatchObject({
          role: 'user',
          content: [{ type: 'input_text', text: `Context from Claude Code runtime:\n${notice}` }]
        })
      } else {
        expect(after.input.at(-1)).toMatchObject({ role: 'developer', content: notice })
      }
    }
  )

  it.each([
    {
      scenario: 'explicit role rejection',
      message: "Unsupported value: 'developer'.",
      param: 'input[0].role',
      retry: true
    },
    {
      scenario: 'repeated role rejection',
      message: 'Developer role is not supported.',
      retry: true,
      rejectAgain: true
    },
    { scenario: 'unrelated validation error', message: 'Invalid model configuration.', retry: false },
    { scenario: 'external request', message: 'Unsupported role: developer.', retry: false, external: true }
  ])(
    'handles a Responses developer-role repair for $scenario',
    async ({ message, param, retry, rejectAgain, external }) => {
      const model = 'o3'
      dbh.db
        .update(userProviderTable)
        .set({
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
              baseUrl: 'https://openai.test/v1',
              adapterFamily: 'openai',
              dialect: { developerRole: true }
            }
          }
        })
        .where(eq(userProviderTable.providerId, 'wire'))
        .run()
      addModel(model, ENDPOINT_TYPE.OPENAI_RESPONSES)
      mocks.internal = !external
      const sent: Array<{
        body: { instructions?: string; input: Array<{ role?: string; type?: string; content?: unknown }> }
        url: string
        authorization: string | null
      }> = []
      mocks.transport.mockImplementation(async (input, init) => {
        sent.push({
          body: JSON.parse(String(init?.body)),
          url: String(input),
          authorization: new Headers(init?.headers).get('authorization')
        })
        if (sent.length === 1 || rejectAgain) {
          return Response.json(
            { error: { message, type: 'invalid_request_error', code: 'unsupported_value', param } },
            { status: 400 }
          )
        }
        const response = {
          id: 'resp_retry',
          object: 'response',
          created_at: 1,
          model,
          status: 'completed',
          output: [],
          usage: { input_tokens: 10, output_tokens: 0 }
        }
        return new Response(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`, {
          headers: { 'content-type': 'text/event-stream' }
        })
      })
      const output = processMessage({
        params: {
          model: `wire:${model}`,
          max_tokens: 1024,
          system: 'Agent instructions',
          messages: [
            { role: 'user', content: 'Use the tool.' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'call_echo', name: 'echo', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_echo', content: 'Done.' }] },
            { role: 'system', content: 'MCP server fixture connected.' }
          ],
          tools: [{ name: 'echo', input_schema: { type: 'object' } }],
          stream: true
        },
        inputFormat: 'anthropic',
        outputFormat: 'anthropic',
        requestHeaders: new Headers()
      })

      if (retry && !rejectAgain) {
        const response = await output
        expect(response.status).toBe(200)
        await response.text()
      } else {
        await expect(output).rejects.toBeDefined()
      }
      expect(sent).toHaveLength(retry ? 2 : 1)
      const [original, repaired] = sent
      expect(original.body.input.at(-1)).toMatchObject({ role: 'developer', content: 'MCP server fixture connected.' })
      if (!retry) return
      expect(repaired.url).toBe(original.url)
      expect(repaired.authorization).toBe(original.authorization)
      expect(repaired.body.instructions).toBe('Agent instructions')
      expect(repaired.body.input.slice(0, -1)).toEqual(original.body.input.slice(1, -1))
      expect(repaired.body.input.at(-2)?.type).toBe('function_call_output')
      expect(repaired.body.input.at(-1)).toMatchObject({
        role: 'user',
        content: [{ type: 'input_text', text: 'Context from Claude Code runtime:\nMCP server fixture connected.' }]
      })
    }
  )

  it('restores a Gemini 4 tool signature after reopen, pins its continuation, and cleans completed foreign history', async () => {
    const gemini = 'gemini-4-flash'
    const other = 'gemini-4-pro'
    addModel(gemini, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
    addModel(other, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
    const signature = Buffer.from('gemini-tool-state').toString('base64')
    const upstream: Array<{
      url: string
      body: { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> }
    }> = []
    mocks.transport.mockImplementation(async (url, init) => {
      upstream.push({ url: String(url), body: JSON.parse(String(init?.body)) })
      const parts =
        upstream.length === 1
          ? [{ functionCall: { id: 'call_google', name: 'echo', args: { value: 7 } }, thoughtSignature: signature }]
          : [{ text: `Done ${upstream.length}` }]
      const response = {
        candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
      }
      return new Response(`data: ${JSON.stringify(response)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const user: MessageParam = { role: 'user', content: 'Call echo' }
    const first = await request([user], true, { model: `wire:${gemini}` })
    const call = first.content.find((block) => block.type === 'tool_use')!
    expect(call).toMatchObject({ name: 'echo', input: { value: 7 } })
    const history: MessageParam[] = [
      user,
      { role: 'assistant', content: first.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: '7' }] }
    ]

    BaseService.resetInstances()
    mocks.manager = new AiStreamManager()
    mocks.ai = new AiService()
    dbh.db
      .update(userModelTable)
      .set({ isEnabled: false })
      .where(eq(userModelTable.id, `wire::${other}`))
      .run()
    const continued = await request(history, false, { model: `wire:${other}` })
    dbh.db
      .update(userModelTable)
      .set({ isEnabled: true })
      .where(eq(userModelTable.id, `wire::${other}`))
      .run()
    expect(upstream[1].url).toContain(`/models/${gemini}:streamGenerateContent`)
    expect(upstream[1].body.contents.flatMap(({ parts }) => parts)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          functionCall: expect.objectContaining({ name: 'echo' }),
          thoughtSignature: signature
        }),
        expect.objectContaining({ functionResponse: expect.objectContaining({ name: 'echo' }) })
      ])
    )

    const completed: MessageParam[] = [
      ...history,
      { role: 'assistant', content: continued.content },
      { role: 'user', content: 'Follow up' }
    ]
    await request(completed, false, { model: `wire:${other}` })
    expect(upstream[2].url).toContain(`/models/${other}:streamGenerateContent`)
    const parts = upstream[2].body.contents.flatMap(({ parts }) => parts)
    expect(parts).toEqual(
      expect.arrayContaining([
        { functionCall: expect.objectContaining({ name: 'echo', args: { value: 7 } }) },
        expect.objectContaining({ functionResponse: expect.objectContaining({ name: 'echo' }) })
      ])
    )
    await request(completed, false, { model: `wire:${gemini}` })
    expect(upstream[3].body.contents.flatMap(({ parts }) => parts)).toContainEqual(
      expect.objectContaining({ functionCall: expect.objectContaining({ name: 'echo' }), thoughtSignature: signature })
    )
    dbh.db
      .update(userModelTable)
      .set({ isEnabled: false })
      .where(eq(userModelTable.id, `wire::${gemini}`))
      .run()
    await expect(request(history, false, { model: `wire:${other}` })).rejects.toThrow()
    expect(upstream).toHaveLength(4)
  })

  it.each(['openai', 'open-responses'] as const)(
    'replays empty %s reasoning only for unambiguous history in its own session',
    async (adapterFamily) => {
      const model = 'wire:o3'
      addModel('o3', ENDPOINT_TYPE.OPENAI_RESPONSES)
      dbh.db
        .update(userProviderTable)
        .set({
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
              baseUrl: 'https://openai.test/v1',
              adapterFamily,
              ...(adapterFamily === 'openai' ? { dialect: { developerRole: true } } : {})
            }
          }
        })
        .where(eq(userProviderTable.providerId, 'wire'))
        .run()
      const sent: Array<{ store?: boolean; input: Array<Record<string, unknown>> }> = []
      mocks.transport.mockImplementation(async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)))
        const id = sent.length
        const reasoning = { type: 'reasoning', id: `rs_${id}`, summary: [], encrypted_content: `cipher-${id}` }
        const message = {
          type: 'message',
          id: `msg_${id}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: `Answer ${id}`, annotations: [] }]
        }
        const events = [
          { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, encrypted_content: null } },
          { type: 'response.output_item.done', output_index: 0, item: reasoning },
          { type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
          {
            type: 'response.output_text.delta',
            item_id: message.id,
            output_index: 1,
            content_index: 0,
            delta: `Answer ${id}`
          },
          { type: 'response.output_item.done', output_index: 1, item: message },
          {
            type: 'response.completed',
            response: {
              id: `resp_${id}`,
              object: 'response',
              created_at: 1,
              model: 'o3',
              status: 'completed',
              output: [reasoning, message],
              usage: { input_tokens: 10, output_tokens: 5 }
            }
          }
        ]
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' }
        })
      })
      const history: MessageParam[] = [{ role: 'user', content: 'Hello' }]
      for (let turn = 1; turn <= 3; turn++) {
        const reply = await request(history, turn % 2 === 1, { model })
        expect(reply.content).toMatchObject([
          { type: 'thinking', thinking: '' },
          { type: 'text', text: `Answer ${turn}` }
        ])
        history.push({ role: 'assistant', content: reply.content }, { role: 'user', content: `Follow-up ${turn}` })
      }
      if (adapterFamily === 'openai') expect(sent[2].store).toBe(false)
      expect(sent[2].input.filter((item) => item.type === 'reasoning')).toMatchObject([
        { encrypted_content: 'cipher-1' },
        { encrypted_content: 'cipher-2' }
      ])
      expect(sent[2].input.some((item) => item.type === 'item_reference')).toBe(false)

      const repeated = [history[0], history[1], { role: 'user' as const, content: 'Continue' }, ...history.slice(1)]
      await request(repeated, false, { model })
      expect(sent[3].input.filter((item) => item.type === 'reasoning')).toMatchObject([
        { encrypted_content: 'cipher-2' },
        { encrypted_content: 'cipher-3' }
      ])

      dbh.db
        .insert(agentSessionTable)
        .values({ id: 'other-session', name: 'Other', workspaceId: 'agent-workspace', orderKey: 'a1' })
        .run()
      prepareClaudeBranch('other-session', '/workspace/.claude')
      mocks.sessionId = 'other-session'
      await request(history, false, { model })
      expect(sent[4].input.filter((item) => item.type === 'reasoning')).toEqual([])
    }
  )

  it('freezes the admitted price even when pricing changes while the provider runs', async () => {
    mocks.transport.mockImplementation(async () => {
      dbh.db
        .update(userModelTable)
        .set({
          pricing: {
            input: { perMillionTokens: 200, currency: 'USD' },
            output: { perMillionTokens: 400, currency: 'USD' }
          }
        })
        .where(eq(userModelTable.id, 'wire::wire-model'))
        .run()
      return anthropicResponse(false)
    })
    await request([{ role: 'user', content: 'Hello' }])
    const rows = dbh.db.select().from(aiUsageRecordTable).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ inputTokens: 10, outputTokens: 5 })
    expect(rows[0].cost).toBeCloseTo(0.00004, 8)
    expect(modelService.getByKey('wire', 'wire-model').pricing?.input?.perMillionTokens).toBe(200)
  })

  it('does not duplicate a tool-call cache marker onto its unmarked result', async () => {
    let body: { messages: Array<{ content: Array<{ type: string; cache_control?: unknown }> }> } = { messages: [] }
    mocks.transport.mockImplementation(async (_url, init) => {
      body = JSON.parse(String(init?.body))
      return anthropicResponse(false)
    })
    const marker = { type: 'ephemeral', ttl: '1h' } as const
    await request([
      { role: 'user', content: 'Run echo' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call-marker', name: 'echo', input: {}, cache_control: marker }]
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-marker', content: 'done' }] }
    ])
    const blocks = body.messages.flatMap((message) => message.content)
    expect(blocks.find((block) => block.type === 'tool_use')?.cache_control).toEqual(marker)
    expect(blocks.find((block) => block.type === 'tool_result')?.cache_control).toBeUndefined()
    expect(blocks.filter((block) => block.cache_control)).toHaveLength(1)
  })

  it.each([false, true])(
    'preserves thinking/tool replay, upstream credentials and single billing (stream=%s)',
    async (stream) => {
      const upstream: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
      mocks.transport.mockImplementation(async (url, init) => {
        upstream.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
        return anthropicResponse(upstream.length === 1)
      })
      const messages: MessageParam[] = [{ role: 'user', content: 'Run echo' }]
      const first = await request(messages, stream)
      const expectedContent = [
        { type: 'thinking', thinking: 'Check the tool', signature: 'native-signature' },
        { type: 'tool_use', id: 'tool-1', name: 'echo', input: { value: 7 } }
      ]
      expect(first.content).toMatchObject(expectedContent)
      expect(first.stop_reason).toBe('tool_use')
      const final = await request(
        [
          ...messages,
          { role: 'assistant', content: first.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: '7' }] }
        ],
        stream
      )
      expect(final.content).toMatchObject([{ type: 'text', text: 'Done' }])
      expect(upstream).toHaveLength(2)
      for (const sent of upstream) {
        expect(sent.url).toContain('https://anthropic.test/v1/messages')
        expect(sent.headers.get('x-api-key')).toBe('upstream-secret')
        expect(sent.headers.get('x-upstream')).toBe('provider-header')
        expect(sent.body.model).toBe('wire-model')
      }
      expect(upstream[1].body.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            content: expect.arrayContaining(expectedContent.map((block) => expect.objectContaining(block)))
          }),
          expect.objectContaining({
            role: 'user',
            content: expect.arrayContaining([
              expect.objectContaining({ type: 'tool_result', tool_use_id: 'tool-1', content: '7' })
            ])
          })
        ])
      )
      const rows = dbh.db.select().from(aiUsageRecordTable).all()
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(row).toMatchObject({ providerId: 'wire', messageId: 'answer', inputTokens: 10, outputTokens: 5 })
        expect(row.cost).toBeCloseTo(0.00004)
      }
      expect(modelService.getByKey('wire', 'wire-model').endpointTypes?.[0]).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    }
  )

  it.each([false, true])(
    'preserves caller cache boundaries, schema and failed tool results on the wire (stream=%s)',
    async (stream) => {
      const upstream: Array<Record<string, unknown>> = []
      mocks.transport.mockImplementation(async (_url, init) => {
        upstream.push(JSON.parse(String(init?.body)))
        return anthropicResponse(false)
      })
      const longCache = { type: 'ephemeral', ttl: '1h' } as const
      const shortCache = { type: 'ephemeral', ttl: '5m' } as const
      const schema = {
        type: 'object' as const,
        properties: { value: { $ref: '#/definitions/value' } },
        definitions: { value: { oneOf: [{ type: 'integer' as const }, { type: 'string' as const }] } },
        required: ['value'],
        additionalProperties: false
      }
      const result = await request(
        [
          { role: 'user', content: [{ type: 'text', text: 'Run echo', cache_control: shortCache }] },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'failed-1', name: 'echo', input: { value: 7 } }] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'failed-1',
                content: 'Permission denied',
                is_error: true,
                cache_control: shortCache
              }
            ]
          }
        ],
        stream,
        {
          system: [
            { type: 'text', text: 'Harness skills', cache_control: longCache },
            { type: 'text', text: 'Current task' }
          ],
          tools: [{ name: 'echo', input_schema: schema, cache_control: longCache }],
          tool_choice: { type: 'auto', disable_parallel_tool_use: true }
        }
      )
      expect(result.content).toMatchObject([{ type: 'text', text: 'Done' }])
      expect(upstream).toHaveLength(1)
      expect(upstream[0]).toMatchObject({
        system: [
          { type: 'text', text: 'Harness skills', cache_control: longCache },
          { type: 'text', text: 'Current task' }
        ],
        tools: [{ name: 'echo', input_schema: schema, cache_control: longCache }],
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: 'user',
            content: expect.arrayContaining([{ type: 'text', text: 'Run echo', cache_control: shortCache }])
          }),
          expect.objectContaining({
            role: 'assistant',
            content: expect.arrayContaining([{ type: 'tool_use', id: 'failed-1', name: 'echo', input: { value: 7 } }])
          }),
          expect.objectContaining({
            role: 'user',
            content: expect.arrayContaining([
              {
                type: 'tool_result',
                tool_use_id: 'failed-1',
                content: 'Permission denied',
                is_error: true,
                cache_control: shortCache
              }
            ])
          })
        ])
      })
      expect(dbh.db.select().from(aiUsageRecordTable).all()).toHaveLength(1)
    }
  )

  it.each([{ type: 'none' }, { type: 'auto' }, { type: 'any' }, { type: 'tool', name: 'echo' }] as const)(
    'preserves explicit tool choice $type',
    async (toolChoice) => {
      let body: Record<string, unknown> = {}
      mocks.transport.mockImplementation(async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return anthropicResponse(false)
      })
      await request([{ role: 'user', content: 'Choose a tool' }], false, {
        thinking: { type: 'disabled' },
        tool_choice: toolChoice
      })
      expect(body.tool_choice).toMatchObject(toolChoice)
    }
  )

  it.each(['external request', 'undeclared endpoint', 'unconfigured endpoint'] as const)(
    'retains the normal endpoint fallback for an %s',
    async (scenario) => {
      if (scenario === 'external request') mocks.internal = false
      if (scenario === 'undeclared endpoint') {
        dbh.db
          .update(userModelTable)
          .set({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })
          .where(eq(userModelTable.id, 'wire::wire-model'))
          .run()
      }
      if (scenario === 'unconfigured endpoint') {
        dbh.db
          .update(userProviderTable)
          .set({
            endpointConfigs: {
              [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.test/v1' }
            }
          })
          .where(eq(userProviderTable.providerId, 'wire'))
          .run()
      }
      let endpoint = ''
      mocks.transport.mockImplementation(async (url) => {
        endpoint = String(url)
        return new Response(
          `data: ${JSON.stringify({
            id: 'openai-result',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'wire-model',
            choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } }
        )
      })
      expect((await request([{ role: 'user', content: 'Hello' }])).content).toMatchObject([
        { type: 'text', text: 'Done' }
      ])
      expect(endpoint).toBe('https://openai.test/v1/chat/completions')
    }
  )

  it('replays historical images as Chat Completions image URLs when the model accepts image input', async () => {
    dbh.db
      .update(userProviderTable)
      .set({
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.test/v1' } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .where(eq(userProviderTable.providerId, 'wire'))
      .run()
    dbh.db
      .update(userModelTable)
      .set({
        capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })
      .where(eq(userModelTable.id, 'wire::wire-model'))
      .run()

    const image = sharp({ create: { width: 32, height: 32, channels: 3, background: '#123456' } })
    const png = (await image.clone().png().toBuffer()).toString('base64')
    const jpeg = (await image.jpeg().toBuffer()).toString('base64')
    const prompt = 'Describe these images'
    const followUp = 'What color were they?'
    const firstAnswer = 'Both images are blue'
    const followUpAnswer = 'They were blue'
    const history: MessageParam[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg } }
        ]
      }
    ]

    const sent: Array<{ url: string; messages: Array<{ role: string; content: string | Array<{ type: string }> }> }> =
      []
    mocks.transport.mockImplementation(async (url, init) => {
      const { messages }: (typeof sent)[number] = JSON.parse(String(init?.body))
      sent.push({ url: String(url), messages })
      const parts = messages.flatMap(({ content }) => (Array.isArray(content) ? content : []))
      if (parts.some(({ type }) => type === 'file')) {
        return Response.json(
          { error: { message: 'file content parts are not supported here; send the image as an image_url part' } },
          { status: 400 }
        )
      }
      return new Response(
        `data: ${JSON.stringify({
          id: `openai-image-${sent.length}`,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'wire-model',
          choices: [
            { index: 0, delta: { content: sent.length === 1 ? firstAnswer : followUpAnswer }, finish_reason: 'stop' }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })

    const options = { thinking: { type: 'disabled' as const }, tools: [] }
    const first = await request(history, false, options)
    expect(first.content).toMatchObject([{ type: 'text', text: firstAnswer }])
    history.push({ role: 'assistant', content: first.content }, { role: 'user', content: followUp })
    const second = await request(history, false, options)
    expect(second.content).toMatchObject([{ type: 'text', text: followUpAnswer }])
    expect(sent).toHaveLength(2)
    for (const { url, messages } of sent) {
      expect(url).toBe('https://openai.test/v1/chat/completions')
      const originalUser = messages.find(({ role }) => role === 'user')
      expect(originalUser?.content).toEqual([
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg}` } }
      ])
      const parts = messages.flatMap(({ content }) => (Array.isArray(content) ? content : []))
      expect(parts.map(({ type }) => type)).not.toContain('file')
    }
    expect(sent[1].messages.slice(-2)).toMatchObject([
      { role: 'assistant', content: firstAnswer },
      { role: 'user', content: followUp }
    ])

    dbh.db
      .update(userModelTable)
      .set({ capabilities: [], inputModalities: [], inputModalitiesExplicit: true })
      .where(eq(userModelTable.id, 'wire::wire-model'))
      .run()
    const nonVision = await request(history, false, options)
    expect(nonVision.content).toMatchObject([{ type: 'text', text: followUpAnswer }])
    expect(sent).toHaveLength(3)
    const { url, messages } = sent[2]
    expect(url).toBe('https://openai.test/v1/chat/completions')
    const omitted = { type: 'text', text: '[image attachment omitted: this model does not accept image input]' }
    expect(messages.find(({ role }) => role === 'user')?.content).toEqual([
      { type: 'text', text: prompt },
      omitted,
      omitted
    ])
    const parts = messages.flatMap(({ content }) => (Array.isArray(content) ? content : []))
    expect(parts.every(({ type }) => type !== 'image_url' && type !== 'file')).toBe(true)
    expect(messages.at(-1)).toMatchObject({ role: 'user', content: followUp })
  })

  // #25526: Claude Code embeds `x-anthropic-billing-header:` in `system`; non-Anthropic
  // OpenAI-compatible relays reject requests carrying it with HTTP 400 while native
  // Anthropic endpoints must keep it unchanged.
  it.each([
    [
      'dedicated billing-header block',
      [
        {
          type: 'text' as const,
          text: 'x-anthropic-billing-header: cc_version=2.2.3; cc_entrypoint=sdk-ts; cch=abc12'
        },
        { type: 'text' as const, text: "You are Claude Code, Anthropic's official CLI tool for Claude." }
      ]
    ],
    [
      'leading line inside a single system block',
      [
        {
          type: 'text' as const,
          text: "x-anthropic-billing-header: cc_version=2.2.3; cc_entrypoint=sdk-ts; cch=abc12\n\nYou are Claude Code, Anthropic's official CLI tool for Claude."
        }
      ]
    ]
  ])(
    'strips x-anthropic-billing-header (%s) on OpenAI Chat Completions relays while keeping prompt and tools',
    async (_label, system) => {
      dbh.db
        .update(userModelTable)
        .set({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })
        .where(eq(userModelTable.id, 'wire::wire-model'))
        .run()
      let sentBody: {
        messages?: Array<{ role: string; content: string }>
        tools?: Array<{ function?: { name?: string } }>
      } = {}
      mocks.transport.mockImplementation(async (_url, init) => {
        sentBody = JSON.parse(String(init?.body))
        const systemContent = sentBody.messages?.find((m) => m.role === 'system')?.content ?? ''
        if (/x-anthropic-billing-header/i.test(systemContent)) {
          return new Response(
            JSON.stringify({ code: '11-128', message: 'Illegal API invocation from an unapproved channel' }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(
          `data: ${JSON.stringify({
            id: 'openai-result',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'wire-model',
            choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } }
        )
      })

      const reply = await request([{ role: 'user', content: 'Hello' }], false, {
        thinking: { type: 'disabled' },
        system
      })

      expect(reply.content).toMatchObject([{ type: 'text', text: 'Done' }])
      expect(sentBody.messages?.[0]).toEqual({
        role: 'system',
        content: "You are Claude Code, Anthropic's official CLI tool for Claude."
      })
      expect(sentBody.tools?.map((t) => t.function?.name)).toEqual(['echo'])
    }
  )

  it('preserves x-anthropic-billing-header on native Anthropic endpoints', async () => {
    const billingBlock = {
      type: 'text' as const,
      text: 'x-anthropic-billing-header: cc_version=2.2.3; cc_entrypoint=sdk-ts; cch=abc12'
    }
    const promptBlock = {
      type: 'text' as const,
      text: "You are Claude Code, Anthropic's official CLI tool for Claude."
    }
    let sentBody: { system?: Array<{ type: string; text: string }> } = {}
    mocks.transport.mockImplementation(async (_url, init) => {
      sentBody = JSON.parse(String(init?.body))
      return anthropicResponse(false)
    })

    await request([{ role: 'user', content: 'Hello' }], false, {
      thinking: { type: 'disabled' },
      system: [billingBlock, promptBlock]
    })

    expect(sentBody.system).toMatchObject([{ type: 'text', text: `${billingBlock.text}\n\n${promptBlock.text}` }])
  })

  describe('request image budget', () => {
    type SentBlock = { type: string; text?: string; source?: { media_type?: string }; content?: SentBlock[] }
    const noisePng = (width: number, height: number) =>
      sharp({
        create: { width, height, channels: 3, background: '#000', noise: { type: 'gaussian', mean: 128, sigma: 80 } }
      })
        .png()
        .toBuffer()
    let sentBlocks: SentBlock[] = []
    let data = ''

    beforeEach(async () => {
      dbh.db
        .insert(userModelTable)
        .values({
          id: 'wire::vision-model',
          providerId: 'wire',
          modelId: 'vision-model',
          name: 'vision-model',
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a1',
          endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
        })
        .run()
      mocks.transport.mockImplementation(async (_url, init) => {
        const messages: Array<{ content: string | SentBlock[] }> = JSON.parse(String(init?.body)).messages
        sentBlocks = messages
          .flatMap((message) => (typeof message.content === 'string' ? [] : message.content))
          .flatMap((block) => [block, ...(block.content ?? [])])
        return anthropicResponse(false)
      })
      // A decodable ~3.7 MiB screenshot, under the 4 MiB re-encode cap: six of them exceed the 20 MiB budget.
      data = (await noisePng(1000, 1000)).toString('base64')
      expect(data.length).toBeLessThan(4 * 1024 * 1024)
      expect(data.length * 6).toBeGreaterThan(20 * 1024 * 1024)
    })

    const isBudgetPlaceholder = (text: unknown): boolean =>
      typeof text === 'string' && text.startsWith('[media omitted from this request to fit budget;')
    const image = (payload = data) => ({
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png' as const, data: payload }
    })
    const sentImages = () => sentBlocks.filter((block) => block.type === 'image')
    const placeholders = () => sentBlocks.filter((block) => isBudgetPlaceholder(block.text))
    const send = (history: MessageParam[]) =>
      request(history, false, { model: 'wire:vision-model', thinking: { type: 'disabled' } })

    it.each([
      {
        internal: true,
        expectedTypes: ['image/jpeg', 'image/jpeg', 'image/jpeg', 'image/jpeg', 'image/jpeg', 'image/jpeg']
      },
      { internal: false, expectedTypes: ['image/png', 'image/png', 'image/png', 'image/png', 'image/png', 'image/png'] }
    ])('compacts replayed PNG images only for internal Agent requests (internal: $internal)', async (scenario) => {
      clearOutboundMediaVariantCacheForTest()
      mocks.internal = scenario.internal
      const history: MessageParam[] = [{ role: 'user', content: 'Inspect the screenshots' }]
      for (let index = 0; index < 6; index++) {
        const id = `read-${index}`
        history.push(
          { role: 'assistant', content: [{ type: 'tool_use', id, name: 'echo', input: { value: index } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [image()] }] }
        )
      }

      await send(history)

      expect(sentImages().map((block) => block.source?.media_type)).toEqual(scenario.expectedTypes)
      expect(placeholders()).toHaveLength(0)
    })

    it.each([
      { internal: true, keptImages: 7, omittedImages: 15 },
      { internal: false, keptImages: 22, omittedImages: 0 }
    ])(
      'bounds replayed tool images by count only for internal Agent requests (internal: $internal)',
      async (scenario) => {
        clearOutboundMediaVariantCacheForTest()
        mocks.internal = scenario.internal
        const smallPng = (
          await sharp({ create: { width: 16, height: 16, channels: 3, background: '#ff0000' } })
            .png()
            .toBuffer()
        ).toString('base64')
        const history: MessageParam[] = [{ role: 'user', content: 'Inspect all screenshots' }]
        for (let index = 0; index < 22; index++) {
          const id = `read-${index}`
          history.push(
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id, name: 'read', input: { path: `/tmp/s-${index}.png` } }]
            },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [image(smallPng)] }] }
          )
        }

        await send(history)

        expect(sentImages()).toHaveLength(scenario.keptImages)
        expect(placeholders()).toHaveLength(scenario.omittedImages)
        if (scenario.omittedImages > 0) {
          expect(placeholders()[0].text).toContain('Original file preserved at "/tmp/s-0.png"')
        }
      }
    )

    it.each([
      { internal: true, mediaType: 'image/jpeg' },
      { internal: false, mediaType: 'image/png' }
    ])(
      're-encodes an oversized current tool image only for internal Agent requests (internal: $internal)',
      async (scenario) => {
        mocks.internal = scenario.internal
        const large = (await noisePng(1300, 1000)).toString('base64')
        expect(large.length).toBeGreaterThan(4 * 1024 * 1024)

        await send([
          { role: 'user', content: 'Look at the cover' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'view', name: 'echo', input: { value: 1 } }] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'view',
                content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: large } }]
              }
            ]
          }
        ])

        expect(sentImages().map((block) => block.source?.media_type)).toEqual([scenario.mediaType])
        expect(placeholders()).toHaveLength(0)
      }
    )

    it('keeps the current attachments when an assistant text tail gets a synthetic continuation', async () => {
      await send([
        {
          role: 'user',
          content: [{ type: 'text', text: 'Compare these' }, ...Array.from({ length: 6 }, image)]
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Looking at them now.' }] }
      ])

      expect(sentImages()).toHaveLength(6)
      expect(placeholders()).toHaveLength(0)
      expect(sentBlocks.at(-1)?.text).toBe(AGENT_CONTINUATION_TEXT)
    })

    it('keeps the newest tool images when Claude Code runtime reminders follow them on a Chat Completions upstream', async () => {
      dbh.db
        .insert(userModelTable)
        .values({
          id: 'wire::vision-chat',
          providerId: 'wire',
          modelId: 'vision-chat',
          name: 'vision-chat',
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a2',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        })
        .run()
      let sent: Array<{ role: string; content?: unknown }> = []
      mocks.transport.mockImplementation(async (_url, init) => {
        sent = JSON.parse(String(init?.body)).messages
        return new Response(
          `data: ${JSON.stringify({
            id: 'openai-result',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'vision-chat',
            choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }]
          })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } }
        )
      })

      const response = await processMessage({
        params: {
          model: 'wire:vision-chat',
          max_tokens: 2048,
          messages: [
            { role: 'user', content: 'Capture the six screens' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'capture', name: 'echo', input: { value: 1 } }] },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'capture', content: Array.from({ length: 6 }, image) }]
            },
            // Claude Code's mid-conversation runtime notice; Chat Completions receives it as a trailing user message.
            { role: 'system', content: 'MCP server fixture connected.' }
          ] as MessageParam[],
          tools: [{ name: 'echo', input_schema: { type: 'object' } }]
        },
        inputFormat: 'anthropic',
        outputFormat: 'anthropic',
        requestHeaders: new Headers()
      })

      expect(response.status).toBe(200)
      expect(sent.at(-1)).toMatchObject({ role: 'user' })
      const parts = sent.flatMap((message) => (Array.isArray(message.content) ? (message.content as SentBlock[]) : []))
      expect(parts.filter((part) => part.type === 'image_url')).toHaveLength(6)
      expect(parts.filter((part) => isBudgetPlaceholder(part.text))).toHaveLength(0)
    })
  })

  it('breaks bound tool pinning when a new visible user message is merged into the tool_result message', async () => {
    const gemini = 'gemini-4-flash'
    const other = 'gemini-4-pro'
    addModel(gemini, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
    addModel(other, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
    const signature = Buffer.from('gemini-tool-state').toString('base64')
    const upstream: Array<{
      url: string
      body: { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> }
    }> = []
    mocks.transport.mockImplementation(async (url, init) => {
      upstream.push({ url: String(url), body: JSON.parse(String(init?.body)) })
      const parts =
        upstream.length === 1
          ? [{ functionCall: { id: 'call_google', name: 'echo', args: { value: 7 } }, thoughtSignature: signature }]
          : [{ text: `Done ${upstream.length}` }]
      const response = {
        candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
      }
      return new Response(`data: ${JSON.stringify(response)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const user: MessageParam = { role: 'user', content: 'Call echo' }
    const first = await request([user], true, { model: `wire:${gemini}` })
    const call = first.content.find((block) => block.type === 'tool_use')!
    const history: MessageParam[] = [
      user,
      { role: 'assistant', content: first.content },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: call.id, content: '7' },
          { type: 'text', text: '<system-reminder>harness note</system-reminder>' },
          { type: 'text', text: 'Switch to the new model' }
        ]
      }
    ]
    await request(history, false, { model: `wire:${other}` })
    expect(upstream[1].url).toContain(`/models/${other}:streamGenerateContent`)
    const parts = upstream[1].body.contents.flatMap(({ parts }) => parts)
    expect(parts).toEqual(
      expect.arrayContaining([
        { functionCall: expect.objectContaining({ name: 'echo', args: { value: 7 } }) },
        expect.objectContaining({ functionResponse: expect.objectContaining({ name: 'echo' }) }),
        expect.objectContaining({ text: 'Switch to the new model' })
      ])
    )
    expect(JSON.stringify(upstream[1].body)).not.toContain(signature)
  })

  it('keeps bound tool pinning when the tool_result user message contains only system-reminders', async () => {
    const gemini = 'gemini-4-flash'
    const other = 'gemini-4-pro'
    addModel(gemini, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
    addModel(other, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
    const signature = Buffer.from('gemini-tool-state').toString('base64')
    const upstream: Array<{ url: string }> = []
    mocks.transport.mockImplementation(async (url) => {
      upstream.push({ url: String(url) })
      const parts =
        upstream.length === 1
          ? [{ functionCall: { id: 'call_google', name: 'echo', args: { value: 7 } }, thoughtSignature: signature }]
          : [{ text: 'Pinned response' }]
      const response = {
        candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
      }
      return new Response(`data: ${JSON.stringify(response)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const user: MessageParam = { role: 'user', content: 'Call echo' }
    const first = await request([user], true, { model: `wire:${gemini}` })
    const call = first.content.find((block) => block.type === 'tool_use')!
    const history: MessageParam[] = [
      user,
      { role: 'assistant', content: first.content },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: call.id, content: '7' },
          { type: 'text', text: '<system-reminder>harness note</system-reminder>' }
        ]
      }
    ]
    await request(history, false, { model: `wire:${other}` })
    expect(upstream[1].url).toContain(`/models/${gemini}:streamGenerateContent`)
  })

  it('does not pin a DeepSeek OpenAI-compatible tool continuation when reasoning_content is empty', async () => {
    const origin = 'deepseek-v4.1-flash'
    const next = 'deepseek-chat'
    addModel(origin, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    addModel(next, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    const upstream: Array<{ model?: string }> = []
    mocks.transport.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model?: string }
      upstream.push(body)
      if (upstream.length === 1) {
        const chunks = [
          { delta: { reasoning_content: '' }, finish_reason: null },
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_ds_empty',
                  type: 'function',
                  function: { name: 'echo', arguments: '{"value":7}' }
                }
              ]
            },
            finish_reason: null
          },
          { delta: {}, finish_reason: 'tool_calls' }
        ].map(
          (choice) =>
            `data: ${JSON.stringify({ id: 'ds-1', object: 'chat.completion.chunk', created: 1, model: origin, choices: [{ index: 0, ...choice }] })}\n\n`
        )
        return new Response(`${chunks.join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(
        `data: ${JSON.stringify({
          id: 'ds-2',
          object: 'chat.completion.chunk',
          created: 1,
          model: next,
          choices: [{ index: 0, delta: { content: 'Switched' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const user: MessageParam = { role: 'user', content: 'Call echo' }
    const first = await request([user], true, { model: `wire:${origin}` })
    const call = first.content.find((block) => block.type === 'tool_use')!
    const reply = await request(
      [
        user,
        { role: 'assistant', content: first.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: '7' }] }
      ],
      false,
      { model: `wire:${next}` }
    )
    expect(reply.content).toMatchObject([{ type: 'text', text: 'Switched' }])
    expect(upstream.map((entry) => entry.model)).toEqual([origin, next])
  })

  it('switches a non-empty DeepSeek plain-reasoning continuation to Anthropic while pinning plain-reasoning peers', async () => {
    const origin = 'deepseek-v4.1-flash'
    const chatPeer = 'deepseek-chat'
    const anthropicTarget = 'deepseek-flash'
    addModel(origin, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    addModel(chatPeer, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    addModel(anthropicTarget, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const upstream: Array<{
      url: string
      body: { model?: string; messages?: Array<{ role: string; content?: unknown; reasoning_content?: string }> }
    }> = []
    mocks.transport.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        model?: string
        messages?: Array<{ role: string; content?: unknown; reasoning_content?: string }>
      }
      upstream.push({ url: String(url), body })
      if (upstream.length === 1) {
        const chunks = [
          { delta: { reasoning_content: 'Thinking step' }, finish_reason: null },
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_ds_plain',
                  type: 'function',
                  function: { name: 'echo', arguments: '{"value":7}' }
                }
              ]
            },
            finish_reason: null
          },
          { delta: {}, finish_reason: 'tool_calls' }
        ].map(
          (choice) =>
            `data: ${JSON.stringify({ id: 'ds-1', object: 'chat.completion.chunk', created: 1, model: origin, choices: [{ index: 0, ...choice }] })}\n\n`
        )
        return new Response(`${chunks.join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (String(url).includes('anthropic.test')) {
        return anthropicResponse(false)
      }
      return new Response(
        `data: ${JSON.stringify({
          id: 'ds-2',
          object: 'chat.completion.chunk',
          created: 1,
          model: origin,
          choices: [{ index: 0, delta: { content: 'Pinned' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const user: MessageParam = { role: 'user', content: 'Call echo' }
    const first = await request([user], true, { model: `wire:${origin}` })
    const call = first.content.find((block) => block.type === 'tool_use')!
    const pendingHistory: MessageParam[] = [
      user,
      { role: 'assistant', content: first.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: '7' }] }
    ]

    await request(pendingHistory, false, { model: `wire:${chatPeer}` })
    expect(upstream[1].url).toContain('openai.test')
    expect(upstream[1].body.model).toBe(origin)
    expect(upstream[1].body.messages?.find((m) => m.role === 'assistant')?.reasoning_content).toBe('Thinking step')

    await request(pendingHistory, false, { model: `wire:${anthropicTarget}` })
    expect(upstream[2].url).toContain('anthropic.test')
    expect(upstream[2].body.model).toBe(anthropicTarget)
    expect(JSON.stringify(upstream[2].body)).not.toContain('Thinking step')
    expect(upstream[2].body.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: [expect.objectContaining({ type: 'tool_use', id: call.id, name: 'echo' })]
        }),
        expect.objectContaining({
          role: 'user',
          content: [expect.objectContaining({ type: 'tool_result', tool_use_id: call.id })]
        })
      ])
    )
  })

  it('continues a multi-step tool loop on signed Anthropic after leaving DeepSeek plain reasoning', async () => {
    const origin = 'deepseek-v4.1-flash'
    const anthropicTarget = 'deepseek-flash'
    const thirdAnthropic = 'claude-other'
    addModel(origin, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    addModel(anthropicTarget, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    addModel(thirdAnthropic, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const upstream: Array<{
      url: string
      body: { model?: string; messages?: Array<{ role: string; content?: unknown }> }
    }> = []
    mocks.transport.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        model?: string
        messages?: Array<{ role: string; content?: unknown }>
      }
      upstream.push({ url: String(url), body })
      if (upstream.length === 1) {
        const chunks = [
          { delta: { reasoning_content: 'Thinking step 1' }, finish_reason: null },
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'call_step_1', type: 'function', function: { name: 'echo', arguments: '{"value":7}' } }
              ]
            },
            finish_reason: null
          },
          { delta: {}, finish_reason: 'tool_calls' }
        ].map(
          (choice) =>
            `data: ${JSON.stringify({ id: 'ds-1', object: 'chat.completion.chunk', created: 1, model: origin, choices: [{ index: 0, ...choice }] })}\n\n`
        )
        return new Response(`${chunks.join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      }
      return anthropicResponse(upstream.length === 2)
    })

    const user: MessageParam = { role: 'user', content: 'Run multi-step tool' }
    const step1 = await request([user], true, { model: `wire:${origin}` })
    const call1 = step1.content.find((block) => block.type === 'tool_use')!
    const afterTool1: MessageParam[] = [
      user,
      { role: 'assistant', content: step1.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call1.id, content: '7' }] }
    ]

    const step2 = await request(afterTool1, true, { model: `wire:${anthropicTarget}` })
    const call2 = step2.content.find((block) => block.type === 'tool_use')!
    const afterTool2: MessageParam[] = [
      ...afterTool1,
      { role: 'assistant', content: step2.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call2.id, content: '8' }] }
    ]

    const step3 = await request(afterTool2, false, { model: `wire:${anthropicTarget}` })
    expect(step3.content).toMatchObject([{ type: 'text', text: 'Done' }])
    expect(upstream[2].url).toContain('anthropic.test')
    expect(upstream[2].body.model).toBe(anthropicTarget)
    expect(JSON.stringify(upstream[2].body)).not.toContain('Thinking step 1')
    expect(JSON.stringify(upstream[2].body)).toContain('native-signature')

    await request(afterTool2, false, { model: `wire:${thirdAnthropic}` })
    expect(upstream[3].body.model).toBe(anthropicTarget)
  })

  it('keeps pinning a DeepSeek encrypted-reasoning continuation even after streaming plaintext deltas', async () => {
    const origin = 'deepseek-v4.1-flash'
    const anthropicTarget = 'deepseek-flash'
    addModel(origin, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    addModel(anthropicTarget, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const encryptedContent = 'cipher-ds-1'
    const upstream: Array<{
      url: string
      body: { model?: string; messages?: Array<{ role: string; encrypted_content?: string }> }
    }> = []
    mocks.transport.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        model?: string
        messages?: Array<{ role: string; encrypted_content?: string }>
      }
      upstream.push({ url: String(url), body })
      if (upstream.length === 1) {
        const chunks = [
          { delta: { reasoning_content: 'Thinking summary' }, finish_reason: null },
          {
            delta: {
              content: '',
              reasoning_content: '',
              encrypted_content: encryptedContent,
              tool_calls: [
                { index: 0, id: 'call_enc_1', type: 'function', function: { name: 'echo', arguments: '{"value":7}' } }
              ]
            },
            finish_reason: null
          },
          { delta: {}, finish_reason: 'tool_calls' }
        ].map(
          (choice) =>
            `data: ${JSON.stringify({ id: 'ds-enc', object: 'chat.completion.chunk', created: 1, model: origin, choices: [{ index: 0, ...choice }] })}\n\n`
        )
        return new Response(`${chunks.join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(
        `data: ${JSON.stringify({
          id: 'ds-enc-2',
          object: 'chat.completion.chunk',
          created: 1,
          model: origin,
          choices: [{ index: 0, delta: { content: 'Pinned encrypted' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })

    const user: MessageParam = { role: 'user', content: 'Call echo' }
    const first = await request([user], true, { model: `wire:${origin}` })
    const call = first.content.find((block) => block.type === 'tool_use')!
    const reply = await request(
      [
        user,
        { role: 'assistant', content: first.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: '7' }] }
      ],
      false,
      { model: `wire:${anthropicTarget}` }
    )
    expect(reply.content).toMatchObject([{ type: 'text', text: 'Pinned encrypted' }])
    expect(upstream[1].url).toContain('openai.test')
    expect(upstream[1].body.model).toBe(origin)
    expect(upstream[1].body.messages?.find((m) => m.role === 'assistant')?.encrypted_content).toBe(encryptedContent)
  })

  it('recovers through Pi Durable when DeepSeek streams read tool arguments missing a closing brace', async () => {
    const modelId = 'deepseek-v4.1-flash'
    addModel(modelId, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    const toolCallId = 'call_00_xs1zztwpo8ktcrouvo8saapg'
    const malformedArgs = '{"path": "/tmp/az_ax2.png", "intent": "确认辅助功能列表中 Cherry Studio 的开关状态"'
    const validArgs = `${malformedArgs}}`
    const upstreamRequests: Array<{
      messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>
    }> = []

    const sseResponse = (chunks: Array<{ delta: object; finish_reason: string | null }>) => {
      const lines = chunks.map(
        (choice) =>
          `data: ${JSON.stringify({
            id: `chatcmpl-${upstreamRequests.length}`,
            object: 'chat.completion.chunk',
            created: 1,
            model: modelId,
            choices: [{ index: 0, ...choice }]
          })}\n\n`
      )
      return new Response(`${lines.join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' }
      })
    }

    mocks.transport.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>
      }
      upstreamRequests.push(body)
      if (upstreamRequests.length === 1) {
        return sseResponse([
          {
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: toolCallId,
                  type: 'function',
                  function: { name: 'read', arguments: '{"path": "/tmp/az_ax2.png",' }
                }
              ]
            },
            finish_reason: null
          },
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: ' "intent": "确认辅助功能列表中 Cherry Studio 的开关状态"' }
                }
              ]
            },
            finish_reason: null
          },
          { delta: {}, finish_reason: 'tool_calls' }
        ])
      }
      if (upstreamRequests.length === 2) {
        return sseResponse([
          {
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_fixed',
                  type: 'function',
                  function: { name: 'read', arguments: validArgs }
                }
              ]
            },
            finish_reason: null
          },
          { delta: {}, finish_reason: 'tool_calls' }
        ])
      }
      return sseResponse([{ delta: { role: 'assistant', content: '已确认开关状态' }, finish_reason: 'stop' }])
    })

    const executed: unknown[] = []
    const readTool = defineTool({
      name: 'read',
      description: 'Read a file',
      parameters: obj({ path: str(), intent: opt(str()) }),
      async execute(args) {
        executed.push(args)
        return { output: [{ type: 'text', text: 'image loaded' }] }
      }
    })

    const objectTransports = createGatewayObjectTransports({
      agentContext: {
        agentSessionId: mocks.sessionId,
        reasoningEffort: 'default',
        fastMode: false,
        resolveUsage: () => undefined
      }
    })
    const nativeStream = await loadPiApiStreamSimple('openai-completions')
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false
    })
    modelRuntime.registerProvider('wire', {
      api: 'openai-completions',
      apiKey: 'cherry-object-transport',
      baseUrl: 'http://cherry-runtime.invalid',
      models: [
        {
          id: `wire:${modelId}`,
          name: modelId,
          api: 'openai-completions',
          baseUrl: 'http://cherry-runtime.invalid',
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: 4_096
        }
      ],
      streamSimple: (model, context, options) =>
        nativeStream(model, context, {
          ...options,
          maxRetries: 0,
          objectTransports
        })
    })
    const registeredModel = modelRuntime.getModel('wire', `wire:${modelId}`)!
    const registry = createRegistry()
    registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
    const created = await createPiDurableRuntime({
      backendId: runtimeId('gateway-prod-fixture'),
      openStorage: async () => new MemoryStorage(),
      harness: {
        models: modelRuntime,
        registry,
        settings: { retry: { enabled: false } },
        onReport: () => {}
      },
      behavior: createTestBehavior(registeredModel)
    })
    if (created.status !== 'confirmed') throw new Error(created.error.message)
    const runtime = created.value
    try {
      const opened = await runtime.create({
        ownership: { kind: 'ownerless' },
        agent: {
          model: { provider: registeredModel.provider, modelId: registeredModel.id },
          instructions: 'You are Cherry.',
          cwd: tempDir('prod-read-recovery')
        }
      })
      if (opened.status !== 'confirmed') throw new Error(opened.error.message)
      const handle = opened.value
      const inputs = new Map<string, InputState>()
      const observed = await handle.observe((event) => {
        if (event.type === 'snapshot') {
          for (const input of event.inputs) if (input.inputId) inputs.set(input.inputId, input)
        } else if (event.type === 'input.changed' && event.input.inputId) inputs.set(event.input.inputId, event.input)
      })
      if (observed.status !== 'confirmed') throw new Error(observed.error.message)

      const inputId = runtimeId<'input'>('check-accessibility')
      const submitted = await handle.input.submit!({ inputId, text: '检查辅助功能开关状态' })
      if (submitted.status !== 'acknowledged') throw new Error(submitted.error.message)
      await runtime.settled()
      await observed.value.drain()

      const inputState = inputs.get(inputId)
      const archived = await handle.archive()
      if (archived.status !== 'confirmed') throw new Error(archived.error.message)

      expect(executed).toEqual([{ path: '/tmp/az_ax2.png', intent: '确认辅助功能列表中 Cherry Studio 的开关状态' }])
      expect(upstreamRequests).toHaveLength(3)
      const toolErrorMsg = upstreamRequests[1].messages.find((m) => m.role === 'tool' && m.tool_call_id === toolCallId)
      expect(toolErrorMsg).toBeDefined()
      const errorContent =
        typeof toolErrorMsg?.content === 'string' ? toolErrorMsg.content : JSON.stringify(toolErrorMsg?.content)
      expect(errorContent).toContain('Invalid arguments for tool "read"')
      expect(errorContent).toContain("Expected ',' or '}' after property value in JSON at position 69")
      expect(errorContent).toContain(malformedArgs)
      expect(inputState?.outcome).toBe('completed')
      expect(archived.value.messages.flatMap((message) => message.parts)).toContainEqual(
        expect.objectContaining({ type: 'dynamic-tool', toolCallId, state: 'output-error' })
      )
      expect(archived.value.messages.findLast((message) => message.role === 'assistant')?.parts).toMatchObject([
        { type: 'text', text: '已确认开关状态' }
      ])
    } finally {
      await runtime.shutdown()
    }
  })

  describe('issue #30136 gemini-4-carbon OpenAI-compatible Work replay', () => {
    function seedMoonshotProvider(models: string[]) {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'moonshot',
          name: 'Moonshot Custom',
          isEnabled: true,
          orderKey: 'a1',
          apiKeys: [{ id: 'moonshot-key', key: 'moonshot-secret', isEnabled: true }],
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
              baseUrl: 'https://moonshot.test/v1',
              adapterFamily: 'openai-compatible'
            }
          },
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        })
        .run()
      dbh.db
        .insert(userModelTable)
        .values(
          models.map((modelId, index) => ({
            id: `moonshot::${modelId}`,
            providerId: 'moonshot',
            modelId,
            name: modelId,
            capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
            supportsStreaming: true,
            isEnabled: true,
            orderKey: `a${index + 1}`,
            endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
          }))
        )
        .run()
      return {
        provider: providerService.getByProviderId('moonshot'),
        models: Object.fromEntries(models.map((modelId) => [modelId, modelService.getByKey('moonshot', modelId)]))
      }
    }

    function openAiSse(modelId: string, id: string, chunks: Array<{ delta: object; finish_reason: string | null }>) {
      const lines = chunks.map(
        (choice) =>
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created: 1,
            model: modelId,
            choices: [{ index: 0, ...choice }]
          })}\n\n`
      )
      return new Response(`${lines.join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' }
      })
    }

    async function observeInputs(handle: PiDurableThreadHandle) {
      const inputs = new Map<string, InputState>()
      const observed = await handle.observe((event) => {
        if (event.type === 'snapshot') {
          for (const input of event.inputs) if (input.inputId) inputs.set(input.inputId, input)
        } else if (event.type === 'input.changed' && event.input.inputId) inputs.set(event.input.inputId, event.input)
      })
      if (observed.status !== 'confirmed') throw new Error(observed.error.message)
      return { inputs, drain: () => observed.value.drain() }
    }

    function assistantTexts(messages: readonly RuntimeMessage[]): string[] {
      return messages
        .filter((message) => message.role === 'assistant')
        .flatMap((message) => message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
    }

    beforeEach(() => {
      MockMainCacheServiceUtils.resetMocks()
    })

    it('replays a fresh gemini-4-carbon unsigned tool turn without skip_thought_signature_validator and keeps pairing intact', async () => {
      const { provider, models } = seedMoonshotProvider(['gemini-4-carbon'])
      const model = models['gemini-4-carbon']
      const upstreamRequests: Array<{
        messages: Array<{
          role: string
          content?: unknown
          tool_call_id?: string
          tool_calls?: Array<{ id: string; extra_content?: unknown }>
        }>
      }> = []

      mocks.transport.mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        upstreamRequests.push(body)
        if (upstreamRequests.length === 1) {
          return openAiSse('gemini-4-carbon', 'cmpl-fresh-1', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_30136_fresh',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        return openAiSse('gemini-4-carbon', 'cmpl-fresh-2', [
          { delta: { role: 'assistant', content: 'Fresh turn ok' }, finish_reason: 'stop' }
        ])
      })

      const binding = await createPiGatewayModelBinding({ sessionId: 'session-30136-fresh' }, provider, model)
      const readTool = defineTool({
        name: 'read',
        description: 'Read a file',
        parameters: obj({}),
        async execute() {
          return { output: [{ type: 'text', text: 'file contents' }] }
        }
      })
      const registry = createRegistry()
      registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
      const created = await createPiDurableRuntime({
        backendId: runtimeId('gateway-30136-fresh'),
        openStorage: async () => new MemoryStorage(),
        harness: {
          models: binding.modelRuntime,
          registry,
          settings: { retry: { enabled: false } },
          onReport: () => {}
        },
        behavior: createTestBehavior(binding.model)
      })
      if (created.status !== 'confirmed') throw new Error(created.error.message)
      const runtime = created.value
      try {
        const opened = await runtime.create({
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: binding.model.provider, modelId: binding.model.id },
            instructions: 'You are Cherry.',
            cwd: tempDir('30136-fresh')
          }
        })
        if (opened.status !== 'confirmed') throw new Error(opened.error.message)
        const handle = opened.value
        const observer = await observeInputs(handle)
        const inputId = runtimeId<'input'>('fresh-in')
        const submitted = await handle.input.submit!({ inputId, text: 'Read it' })
        if (submitted.status !== 'acknowledged') throw new Error(submitted.error.message)
        await runtime.settled()
        await observer.drain()
        const archived = await handle.archive()
        if (archived.status !== 'confirmed') throw new Error(archived.error.message)

        expect(upstreamRequests).toHaveLength(2)
        expect(upstreamRequests[0].messages.map((m) => m.role)).toEqual(['system', 'user'])
        expect(upstreamRequests[1].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
        const assistant = upstreamRequests[1].messages[2]
        const tool = upstreamRequests[1].messages[3]
        expect(assistant.tool_calls?.[0]?.id).toBe('call_30136_fresh')
        expect(tool.tool_call_id).toBe('call_30136_fresh')
        expect(assistant.tool_calls?.[0]).not.toHaveProperty('extra_content')
        expect(JSON.stringify(upstreamRequests[1])).not.toContain('skip_thought_signature_validator')
        expect(observer.inputs.get(inputId)?.outcome).toBe('completed')
        expect(assistantTexts(archived.value.messages)).toContain('Fresh turn ok')
      } finally {
        await runtime.shutdown()
      }
    })

    it('replays a real thought_signature on gemini-4-carbon without overwriting it and omits it after switching models', async () => {
      const { provider, models } = seedMoonshotProvider(['gemini-4-carbon', 'other-model'])
      const carbonModel = models['gemini-4-carbon']
      const otherModel = models['other-model']
      const upstreamRequests: Array<{
        model: string
        messages: Array<{
          role: string
          tool_call_id?: string
          tool_calls?: Array<{ id: string; extra_content?: { google?: { thought_signature?: string } } }>
        }>
      }> = []

      mocks.transport.mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        upstreamRequests.push(body)
        if (upstreamRequests.length === 1) {
          return openAiSse('gemini-4-carbon', 'cmpl-sig-1', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_30136_signed',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' },
                    extra_content: { google: { thought_signature: 'real-sig-30136' } }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        if (upstreamRequests.length === 2) {
          return openAiSse('gemini-4-carbon', 'cmpl-sig-2', [
            { delta: { role: 'assistant', content: 'Signed turn done' }, finish_reason: 'stop' }
          ])
        }
        return openAiSse('other-model', 'cmpl-sig-3', [
          { delta: { role: 'assistant', content: 'Switched ok' }, finish_reason: 'stop' }
        ])
      })

      const carbonBinding = await createPiGatewayModelBinding({ sessionId: 'session-30136-sig' }, provider, carbonModel)
      const otherBinding = await createPiGatewayModelBinding(
        { sessionId: 'session-30136-sig' },
        provider,
        otherModel,
        undefined,
        carbonBinding.modelRuntime
      )
      const readTool = defineTool({
        name: 'read',
        description: 'Read a file',
        parameters: obj({}),
        async execute() {
          return { output: [{ type: 'text', text: 'file contents' }] }
        }
      })
      const registry = createRegistry()
      registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
      const created = await createPiDurableRuntime({
        backendId: runtimeId('gateway-30136-sig'),
        openStorage: async () => new MemoryStorage(),
        harness: {
          models: carbonBinding.modelRuntime,
          registry,
          settings: { retry: { enabled: false } },
          onReport: () => {}
        },
        behavior: createTestBehavior(carbonBinding.model)
      })
      if (created.status !== 'confirmed') throw new Error(created.error.message)
      const runtime = created.value
      try {
        const opened = await runtime.create({
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: carbonBinding.model.provider, modelId: carbonBinding.model.id },
            instructions: 'You are Cherry.',
            cwd: tempDir('30136-sig')
          }
        })
        if (opened.status !== 'confirmed') throw new Error(opened.error.message)
        const handle = opened.value
        const observer = await observeInputs(handle)
        const firstId = runtimeId<'input'>('sig-in-1')
        const first = await handle.input.submit!({ inputId: firstId, text: 'Read with signature' })
        if (first.status !== 'acknowledged') throw new Error(first.error.message)
        await runtime.settled()
        await observer.drain()

        expect(upstreamRequests).toHaveLength(2)
        expect(upstreamRequests[1].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
        expect(upstreamRequests[1].messages[2].tool_calls?.[0]?.extra_content?.google?.thought_signature).toBe(
          'real-sig-30136'
        )
        expect(JSON.stringify(upstreamRequests[1])).not.toContain('skip_thought_signature_validator')
        expect(observer.inputs.get(firstId)?.outcome).toBe('completed')

        await handle.durable.configure({
          model: { provider: otherBinding.model.provider, modelId: otherBinding.model.id }
        })
        const secondId = runtimeId<'input'>('sig-in-2')
        const second = await handle.input.submit!({ inputId: secondId, text: 'Continue on other' })
        if (second.status !== 'acknowledged') throw new Error(second.error.message)
        await runtime.settled()
        await observer.drain()
        const archived = await handle.archive()
        if (archived.status !== 'confirmed') throw new Error(archived.error.message)

        expect(upstreamRequests).toHaveLength(3)
        expect(upstreamRequests[2].model).toBe('other-model')
        expect(upstreamRequests[2].messages.map((m) => m.role)).toEqual([
          'system',
          'user',
          'assistant',
          'tool',
          'assistant',
          'user'
        ])
        expect(JSON.stringify(upstreamRequests[2])).not.toContain('real-sig-30136')
        expect(JSON.stringify(upstreamRequests[2])).not.toContain('skip_thought_signature_validator')
        expect(observer.inputs.get(secondId)?.outcome).toBe('completed')
        expect(assistantTexts(archived.value.messages)).toEqual(
          expect.arrayContaining(['Signed turn done', 'Switched ok'])
        )
      } finally {
        await runtime.shutdown()
      }
    })

    it.each(['gemini-4-carbon', 'gemini-3-flash-preview'] as const)(
      'omits skip_thought_signature_validator for foreign tool history after switching to %s',
      async (targetModelId) => {
        const { provider, models } = seedMoonshotProvider(['other-model', targetModelId])
        const originModel = models['other-model']
        const targetModel = models[targetModelId]
        const upstreamRequests: Array<{
          model: string
          messages: Array<{
            role: string
            tool_call_id?: string
            tool_calls?: Array<{ id: string; extra_content?: unknown }>
          }>
        }> = []

        mocks.transport.mockImplementation(async (_url, init) => {
          const body = JSON.parse(String(init?.body))
          upstreamRequests.push(body)
          if (upstreamRequests.length === 1) {
            return openAiSse('other-model', 'cmpl-sw-1', [
              {
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_30136_sw_${targetModelId}`,
                      type: 'function',
                      function: { name: 'read', arguments: '{}' }
                    }
                  ]
                },
                finish_reason: null
              },
              { delta: {}, finish_reason: 'tool_calls' }
            ])
          }
          if (upstreamRequests.length === 2) {
            return openAiSse('other-model', 'cmpl-sw-2', [
              { delta: { role: 'assistant', content: 'Origin done' }, finish_reason: 'stop' }
            ])
          }
          return openAiSse(targetModelId, 'cmpl-sw-3', [
            { delta: { role: 'assistant', content: 'Target done' }, finish_reason: 'stop' }
          ])
        })

        const originBinding = await createPiGatewayModelBinding(
          { sessionId: `session-30136-sw-${targetModelId}` },
          provider,
          originModel
        )
        const targetBinding = await createPiGatewayModelBinding(
          { sessionId: `session-30136-sw-${targetModelId}` },
          provider,
          targetModel,
          undefined,
          originBinding.modelRuntime
        )
        const readTool = defineTool({
          name: 'read',
          description: 'Read a file',
          parameters: obj({}),
          async execute() {
            return { output: [{ type: 'text', text: 'file contents' }] }
          }
        })
        const registry = createRegistry()
        registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
        const created = await createPiDurableRuntime({
          backendId: runtimeId(`gateway-30136-sw-${targetModelId}`),
          openStorage: async () => new MemoryStorage(),
          harness: {
            models: originBinding.modelRuntime,
            registry,
            settings: { retry: { enabled: false } },
            onReport: () => {}
          },
          behavior: createTestBehavior(originBinding.model)
        })
        if (created.status !== 'confirmed') throw new Error(created.error.message)
        const runtime = created.value
        try {
          const opened = await runtime.create({
            ownership: { kind: 'ownerless' },
            agent: {
              model: { provider: originBinding.model.provider, modelId: originBinding.model.id },
              instructions: 'You are Cherry.',
              cwd: tempDir(`30136-sw-${targetModelId}`)
            }
          })
          if (opened.status !== 'confirmed') throw new Error(opened.error.message)
          const handle = opened.value
          const observer = await observeInputs(handle)
          const firstId = runtimeId<'input'>('sw-in-1')
          const first = await handle.input.submit!({ inputId: firstId, text: 'Start on other' })
          if (first.status !== 'acknowledged') throw new Error(first.error.message)
          await runtime.settled()
          await observer.drain()
          expect(observer.inputs.get(firstId)?.outcome).toBe('completed')

          await handle.durable.configure({
            model: { provider: targetBinding.model.provider, modelId: targetBinding.model.id }
          })
          const secondId = runtimeId<'input'>('sw-in-2')
          const second = await handle.input.submit!({ inputId: secondId, text: 'Follow up' })
          if (second.status !== 'acknowledged') throw new Error(second.error.message)
          await runtime.settled()
          await observer.drain()
          const archived = await handle.archive()
          if (archived.status !== 'confirmed') throw new Error(archived.error.message)

          expect(upstreamRequests).toHaveLength(3)
          expect(upstreamRequests[2].model).toBe(targetModelId)
          expect(upstreamRequests[2].messages.map((m) => m.role)).toEqual([
            'system',
            'user',
            'assistant',
            'tool',
            'assistant',
            'user'
          ])
          expect(upstreamRequests[2].messages[2].tool_calls?.[0]?.id).toBe(`call_30136_sw_${targetModelId}`)
          expect(upstreamRequests[2].messages[3].tool_call_id).toBe(`call_30136_sw_${targetModelId}`)
          expect(JSON.stringify(upstreamRequests[2])).not.toContain('thought_signature')
          expect(JSON.stringify(upstreamRequests[2])).not.toContain('skip_thought_signature_validator')
          expect(observer.inputs.get(secondId)?.outcome).toBe('completed')
          expect(assistantTexts(archived.value.messages)).toEqual(
            expect.arrayContaining(['Origin done', 'Target done'])
          )
        } finally {
          await runtime.shutdown()
        }
      }
    )

    it('isolates cached thought_signature across sessions reusing call_0 on the same route', async () => {
      const { provider, models } = seedMoonshotProvider(['gemini-4-carbon'])
      const model = models['gemini-4-carbon']
      type OutboundReq = {
        model: string
        messages: Array<{
          role: string
          tool_call_id?: string
          tool_calls?: Array<{ id: string; extra_content?: { google?: { thought_signature?: string } } }>
        }>
      }
      const sessionARequests: OutboundReq[] = []
      const sessionBRequests: OutboundReq[] = []
      let active: 'A' | 'B' = 'A'

      mocks.transport.mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as OutboundReq
        if (active === 'A') {
          sessionARequests.push(body)
          if (sessionARequests.length === 1) {
            return openAiSse('gemini-4-carbon', 'cmpl-iso-a-1', [
              {
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_0',
                      type: 'function',
                      function: { name: 'read', arguments: '{}' },
                      extra_content: { google: { thought_signature: 'sig-from-A' } }
                    }
                  ]
                },
                finish_reason: null
              },
              { delta: {}, finish_reason: 'tool_calls' }
            ])
          }
          return openAiSse('gemini-4-carbon', 'cmpl-iso-a-2', [
            { delta: { role: 'assistant', content: 'Session A ok' }, finish_reason: 'stop' }
          ])
        }
        sessionBRequests.push(body)
        if (sessionBRequests.length === 1) {
          return openAiSse('gemini-4-carbon', 'cmpl-iso-b-1', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        return openAiSse('gemini-4-carbon', 'cmpl-iso-b-2', [
          { delta: { role: 'assistant', content: 'Session B ok' }, finish_reason: 'stop' }
        ])
      })

      const readTool = defineTool({
        name: 'read',
        description: 'Read a file',
        parameters: obj({}),
        async execute() {
          return { output: [{ type: 'text', text: 'file contents' }] }
        }
      })
      const registryA = createRegistry()
      registryA.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
      const bindingA = await createPiGatewayModelBinding({ sessionId: 'session-30136-A' }, provider, model)
      const createdA = await createPiDurableRuntime({
        backendId: runtimeId('gateway-30136-iso-a'),
        openStorage: async () => new MemoryStorage(),
        harness: {
          models: bindingA.modelRuntime,
          registry: registryA,
          settings: { retry: { enabled: false } },
          onReport: () => {}
        },
        behavior: createTestBehavior(bindingA.model)
      })
      if (createdA.status !== 'confirmed') throw new Error(createdA.error.message)
      const runtimeA = createdA.value
      try {
        const openedA = await runtimeA.create({
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: bindingA.model.provider, modelId: bindingA.model.id },
            instructions: 'You are Cherry.',
            cwd: tempDir('30136-iso-a')
          }
        })
        if (openedA.status !== 'confirmed') throw new Error(openedA.error.message)
        const observerA = await observeInputs(openedA.value)
        const inputIdA = runtimeId<'input'>('iso-a-in')
        const submittedA = await openedA.value.input.submit!({ inputId: inputIdA, text: 'Run A' })
        if (submittedA.status !== 'acknowledged') throw new Error(submittedA.error.message)
        await runtimeA.settled()
        await observerA.drain()
        const archivedA = await openedA.value.archive()
        if (archivedA.status !== 'confirmed') throw new Error(archivedA.error.message)

        expect(sessionARequests).toHaveLength(2)
        expect(sessionARequests[1].messages[2].tool_calls?.[0]?.extra_content?.google?.thought_signature).toBe(
          'sig-from-A'
        )
        expect(observerA.inputs.get(inputIdA)?.outcome).toBe('completed')
        expect(assistantTexts(archivedA.value.messages)).toContain('Session A ok')
      } finally {
        await runtimeA.shutdown()
      }

      active = 'B'
      const registryB = createRegistry()
      registryB.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
      const bindingB = await createPiGatewayModelBinding({ sessionId: 'session-30136-B' }, provider, model)
      const createdB = await createPiDurableRuntime({
        backendId: runtimeId('gateway-30136-iso-b'),
        openStorage: async () => new MemoryStorage(),
        harness: {
          models: bindingB.modelRuntime,
          registry: registryB,
          settings: { retry: { enabled: false } },
          onReport: () => {}
        },
        behavior: createTestBehavior(bindingB.model)
      })
      if (createdB.status !== 'confirmed') throw new Error(createdB.error.message)
      const runtimeB = createdB.value
      try {
        const openedB = await runtimeB.create({
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: bindingB.model.provider, modelId: bindingB.model.id },
            instructions: 'You are Cherry.',
            cwd: tempDir('30136-iso-b')
          }
        })
        if (openedB.status !== 'confirmed') throw new Error(openedB.error.message)
        const observerB = await observeInputs(openedB.value)
        const inputIdB = runtimeId<'input'>('iso-b-in')
        const submittedB = await openedB.value.input.submit!({ inputId: inputIdB, text: 'Run B' })
        if (submittedB.status !== 'acknowledged') throw new Error(submittedB.error.message)
        await runtimeB.settled()
        await observerB.drain()
        const archivedB = await openedB.value.archive()
        if (archivedB.status !== 'confirmed') throw new Error(archivedB.error.message)

        expect(sessionBRequests).toHaveLength(2)
        expect(sessionBRequests[1].messages[2].tool_calls?.[0]?.id).toBe('call_0')
        expect(sessionBRequests[1].messages[3].tool_call_id).toBe('call_0')
        expect(sessionBRequests[1].messages[2].tool_calls?.[0]).not.toHaveProperty('extra_content')
        expect(JSON.stringify(sessionBRequests[1])).not.toContain('sig-from-A')
        expect(JSON.stringify(sessionBRequests[1])).not.toContain('skip_thought_signature_validator')
        expect(observerB.inputs.get(inputIdB)?.outcome).toBe('completed')
        expect(assistantTexts(archivedB.value.messages)).toContain('Session B ok')
      } finally {
        await runtimeB.shutdown()
      }
    })

    it.each(['gemini-4-carbon', 'gemini-3-flash-preview'] as const)(
      'does not bypass foreign-history omission with a cached call_0 signature when switching to %s',
      async (targetModelId) => {
        const { provider, models } = seedMoonshotProvider(['other-model', targetModelId])
        const originModel = models['other-model']
        const targetModel = models[targetModelId]
        type OutboundReq = {
          model: string
          messages: Array<{
            role: string
            tool_call_id?: string
            tool_calls?: Array<{ id: string; extra_content?: unknown }>
          }>
        }
        const seedRequests: OutboundReq[] = []
        const foreignRequests: OutboundReq[] = []
        let active: 'seed' | 'foreign' = 'seed'

        mocks.transport.mockImplementation(async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as OutboundReq
          if (active === 'seed') {
            seedRequests.push(body)
            if (seedRequests.length === 1) {
              return openAiSse(targetModelId, 'cmpl-fseed-1', [
                {
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_0',
                        type: 'function',
                        function: { name: 'read', arguments: '{}' },
                        extra_content: { google: { thought_signature: 'sig-from-A' } }
                      }
                    ]
                  },
                  finish_reason: null
                },
                { delta: {}, finish_reason: 'tool_calls' }
              ])
            }
            return openAiSse(targetModelId, 'cmpl-fseed-2', [
              { delta: { role: 'assistant', content: 'Seed ok' }, finish_reason: 'stop' }
            ])
          }
          foreignRequests.push(body)
          if (foreignRequests.length === 1) {
            return openAiSse('other-model', 'cmpl-for-1', [
              {
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_0',
                      type: 'function',
                      function: { name: 'read', arguments: '{}' }
                    }
                  ]
                },
                finish_reason: null
              },
              { delta: {}, finish_reason: 'tool_calls' }
            ])
          }
          if (foreignRequests.length === 2) {
            return openAiSse('other-model', 'cmpl-for-2', [
              { delta: { role: 'assistant', content: 'Origin ok' }, finish_reason: 'stop' }
            ])
          }
          return openAiSse(targetModelId, 'cmpl-for-3', [
            { delta: { role: 'assistant', content: 'Target ok' }, finish_reason: 'stop' }
          ])
        })

        const readTool = defineTool({
          name: 'read',
          description: 'Read a file',
          parameters: obj({}),
          async execute() {
            return { output: [{ type: 'text', text: 'file contents' }] }
          }
        })
        const seedRegistry = createRegistry()
        seedRegistry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
        const seedBinding = await createPiGatewayModelBinding(
          { sessionId: `session-30136-seed-${targetModelId}` },
          provider,
          targetModel
        )
        const seedCreated = await createPiDurableRuntime({
          backendId: runtimeId(`gateway-30136-fseed-${targetModelId}`),
          openStorage: async () => new MemoryStorage(),
          harness: {
            models: seedBinding.modelRuntime,
            registry: seedRegistry,
            settings: { retry: { enabled: false } },
            onReport: () => {}
          },
          behavior: createTestBehavior(seedBinding.model)
        })
        if (seedCreated.status !== 'confirmed') throw new Error(seedCreated.error.message)
        const seedRuntime = seedCreated.value
        try {
          const openedSeed = await seedRuntime.create({
            ownership: { kind: 'ownerless' },
            agent: {
              model: { provider: seedBinding.model.provider, modelId: seedBinding.model.id },
              instructions: 'You are Cherry.',
              cwd: tempDir(`30136-fseed-${targetModelId}`)
            }
          })
          if (openedSeed.status !== 'confirmed') throw new Error(openedSeed.error.message)
          const sub = await openedSeed.value.input.submit!({ inputId: runtimeId('fseed-in'), text: 'Seed' })
          if (sub.status !== 'acknowledged') throw new Error(sub.error.message)
          await seedRuntime.settled()
          expect(seedRequests).toHaveLength(2)
        } finally {
          await seedRuntime.shutdown()
        }

        active = 'foreign'
        const foreignRegistry = createRegistry()
        foreignRegistry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
        const originBinding = await createPiGatewayModelBinding(
          { sessionId: `session-30136-foreign-${targetModelId}` },
          provider,
          originModel
        )
        const targetBinding = await createPiGatewayModelBinding(
          { sessionId: `session-30136-foreign-${targetModelId}` },
          provider,
          targetModel,
          undefined,
          originBinding.modelRuntime
        )
        const foreignCreated = await createPiDurableRuntime({
          backendId: runtimeId(`gateway-30136-foreign-${targetModelId}`),
          openStorage: async () => new MemoryStorage(),
          harness: {
            models: originBinding.modelRuntime,
            registry: foreignRegistry,
            settings: { retry: { enabled: false } },
            onReport: () => {}
          },
          behavior: createTestBehavior(originBinding.model)
        })
        if (foreignCreated.status !== 'confirmed') throw new Error(foreignCreated.error.message)
        const foreignRuntime = foreignCreated.value
        try {
          const openedForeign = await foreignRuntime.create({
            ownership: { kind: 'ownerless' },
            agent: {
              model: { provider: originBinding.model.provider, modelId: originBinding.model.id },
              instructions: 'You are Cherry.',
              cwd: tempDir(`30136-foreign-${targetModelId}`)
            }
          })
          if (openedForeign.status !== 'confirmed') throw new Error(openedForeign.error.message)
          const handle = openedForeign.value
          const observer = await observeInputs(handle)
          const firstId = runtimeId<'input'>('foreign-in-1')
          const first = await handle.input.submit!({ inputId: firstId, text: 'Start on other' })
          if (first.status !== 'acknowledged') throw new Error(first.error.message)
          await foreignRuntime.settled()
          await observer.drain()
          expect(observer.inputs.get(firstId)?.outcome).toBe('completed')

          await handle.durable.configure({
            model: { provider: targetBinding.model.provider, modelId: targetBinding.model.id }
          })
          const secondId = runtimeId<'input'>('foreign-in-2')
          const second = await handle.input.submit!({ inputId: secondId, text: 'Follow up' })
          if (second.status !== 'acknowledged') throw new Error(second.error.message)
          await foreignRuntime.settled()
          await observer.drain()
          const archived = await handle.archive()
          if (archived.status !== 'confirmed') throw new Error(archived.error.message)

          expect(foreignRequests).toHaveLength(3)
          expect(foreignRequests[2].model).toBe(targetModelId)
          expect(foreignRequests[2].messages[2].tool_calls?.[0]?.id).toBe('call_0')
          expect(foreignRequests[2].messages[3].tool_call_id).toBe('call_0')
          expect(foreignRequests[2].messages[2].tool_calls?.[0]).not.toHaveProperty('extra_content')
          expect(JSON.stringify(foreignRequests[2])).not.toContain('sig-from-A')
          expect(JSON.stringify(foreignRequests[2])).not.toContain('thought_signature')
          expect(JSON.stringify(foreignRequests[2])).not.toContain('skip_thought_signature_validator')
          expect(observer.inputs.get(secondId)?.outcome).toBe('completed')
          expect(assistantTexts(archived.value.messages)).toEqual(expect.arrayContaining(['Origin ok', 'Target ok']))
        } finally {
          await foreignRuntime.shutdown()
        }
      }
    )

    it('keeps per-turn signatures isolated when the same session reuses call_0 across multiple turns', async () => {
      const { provider, models } = seedMoonshotProvider(['gemini-4-carbon'])
      const model = models['gemini-4-carbon']
      type OutboundReq = {
        messages: Array<{
          role: string
          tool_call_id?: string
          tool_calls?: Array<{ id: string; extra_content?: { google?: { thought_signature?: string } } }>
        }>
      }
      const upstreamRequests: OutboundReq[] = []

      mocks.transport.mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as OutboundReq
        upstreamRequests.push(body)
        if (upstreamRequests.length === 1) {
          return openAiSse('gemini-4-carbon', 'cmpl-mt-1', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' },
                    extra_content: { google: { thought_signature: 'sig-turn-1' } }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        if (upstreamRequests.length === 2) {
          return openAiSse('gemini-4-carbon', 'cmpl-mt-2', [
            { delta: { role: 'assistant', content: 'Turn 1 done' }, finish_reason: 'stop' }
          ])
        }
        if (upstreamRequests.length === 3) {
          return openAiSse('gemini-4-carbon', 'cmpl-mt-3', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' },
                    extra_content: { google: { thought_signature: 'sig-turn-2' } }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        return openAiSse('gemini-4-carbon', 'cmpl-mt-4', [
          { delta: { role: 'assistant', content: 'Turn 2 done' }, finish_reason: 'stop' }
        ])
      })

      const binding = await createPiGatewayModelBinding({ sessionId: 'session-30136-multiturn' }, provider, model)
      const readTool = defineTool({
        name: 'read',
        description: 'Read a file',
        parameters: obj({}),
        async execute() {
          return { output: [{ type: 'text', text: 'file contents' }] }
        }
      })
      const registry = createRegistry()
      registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
      const created = await createPiDurableRuntime({
        backendId: runtimeId('gateway-30136-multiturn'),
        openStorage: async () => new MemoryStorage(),
        harness: {
          models: binding.modelRuntime,
          registry,
          settings: { retry: { enabled: false } },
          onReport: () => {}
        },
        behavior: createTestBehavior(binding.model)
      })
      if (created.status !== 'confirmed') throw new Error(created.error.message)
      const runtime = created.value
      try {
        const opened = await runtime.create({
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: binding.model.provider, modelId: binding.model.id },
            instructions: 'You are Cherry.',
            cwd: tempDir('30136-multiturn')
          }
        })
        if (opened.status !== 'confirmed') throw new Error(opened.error.message)
        const handle = opened.value
        const observer = await observeInputs(handle)
        for (const [id, text] of [
          ['mt-in-1', 'Turn 1'],
          ['mt-in-2', 'Turn 2']
        ] as const) {
          const submitted = await handle.input.submit!({ inputId: runtimeId(id), text })
          if (submitted.status !== 'acknowledged') throw new Error(submitted.error.message)
          await runtime.settled()
        }
        await observer.drain()
        const archived = await handle.archive()
        if (archived.status !== 'confirmed') throw new Error(archived.error.message)

        expect(upstreamRequests).toHaveLength(4)
        const toolCallsIn = (req: OutboundReq) =>
          req.messages.filter((m) => m.role === 'assistant' && m.tool_calls?.length).map((m) => m.tool_calls![0])

        const turn1Calls = toolCallsIn(upstreamRequests[1])
        expect(turn1Calls).toHaveLength(1)
        expect(turn1Calls[0]?.extra_content?.google?.thought_signature).toBe('sig-turn-1')

        // Global toolCallId deduplication (#22441) retains Turn 1's call_0 slot;
        // Turn 2's same-ID call must not overwrite Turn 1's cached signature.
        const turn2Calls = toolCallsIn(upstreamRequests[3])
        expect(turn2Calls).toHaveLength(1)
        expect(turn2Calls[0]?.extra_content?.google?.thought_signature).toBe('sig-turn-1')
        expect(JSON.stringify(upstreamRequests[3])).not.toContain('sig-turn-2')
        expect(JSON.stringify(upstreamRequests[3])).not.toContain('skip_thought_signature_validator')
        expect(observer.inputs.get('mt-in-1')?.outcome).toBe('completed')
        expect(observer.inputs.get('mt-in-2')?.outcome).toBe('completed')
        expect(assistantTexts(archived.value.messages)).toEqual(expect.arrayContaining(['Turn 1 done', 'Turn 2 done']))
      } finally {
        await runtime.shutdown()
      }
    })

    it('does not restore a compacted signed call_0 signature onto a later unsigned call_0', async () => {
      const { provider, models } = seedMoonshotProvider(['gemini-4-carbon'])
      const model = models['gemini-4-carbon']
      type OutboundReq = {
        messages: Array<{
          role: string
          tool_call_id?: string
          tool_calls?: Array<{ id: string; extra_content?: { google?: { thought_signature?: string } } }>
        }>
      }
      const upstreamRequests: OutboundReq[] = []

      mocks.transport.mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as OutboundReq
        upstreamRequests.push(body)
        if (upstreamRequests.length === 1) {
          return openAiSse('gemini-4-carbon', 'cmpl-cmp-1', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' },
                    extra_content: { google: { thought_signature: 'sig-before-compact' } }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        if (upstreamRequests.length === 2) {
          return openAiSse('gemini-4-carbon', 'cmpl-cmp-2', [
            { delta: { role: 'assistant', content: 'Turn 1 done' }, finish_reason: 'stop' }
          ])
        }
        if (upstreamRequests.length === 3) {
          return openAiSse('gemini-4-carbon', 'cmpl-cmp-sum', [
            { delta: { role: 'assistant', content: '## Goal\nSummarized earlier read.' }, finish_reason: 'stop' }
          ])
        }
        if (upstreamRequests.length === 4) {
          return openAiSse('gemini-4-carbon', 'cmpl-cmp-3', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        return openAiSse('gemini-4-carbon', 'cmpl-cmp-4', [
          { delta: { role: 'assistant', content: 'Turn 2 done' }, finish_reason: 'stop' }
        ])
      })

      const binding = await createPiGatewayModelBinding({ sessionId: 'session-30136-compact' }, provider, model)
      const readTool = defineTool({
        name: 'read',
        description: 'Read a file',
        parameters: obj({}),
        async execute() {
          return { output: [{ type: 'text', text: 'file contents' }] }
        }
      })
      const registry = createRegistry()
      registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
      const created = await createPiDurableRuntime({
        backendId: runtimeId('gateway-30136-compact'),
        openStorage: async () => new MemoryStorage(),
        harness: {
          models: binding.modelRuntime,
          registry,
          settings: { retry: { enabled: false }, compaction: { keepRecentTokens: 1 } },
          onReport: () => {}
        },
        behavior: createTestBehavior(binding.model)
      })
      if (created.status !== 'confirmed') throw new Error(created.error.message)
      const runtime = created.value
      try {
        const opened = await runtime.create({
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: binding.model.provider, modelId: binding.model.id },
            instructions: 'You are Cherry.',
            cwd: tempDir('30136-compact')
          }
        })
        if (opened.status !== 'confirmed') throw new Error(opened.error.message)
        const handle = opened.value
        const observer = await observeInputs(handle)

        const firstId = runtimeId<'input'>('compact-in-1')
        const first = await handle.input.submit!({ inputId: firstId, text: 'Turn 1' })
        if (first.status !== 'acknowledged') throw new Error(first.error.message)
        await runtime.settled()

        const compacted = await handle.durable.compact()
        expect(compacted.status).toBe('confirmed')
        await runtime.settled()

        const secondId = runtimeId<'input'>('compact-in-2')
        const second = await handle.input.submit!({ inputId: secondId, text: 'Turn 2' })
        if (second.status !== 'acknowledged') throw new Error(second.error.message)
        await runtime.settled()
        await observer.drain()
        const archived = await handle.archive()
        if (archived.status !== 'confirmed') throw new Error(archived.error.message)

        expect(upstreamRequests).toHaveLength(5)
        expect(upstreamRequests[1].messages[2].tool_calls?.[0]?.extra_content?.google?.thought_signature).toBe(
          'sig-before-compact'
        )
        expect(upstreamRequests[3].messages.some((m) => m.role === 'tool')).toBe(false)
        const turn2Assistant = upstreamRequests[4].messages.find((m) => m.role === 'assistant' && m.tool_calls?.length)
        expect(turn2Assistant?.tool_calls?.[0]?.id).toBe('call_0')
        expect(turn2Assistant?.tool_calls?.[0]).not.toHaveProperty('extra_content')
        expect(JSON.stringify(upstreamRequests[4])).not.toContain('sig-before-compact')
        expect(JSON.stringify(upstreamRequests[4])).not.toContain('skip_thought_signature_validator')
        expect(observer.inputs.get(firstId)?.outcome).toBe('completed')
        expect(observer.inputs.get(secondId)?.outcome).toBe('completed')
        expect(assistantTexts(archived.value.messages)).toContain('Turn 2 done')
      } finally {
        await runtime.shutdown()
      }
    })

    it('does not leak a thought_signature from an interrupted signed response onto a subsequent unsigned call_0', async () => {
      const { provider, models } = seedMoonshotProvider(['gemini-4-carbon'])
      const model = models['gemini-4-carbon']
      type OutboundReq = {
        messages: Array<{
          role: string
          tool_call_id?: string
          tool_calls?: Array<{ id: string; extra_content?: { google?: { thought_signature?: string } } }>
        }>
      }
      const upstreamRequests: OutboundReq[] = []

      mocks.transport.mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as OutboundReq
        upstreamRequests.push(body)
        if (upstreamRequests.length === 1) {
          const toolChunk = {
            id: 'cmpl-abort-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'gemini-4-carbon',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_0',
                      type: 'function',
                      function: { name: 'read', arguments: '{}' },
                      extra_content: { google: { thought_signature: 'sig-aborted' } }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          }
          const sse = `data: ${JSON.stringify(toolChunk)}\n\n`
          return new Response(sse, {
            headers: { 'content-type': 'text/event-stream' }
          })
        }
        if (upstreamRequests.length === 2) {
          return openAiSse('gemini-4-carbon', 'cmpl-abort-2', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        return openAiSse('gemini-4-carbon', 'cmpl-abort-3', [
          { delta: { role: 'assistant', content: 'Turn 2 after error ok' }, finish_reason: 'stop' }
        ])
      })

      const binding = await createPiGatewayModelBinding({ sessionId: 'session-30136-aborted' }, provider, model)
      const readTool = defineTool({
        name: 'read',
        description: 'Read a file',
        parameters: obj({}),
        async execute() {
          return { output: [{ type: 'text', text: 'file contents' }] }
        }
      })
      const registry = createRegistry()
      registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
      const created = await createPiDurableRuntime({
        backendId: runtimeId('gateway-30136-aborted'),
        openStorage: async () => new MemoryStorage(),
        harness: {
          models: binding.modelRuntime,
          registry,
          settings: { retry: { enabled: false } },
          onReport: () => {}
        },
        behavior: createTestBehavior(binding.model)
      })
      if (created.status !== 'confirmed') throw new Error(created.error.message)
      const runtime = created.value
      try {
        const opened = await runtime.create({
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: binding.model.provider, modelId: binding.model.id },
            instructions: 'You are Cherry.',
            cwd: tempDir('30136-aborted')
          }
        })
        if (opened.status !== 'confirmed') throw new Error(opened.error.message)
        const handle = opened.value
        const observer = await observeInputs(handle)

        const firstId = runtimeId<'input'>('abort-in-1')
        const first = await handle.input.submit!({ inputId: firstId, text: 'Turn 1' })
        if (first.status !== 'acknowledged') throw new Error(first.error.message)
        await runtime.settled()
        await observer.drain()
        expect(observer.inputs.get(firstId)?.outcome).toBe('failed')

        const secondId = runtimeId<'input'>('abort-in-2')
        const second = await handle.input.submit!({ inputId: secondId, text: 'Turn 2' })
        if (second.status !== 'acknowledged') throw new Error(second.error.message)
        await runtime.settled()
        await observer.drain()
        const archived = await handle.archive()
        if (archived.status !== 'confirmed') throw new Error(archived.error.message)

        expect(upstreamRequests).toHaveLength(3)
        const turn2Assistant = upstreamRequests[2].messages.find((m) => m.role === 'assistant' && m.tool_calls?.length)
        expect(turn2Assistant?.tool_calls?.[0]?.id).toBe('call_0')
        expect(turn2Assistant?.tool_calls?.[0]).not.toHaveProperty('extra_content')
        expect(JSON.stringify(upstreamRequests[2])).not.toContain('sig-aborted')
        expect(JSON.stringify(upstreamRequests[2])).not.toContain('skip_thought_signature_validator')
        expect(observer.inputs.get(secondId)?.outcome).toBe('completed')
        expect(assistantTexts(archived.value.messages)).toContain('Turn 2 after error ok')
      } finally {
        await runtime.shutdown()
      }
    })

    it('preserves HTTP 400 status, provider explanation, and bad_request category when upstream rejects tool replay', async () => {
      const { provider, models } = seedMoonshotProvider(['gemini-4-carbon'])
      const model = models['gemini-4-carbon']
      const providerMessage = 'Keep the entire model turn and its original tool results together.'
      const upstreamRequests: unknown[] = []

      mocks.transport.mockImplementation(async (_url, init) => {
        upstreamRequests.push(JSON.parse(String(init?.body)))
        if (upstreamRequests.length === 1) {
          return openAiSse('gemini-4-carbon', 'cmpl-400-1', [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read', arguments: '{}' }
                  }
                ]
              },
              finish_reason: null
            },
            { delta: {}, finish_reason: 'tool_calls' }
          ])
        }
        return new Response(
          JSON.stringify({
            error: {
              message: providerMessage,
              type: 'upstream_error',
              param: '',
              code: 'bad_request'
            }
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      })

      const binding = await createPiGatewayModelBinding({ sessionId: 'session-30136-400' }, provider, model)
      const readTool = defineTool({
        name: 'read',
        description: 'Read a file',
        parameters: obj({}),
        async execute() {
          return { output: [{ type: 'text', text: 'file contents' }] }
        }
      })
      const registry = createRegistry()
      registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))
      const created = await createPiDurableRuntime({
        backendId: runtimeId('gateway-30136-400'),
        openStorage: async () => new MemoryStorage(),
        harness: {
          models: binding.modelRuntime,
          registry,
          settings: { retry: { enabled: false } },
          onReport: () => {}
        },
        behavior: createTestBehavior(binding.model)
      })
      if (created.status !== 'confirmed') throw new Error(created.error.message)
      const runtime = created.value
      try {
        const opened = await runtime.create({
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: binding.model.provider, modelId: binding.model.id },
            instructions: 'You are Cherry.',
            cwd: tempDir('30136-400')
          }
        })
        if (opened.status !== 'confirmed') throw new Error(opened.error.message)
        const handle = opened.value
        const observer = await observeInputs(handle)
        const inputId = runtimeId<'input'>('err-400-in')
        const submitted = await handle.input.submit!({ inputId, text: 'Trigger 400' })
        if (submitted.status !== 'acknowledged') throw new Error(submitted.error.message)
        await runtime.settled()
        await observer.drain()

        expect(upstreamRequests).toHaveLength(2)
        const inputState = observer.inputs.get(inputId)
        expect(inputState?.outcome).toBe('failed')
        const terminal = nativeOutcomeTerminal(inputState!)
        expect(terminal?.status).toBe('error')
        if (terminal?.status !== 'error') throw new Error('Expected error terminal')
        const serialized = serializeError(terminal.error)
        const status = typeof serialized.statusCode === 'number' ? serialized.statusCode : undefined
        expect(status).toBe(400)
        expect(serialized.message).toContain(providerMessage)
        expect(
          classifyErrorCategory({
            text: serialized.message ?? '',
            status
          })
        ).toBe('bad_request')
      } finally {
        await runtime.shutdown()
      }
    })
  })
})
