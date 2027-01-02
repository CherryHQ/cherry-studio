import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createAnthropic } from '@ai-sdk/anthropic'
import { createAzure } from '@ai-sdk/azure'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenResponses } from '@ai-sdk/open-responses'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'
import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import {
  generateText,
  InvalidToolInputError,
  tool,
  type ModelMessage,
  type Tool,
  type ToolSet,
  type UIMessage
} from 'ai'
import { net } from 'electron'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import {
  createAgent,
  generateText as aiCoreGenerateText,
  resolveLanguageModel,
  streamText
} from '@cherrystudio/ai-core'
import { createCherryIn } from '@cherrystudio/ai-sdk-provider'
import { bundledCatalog } from '@cherrystudio/provider-registry/data'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { materializeNativeFilePart } from '@main/ai/messages/fileProcessor'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { FS_READ_TOOL_NAME } from '@shared/ai/builtinTools'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import {
  createUniqueModelId,
  ENDPOINT_TYPE,
  type EndpointType,
  MODEL_CAPABILITY,
  type Model,
  SERVER_TOOL
} from '@shared/data/types/model'

import { bundledCatalog } from '../../../../../../../packages/provider-registry/src/bundled-catalog'
import { makeAssistant, makeModel, makeProvider } from '../../../../__tests__/fixtures'
import { toModelMessages } from '../../../../messages/messageRules'
import {
  DEFAULT_UPSTREAM_BODY_LIMIT,
  outboundMediaBudgetFor,
  pruneOutboundMedia
} from '../../../../messages/outboundMediaBudget'
import type * as ProviderConfigModule from '../../../../provider/config'
import { createDashScopeProvider } from '../../../../provider/custom/dashscope/dashscopeProvider'
import { createNewApi } from '../../../../provider/custom/newapiProvider'

const CONVERSATION = { id: 'conversation-1', topicId: 'topic-1' }
import { createAutomationReplToolEntries } from '../../../../tools/adapters/aiSdk/builtin/AutomationReplTools'
import { createFsReadToolEntry } from '../../../../tools/adapters/aiSdk/builtin/FsReadTool'
import { createGenUiToolEntry } from '../../../../tools/adapters/aiSdk/builtin/GenUiTool'
import type { RequestContext } from '../../../../tools/adapters/aiSdk/context'
import { registry } from '../../../../tools/adapters/aiSdk/registry'
import type { ToolEntry } from '../../../../tools/adapters/aiSdk/types'
import type { AppProviderSettingsMap } from '../../../../types'
import type { AiChatRequest, CallOverrides } from '../../../../types/requests'
import { resetPromptProgressRejectionCache } from '../../../../utils/promptProgressFetch'
import { resetReasoningParamRejectionCache } from '../../../../utils/reasoningParamFallback'
import type { AgentOptions } from '../../loop/types'
import { buildFallbackModels } from '../../retry/buildFallbackModels'
import { createRetryableWrap } from '../../retry/createRetryableWrap'

const {
  preferenceGetMock,
  resolveProviderAiSdkConfigMock,
  listMcpServers,
  listMcpTools,
  getMcpInstructions,
  oauthAuthenticatedFetchMock
} = vi.hoisted(() => ({
  preferenceGetMock: vi.fn(),
  resolveProviderAiSdkConfigMock: vi.fn(),
  listMcpServers: vi.fn(),
  listMcpTools: vi.fn(),
  getMcpInstructions: vi.fn(),
  oauthAuthenticatedFetchMock: vi.fn()
}))

vi.mock('../../../../provider/config', () => ({
  resolveProviderAiSdkConfig: resolveProviderAiSdkConfigMock
}))

vi.mock('@application', () => ({
  application: {
    getPath: (_namespace: string, filename: string) =>
      path.join(process.cwd(), 'packages/provider-registry/data', filename),
    get: (name: string) => {
      if (name === 'KnowledgeService') return { hasAnyBase: () => true }
      if (name === 'PreferenceService') return { get: preferenceGetMock }
      // No connected MCP server in these tests, so nothing declares the resources capability.
      if (name === 'McpRuntimeService')
        return { getConnectedServerCapabilities: () => undefined, getConnectedServerInstructions: getMcpInstructions }
      if (name === 'McpCatalogService') return { listTools: listMcpTools }
      if (name === 'OAuthRuntimeService') return { authenticatedFetch: oauthAuthenticatedFetchMock }
      // A recent check keeps the Codex version lookup off the network.
      if (name === 'CacheService') return { getPersist: () => ({ version: null, checkedAt: Date.now() }) }
      throw new Error(`unexpected service: ${name}`)
    }
  }
}))

// No MCP servers configured in these tests — keeps the MCP tool/resource resolution off the DB.
vi.mock('@main/data/services/McpServerService', () => ({
  mcpServerService: { list: listMcpServers }
}))

const { applyCallOverrides, applyResponsesInstructions, buildAgentParams, resolveToolCallLimit, resolveTools } =
  await import('../buildAgentParams')

beforeEach(() => {
  preferenceGetMock.mockReturnValue(null)
  listMcpServers.mockReturnValue({ items: [] })
  getMcpInstructions.mockReturnValue(undefined)
  oauthAuthenticatedFetchMock.mockReset()
  resetReasoningParamRejectionCache()
})

it('keeps custom wire parameters with the selected provider model on an A → B → A switch', async () => {
  const bodies: Record<string, unknown>[] = []
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({})
  }
  resolveProviderAiSdkConfigMock.mockImplementation(async () => ({
    config: { providerId: 'openai-compatible', providerSettings: { baseURL: 'https://models.test/v1', fetch } },
    credentialReceipt: { attribution: 'unknown' }
  }))
  const provider = makeProvider({ id: 'openai', defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS })
  const assistant = makeAssistant()
  const legacySettings = {
    ...assistant.settings,
    customParameters: [{ name: 'legacy_hint', type: 'string', value: 'obsolete' }]
  }
  const modelA = makeModel({
    id: 'openai::model-a',
    apiModelId: 'model-a',
    customParameters: [{ name: 'route_hint', type: 'string', value: 'A' }]
  })
  const modelB = makeModel({ id: 'openai::model-b', apiModelId: 'model-b' })

  for (const model of [modelA, modelB, modelA]) {
    const { sdkConfig } = await buildAgentParams({
      request: { conversation: CONVERSATION, disableTools: true },
      signal: undefined,
      provider,
      model,
      assistant: { ...assistant, settings: legacySettings }
    })
    await sdkConfig.providerSettings.fetch?.('https://models.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: sdkConfig.modelId })
    })
  }

  expect(bodies).toEqual([
    { model: 'model-a', route_hint: 'A' },
    { model: 'model-b' },
    { model: 'model-a', route_hint: 'A' }
  ])
})

describe('buildAgentParams provider resolution', () => {
  it.each([false, true])(
    'uses the stock Qwen Responses route at request construction (native search: %s)',
    async (search) => {
      const preset = bundledCatalog.providers.providers.find((p) => p.id === 'qwencloud')!
      const offer = bundledCatalog.providerModels.overrides.find(
        (m) => m.providerId === preset.id && m.modelId === 'deepseek-v4-pro'
      )!
      const provider = makeProvider({ ...preset, defaultChatEndpoint: preset.defaultChatEndpoint ?? undefined })
      const model = makeModel({
        apiModelId: 'deepseek-v4-pro',
        endpointTypes: offer.endpointTypes,
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      })
      preferenceGetMock.mockImplementation((key) => (key === 'chat.web_search.model_tools_preferred' ? true : null))
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: search ? 'openai' : 'openai-compatible', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider,
        model,
        assistant: makeAssistant({ settings: { enableWebSearch: search } })
      })
      expect(resolveProviderAiSdkConfigMock).toHaveBeenLastCalledWith(
        provider,
        model,
        expect.objectContaining({
          resolvedEndpoint: expect.objectContaining({
            endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES
          })
        })
      )
    }
  )

  it.each(['approval-responded', 'output-available'] as const)(
    'keeps the Qwen Responses route after search is disabled during %s',
    async (state) => {
      const preset = bundledCatalog.providers.providers.find((p) => p.id === 'qwencloud')!
      const offer = bundledCatalog.providerModels.overrides.find(
        (m) => m.providerId === preset.id && m.modelId === 'deepseek-v4-pro'
      )!
      const provider = makeProvider({
        ...preset,
        defaultChatEndpoint: preset.defaultChatEndpoint ?? undefined
      })
      const model = makeModel({
        apiModelId: 'deepseek-v4-pro',
        endpointTypes: offer.endpointTypes,
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      })
      preferenceGetMock.mockImplementation((key) => (key === 'chat.web_search.model_tools_preferred' ? true : null))
      resolveProviderAiSdkConfigMock.mockImplementation(async (_provider, _model, { resolvedEndpoint }) => ({
        config: {
          providerId: resolvedEndpoint.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ? 'openai' : 'openai-compatible',
          providerSettings: {
            baseURL: 'https://qwen.test/v1',
            apiKey: 'fixture'
          }
        },
        credentialReceipt: { attribution: 'unknown' }
      }))
      const build = (search: boolean, messages: UIMessage[] = []) =>
        buildAgentParams({
          request: { conversation: CONVERSATION, messages },
          signal: undefined,
          provider,
          model,
          assistant: makeAssistant({ settings: { enableWebSearch: search } })
        })
      const original = await build(true)
      expect(original.endpointType).toBe(ENDPOINT_TYPE.OPENAI_RESPONSES)
      const messages: UIMessage[] = [
        {
          id: 'user',
          role: 'user',
          parts: [{ type: 'text', text: 'Look up cedar' }]
        },
        {
          id: 'reply',
          role: 'assistant',
          parts: [
            {
              type: 'reasoning',
              text: 'Use the approved tool',
              providerMetadata: {
                cherry: { replayRouteId: original.replayRouteId },
                openai: { itemId: 'rs_original' }
              }
            },
            {
              type: 'dynamic-tool',
              toolName: 'lookup',
              toolCallId: 'lookup-1',
              input: {},
              ...(state === 'approval-responded'
                ? { state, approval: { id: 'approval-1', approved: true } }
                : { state, output: 'Cedar' })
            }
          ]
        }
      ]
      const continued = await build(false, messages)
      expect(continued.endpointType).toBe(ENDPOINT_TYPE.OPENAI_RESPONSES)
      expect(continued.replayRouteId).toBe(original.replayRouteId)
      const received: { url: string; body: Record<string, unknown> }[] = []
      const sdkModel = createOpenAI({
        apiKey: 'fixture',
        baseURL: 'https://qwen.test/v1',
        fetch: async (url, init) => {
          received.push({ url: String(url), body: JSON.parse(String(init?.body)) })
          return Response.json({
            id: 'resp_continued',
            created_at: 0,
            model: model.apiModelId,
            output: [
              {
                type: 'message',
                id: 'msg_continued',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'Cedar received', annotations: [] }]
              }
            ],
            usage: { input_tokens: 1, output_tokens: 1 }
          })
        }
      }).responses(continued.sdkConfig.modelId)
      const wrap = createRetryableWrap({
        primaryReplayRouteId: continued.replayRouteId,
        fallbacks: [],
        retryPolicy: {
          enabled: false,
          maxAttempts: 1,
          backoffEnabled: false,
          fallbackModelIds: []
        }
      })!
      const prompt: LanguageModelV3CallOptions['prompt'] = [
        { role: 'user', content: [{ type: 'text', text: 'Look up cedar' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'lookup-1',
              toolName: 'lookup',
              input: {},
              providerOptions: {
                cherry: { replayRouteId: original.replayRouteId }
              }
            }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'lookup-1',
              toolName: 'lookup',
              output: { type: 'text', value: 'Cedar' }
            }
          ]
        }
      ]
      await wrap(sdkModel).doGenerate({ prompt })
      expect(received).toHaveLength(1)
      expect(received[0].url).toBe('https://qwen.test/v1/responses')
      expect(received[0].body.input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'function_call_output', call_id: 'lookup-1', output: 'Cedar' })
        ])
      )
      const noLongerConfigured = await buildAgentParams({
        request: { conversation: CONVERSATION, messages },
        signal: undefined,
        provider,
        model: { ...model, endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] },
        assistant: makeAssistant({ settings: { enableWebSearch: false } })
      })
      const unavailable = createRetryableWrap({
        primaryReplayRouteId: noLongerConfigured.replayRouteId,
        fallbacks: [],
        retryPolicy: { enabled: false, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: [] }
      })!
      await expect(unavailable(sdkModel).doGenerate({ prompt })).rejects.toThrow('tool results were retained')
      expect(received).toHaveLength(1)
      const next = await build(false, [
        ...messages,
        { id: 'next', role: 'user', parts: [{ type: 'text', text: 'Next' }] }
      ])
      expect(next.endpointType).toBe(ENDPOINT_TYPE.OPENAI_RESPONSES)
      // Same route as the search-enabled build, so the replay id stays stable.
      expect(next.replayRouteId).toBe(original.replayRouteId)
    }
  )

  it.each([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, undefined])(
    'uses the existing New API default in the production request builder (%s)',
    async (defaultChatEndpoint) => {
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'newapi', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      const provider = makeProvider({
        id: 'aionly',
        presetProviderId: 'aionly',
        defaultChatEndpoint,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example/v1', adapterFamily: 'newapi' },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://relay.example/v1beta', adapterFamily: 'newapi' }
        }
      })
      const model = makeModel({
        apiModelId: 'gemini-3.8-flash',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
      })
      await buildAgentParams({ request: { conversation: CONVERSATION }, signal: undefined, provider, model })
      expect(resolveProviderAiSdkConfigMock).toHaveBeenLastCalledWith(provider, model, {
        apiKeyOverride: undefined,
        resolvedEndpoint: expect.objectContaining({
          endpointType: defaultChatEndpoint ?? ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
        })
      })
    }
  )

  it('keeps the resolved replay route across credential and fetch changes and changes it for a new endpoint URL', async () => {
    const provider = makeProvider({ id: 'openai', defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS })
    const model = makeModel({ providerId: 'openai', apiModelId: 'gpt-4o' })
    const build = async (baseURL: string, apiKey: string) => {
      resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
        config: { providerId: 'openai-compatible', providerSettings: { baseURL, apiKey, fetch: vi.fn() } },
        credentialReceipt: { attribution: 'unknown' }
      })
      return buildAgentParams({
        request: { conversation: CONVERSATION, contextOwner: 'caller' },
        signal: undefined,
        provider,
        model
      })
    }
    const first = await build('https://relay.test/a/v1', 'fixture-a')
    const rotated = await build('https://relay.test/a/v1', 'fixture-b')
    const moved = await build('https://relay.test/b/v1', 'fixture-b')
    expect(first.replayRouteId).toBeTruthy()
    expect(rotated.replayRouteId).toBe(first.replayRouteId)
    expect(moved.replayRouteId).not.toBe(first.replayRouteId)
  })

  // The provider builder decides signed-out access from this flag; dropping it here re-gates every utility task.
  it('hands a utility-task request to provider config resolution', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai-compatible', providerSettings: { baseURL: 'https://relay.test/v1', apiKey: 'k' } },
      credentialReceipt: { attribution: 'unknown' }
    })
    const build = (utilityTask?: boolean) =>
      buildAgentParams({
        request: { conversation: CONVERSATION, contextOwner: 'caller', utilityTask },
        signal: undefined,
        provider: makeProvider({ id: 'openai', defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }),
        model: makeModel({ providerId: 'openai', apiModelId: 'gpt-4o' })
      })

    await build(true)
    await build()

    expect(resolveProviderAiSdkConfigMock.mock.calls.map(([, , options]) => options?.utilityTask)).toEqual([
      true,
      undefined
    ])
  })

  it('sends only selected MCP guidance to the provider and suppresses it for tool-disabled requests', async () => {
    const server = { id: 'docs', name: 'Documents', isActive: true, toolSettings: {} }
    const toolId = 'mcp__docs__read'
    listMcpServers.mockReturnValue({ items: [server] })
    listMcpTools.mockReturnValue([
      { id: toolId, name: 'read', serverId: 'docs', serverName: 'Documents', inputSchema: { type: 'object' } }
    ])
    getMcpInstructions.mockImplementation((id) => ({
      serverId: id,
      serverName: id,
      text: id === 'docs' ? 'SELECTED_GUIDANCE' : 'PRIVATE_UNSELECTED_GUIDANCE',
      truncated: false
    }))
    const requests: { messages: { role: string; content: string }[] }[] = []
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'openai-compatible',
        providerSettings: {
          name: 'instructions-test',
          baseURL: 'https://instructions.test/v1',
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            requests.push(JSON.parse(String(init?.body)))
            return Response.json({
              id: 'r1',
              created: 0,
              model: 'model',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
            })
          }
        }
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    try {
      for (const [disableTools, system] of [
        [false, undefined],
        [true, undefined],
        [false, 'REQUEST_SYSTEM']
      ] as const) {
        const params = await buildAgentParams({
          request: { conversation: CONVERSATION, mcpToolIds: [toolId], disableTools, system },
          assistant: makeAssistant({ prompt: 'USER_SYSTEM_PROMPT', mcpServerIds: [] }),
          signal: undefined,
          provider: makeProvider(),
          model: makeModel({ capabilities: [MODEL_CAPABILITY.FUNCTION_CALL], apiModelId: 'model' })
        })
        await aiCoreGenerateText<AppProviderSettingsMap>(
          params.sdkConfig.providerId,
          params.sdkConfig.providerSettings,
          {
            model: params.sdkConfig.modelId,
            prompt: 'Question',
            system: params.system,
            tools: params.tools
          }
        )
      }
      const first = requests[0].messages.find((message) => message.role === 'system')!.content
      expect(first).toContain('USER_SYSTEM_PROMPT')
      expect(first).toContain('SELECTED_GUIDANCE')
      expect(first).not.toContain('PRIVATE_UNSELECTED_GUIDANCE')
      expect(requests[1].messages.find((message) => message.role === 'system')!.content).toBe('USER_SYSTEM_PROMPT')
      const overridden = requests[2].messages.find((message) => message.role === 'system')!.content
      expect(overridden).toContain('REQUEST_SYSTEM')
      expect(overridden).toContain('SELECTED_GUIDANCE')
      expect(overridden).not.toContain('USER_SYSTEM_PROMPT')
    } finally {
      registry.deregister(toolId)
    }
  })

  describe('Command Code outbound requests', () => {
    const header = 'CommandCode-Session-Id'
    beforeEach(() => {
      const key = vi
        .spyOn(providerService, 'resolveApiKey')
        .mockReturnValue({ value: 'test-key', apiKeySelection: { attribution: 'unknown' } })
      return () => key.mockRestore()
    })
    async function send(
      id: string,
      endpoint: EndpointType = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      extraHeaders: Record<string, string> = {},
      headers?: Record<string, string | undefined>,
      providerId = 'commandcode',
      baseUrlOverride?: string
    ) {
      const { resolveProviderAiSdkConfig } =
        await vi.importActual<typeof ProviderConfigModule>('../../../../provider/config')
      resolveProviderAiSdkConfigMock.mockImplementationOnce(resolveProviderAiSdkConfig)
      const preset = providerRegistryService.getProviderPreset('commandcode', ['endpointConfigs'])
      const endpointConfigs =
        baseUrlOverride && preset.endpointConfigs
          ? {
              ...preset.endpointConfigs,
              [endpoint]: { ...preset.endpointConfigs[endpoint], baseUrl: baseUrlOverride }
            }
          : (preset.endpointConfigs ?? undefined)
      const provider = makeProvider({
        id: providerId,
        defaultChatEndpoint: endpoint,
        endpointConfigs,
        settings: { extraHeaders }
      })
      const built = await buildAgentParams({
        provider,
        model: makeModel({
          id: createUniqueModelId(providerId, 'test'),
          providerId,
          apiModelId: 'test',
          endpointTypes: [endpoint]
        }),
        signal: undefined,
        request: { conversation: { id, topicId: id }, requestOptions: { headers } }
      })
      const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('request captured'))
      const model = await resolveLanguageModel<AppProviderSettingsMap>(
        built.sdkConfig.providerId,
        { ...built.sdkConfig.providerSettings, fetch },
        built.sdkConfig.modelId,
        built.plugins
      )
      await expect(
        generateText({ model, prompt: 'Hi', headers: built.options.headers, maxRetries: 0 })
      ).rejects.toThrow('request captured')
      expect(fetch).toHaveBeenCalledTimes(1)
      const [url, init] = fetch.mock.calls[0]
      expect(init?.method).toBe('POST')
      return { url: String(url), headers: new Headers(init?.headers) }
    }

    it.each([
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'chat/completions'],
      [ENDPOINT_TYPE.OPENAI_RESPONSES, 'responses'],
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'messages']
    ] as const)('uses the topic across requests to %s', async (endpoint, path) => {
      for (const id of ['topic-1', 'topic-1', 'topic-2']) {
        const sent = await send(id, endpoint)
        expect(sent.url).toBe('https://api.commandcode.ai/provider/v1/' + path)
        expect(sent.headers.get(header)).toBe(id)
      }
    })

    it.each(['会话', 'a'.repeat(257), 'bad\nid'])(
      'maps invalid session %s to a stable printable identifier',
      async (id) => {
        const value = (await send(id)).headers.get(header)
        expect(value).toMatch(/^[!-~]{1,256}$/)
        expect((await send(id)).headers.get(header)).toBe(value)
        expect((await send(id + '2')).headers.get(header)).not.toBe(value)
      }
    )

    it('uses a fresh printable session when no identifier is available', async () => {
      const first = (await send('  ')).headers.get(header)
      expect(first).toMatch(/^[!-~]{1,256}$/)
      expect((await send('  ')).headers.get(header)).not.toBe(first)
    })

    it.each([
      { extra: 'custom', caller: undefined, expected: 'custom' },
      { extra: '', caller: 'caller', expected: 'caller' },
      { extra: '', caller: undefined, expected: 'topic' },
      { extra: '  ', caller: undefined, expected: 'topic' }
    ])('preserves overrides and skips empty defaults for $expected ($extra)', async ({ extra, caller, expected }) => {
      const sent = await send(
        'topic',
        undefined,
        { [header]: extra },
        { 'COMMANDCODE-SESSION-ID': caller, 'X-Other': 'kept' }
      )
      expect(sent.headers.get(header)).toBe(expected)
      expect(sent.headers.get('X-Other')).toBe('kept')
    })

    it.each([
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'chat/completions'],
      [ENDPOINT_TYPE.OPENAI_RESPONSES, 'responses'],
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'messages']
    ] as const)('sends a stable per-topic header for a custom provider on Command Code %s', async (endpoint, path) => {
      for (const id of ['topic-1', 'topic-1', 'topic-2']) {
        const sent = await send(id, endpoint, { 'X-Other': 'kept' }, undefined, 'custom')
        expect(sent.url).toBe('https://api.commandcode.ai/provider/v1/' + path)
        expect(sent.headers.get(header)).toBe(id)
        expect(sent.headers.get('X-Other')).toBe('kept')
      }
      const overridden = await send('topic', endpoint, { [header]: 'custom', 'X-Other': 'kept' }, undefined, 'custom')
      expect(overridden.headers.get(header)).toBe('custom')
      expect(overridden.headers.get('X-Other')).toBe('kept')
      const callerOverride = await send(
        'topic',
        endpoint,
        { [header]: '', 'X-Other': 'kept' },
        { 'COMMANDCODE-SESSION-ID': 'caller' },
        'custom'
      )
      expect(callerOverride.headers.get(header)).toBe('caller')
      expect(callerOverride.headers.get('X-Other')).toBe('kept')
      const callerWins = await send(
        'topic',
        endpoint,
        { [header]: 'custom', 'X-Other': 'kept' },
        { 'COMMANDCODE-SESSION-ID': 'caller' },
        'custom'
      )
      expect(callerWins.headers.get(header)).toBe('caller')
      expect(callerWins.headers.get('X-Other')).toBe('kept')
    })

    it.each(['https://api.commandcode.ai.example.test/provider/v1', 'https://api.example.com/v1'])(
      'leaves custom providers alone on non-official host %s',
      async (baseUrlOverride) => {
        const sent = await send(
          'topic',
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          { 'X-Other': 'kept' },
          undefined,
          'custom',
          baseUrlOverride
        )
        expect(sent.headers.has(header)).toBe(false)
        expect(sent.headers.get('X-Other')).toBe('kept')
      }
    )
  })

  it.each([
    ['opencode-go', 'openai-codex', 'x-cherry-codex-topic', 'topic-1:clear-1'],
    ['openai-codex', 'opencode-go', 'x-opencode-session', 'topic-1'],
    ['openai-codex', 'command-code', 'CommandCode-Session-Id', 'topic-1']
  ])('derives the clear boundary for %s falling back to %s', async (primary, id, header, expected) => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai-compatible', providerSettings: {}, conversationHeader: header },
      credentialReceipt: { attribution: 'explicit', id: 'key', masked: 'sk-****' }
    })
    const conversation = { id: 'topic-1', topicId: 'topic-1', clearContextMarkerId: 'clear-1' }
    const result = await buildAgentParams({
      request: { conversation, uniqueModelId: `${primary}::primary` },
      signal: undefined,
      provider: makeProvider({ id }),
      model: makeModel({ id: `${id}::fallback`, providerId: id, apiModelId: 'fallback' })
    })
    expect(result.options.headers?.[header.toLowerCase()]).toBe(expected)
  })

  it('leaves non-Codex Responses fetch options and headers unchanged for a one-shot probe', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response())
    const endpoint = ENDPOINT_TYPE.OPENAI_RESPONSES
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai', endpoint, providerSettings: { fetch } },
      credentialReceipt: { attribution: 'unknown' }
    })
    const conversation = { id: 'check:health', singleShot: true }
    const built = await buildAgentParams({
      request: { conversation },
      signal: undefined,
      provider: makeProvider({ id: 'openai', defaultChatEndpoint: endpoint }),
      model: makeModel({ providerId: 'openai', endpointTypes: [endpoint] })
    })
    const init = { method: 'POST', headers: { accept: 'text/event-stream' }, body: '{"stream":true}' }
    await built.sdkConfig.providerSettings.fetch!('https://example.test/responses', init)
    expect(fetch.mock.calls[0][1]).toStrictEqual(init)
    expect(built.options.headers?.['session-id']).toBeUndefined()
  })

  it('fills the conversation header a provider declares from the request conversation', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai-compatible', providerSettings: {}, conversationHeader: 'x-opencode-session' },
      credentialReceipt: { attribution: 'explicit', id: 'key', masked: 'sk-****' }
    })
    const provider = makeProvider({ id: 'opencode' })
    const model = makeModel({ id: 'opencode::glm-5', providerId: 'opencode', apiModelId: 'glm-5' })

    const withoutCallerHeaders = await buildAgentParams({
      request: { conversation: { id: 'topic-123', topicId: 'topic-123' } },
      signal: undefined,
      provider,
      model
    })
    expect(withoutCallerHeaders.options.headers).toEqual({ 'x-opencode-session': 'topic-123' })

    const withCallerHeaders = await buildAgentParams({
      request: {
        conversation: { id: 'topic-123', topicId: 'topic-123' },
        requestOptions: { headers: { 'X-OpenCode-Session': 'caller-wins', 'x-other': 'kept' } }
      },
      signal: undefined,
      provider,
      model
    })
    expect(withCallerHeaders.options.headers).toEqual({ 'x-opencode-session': 'caller-wins', 'x-other': 'kept' })
  })

  it.each([
    {
      scenario: 'Command Code repair',
      sessionHeader: 'CommandCode-Session-Id',
      content: ['{"query":"fixed"}'],
      attempts: 1,
      repaired: true
    },
    { scenario: 'valid on first response', content: ['{"query":"fixed"}'], attempts: 1, repaired: true },
    {
      scenario: 'caller session override',
      callerHeaders: { 'X-OpenCode-Session': 'caller-session' },
      content: ['{"query":"fixed"}'],
      attempts: 1,
      repaired: true
    },
    {
      scenario: 'valid after retrying invalid output',
      content: ['{"query":17}', '{"query":"fixed"}'],
      attempts: 2,
      repaired: true
    },
    {
      scenario: 'invalid after exhausting the retry',
      content: ['{"query":17}', '{"query":17}'],
      attempts: 2,
      repaired: false
    },
    {
      scenario: 'invalid with retries disabled',
      content: ['{"query":17}'],
      maxRetries: 0,
      attempts: 1,
      repaired: false
    },
    {
      scenario: 'truncated output',
      content: ['{"query":'],
      finishReason: 'length',
      attempts: 1,
      repaired: false
    }
  ])(
    'repairs tool arguments on the same model and session when $scenario',
    async ({
      sessionHeader = 'x-opencode-session',
      callerHeaders,
      content,
      maxRetries,
      finishReason = 'stop',
      attempts,
      repaired: valid
    }) => {
      const providerId = sessionHeader === 'CommandCode-Session-Id' ? 'commandcode' : 'opencode'
      const outgoing: Headers[] = []
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: {
          providerId: 'openai-compatible',
          conversationHeader: sessionHeader,
          providerSettings: {
            name: providerId,
            baseURL: 'https://provider.test/v1',
            fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
              const responseContent = content[outgoing.length]
              outgoing.push(new Headers(init?.headers))
              return Response.json({
                id: 'repair-1',
                created: 0,
                model: 'glm-5',
                choices: [
                  { index: 0, message: { role: 'assistant', content: responseContent }, finish_reason: finishReason }
                ],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
              })
            }
          }
        },
        credentialReceipt: { attribution: 'unknown' }
      })
      const { options } = await buildAgentParams({
        request: { conversation: CONVERSATION, requestOptions: { headers: callerHeaders, maxRetries } },
        signal: undefined,
        provider: makeProvider({ id: providerId }),
        model: makeModel({ id: createUniqueModelId(providerId, 'glm-5'), providerId, apiModelId: 'glm-5' })
      })
      const repaired = await options.repairToolCall!({
        system: undefined,
        messages: [],
        toolCall: { type: 'tool-call', toolCallId: 'tc-1', toolName: 'search', input: '{"q":"fixed"}' },
        tools: { search: { inputSchema: z.object({ query: z.string() }) } },
        inputSchema: async () => ({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }),
        error: new InvalidToolInputError({
          toolName: 'search',
          toolInput: '{"q":"fixed"}',
          cause: new Error('query required')
        })
      })
      if (valid) expect(repaired?.input).toBe('{"query":"fixed"}')
      else expect(repaired).toBeNull()
      expect(outgoing).toHaveLength(attempts)
      for (const headers of outgoing) {
        expect(headers.get(sessionHeader)).toBe(callerHeaders ? 'caller-session' : CONVERSATION.id)
      }
    }
  )

  it('adds no conversation header when the provider declares none', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai-compatible', providerSettings: {} },
      credentialReceipt: { attribution: 'explicit', id: 'key', masked: 'sk-****' }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider: makeProvider(),
      model: makeModel()
    })

    expect(result.options.headers).toBeUndefined()
  })

  // Catch Fast being dropped by SDK namespaces/allowlists or overwritten by saved custom tiers.
  describe.each([
    ['openai-compatible', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'doubao', 'doubao-seed-2-0-pro-260215', 'fast'],
    ['openai', ENDPOINT_TYPE.OPENAI_RESPONSES, 'doubao', 'doubao-seed-2-0-pro-260215', 'fast'],
    ['openai', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai-codex', 'gpt-5.4', 'priority']
  ] as const)('Fast HTTP delivery through %s / %s for %s', (adapter, endpoint, providerId, modelId, fastTier) => {
    it.each([
      { fastMode: true, supported: true, transport: 'openai-priority', custom: true, expected: 'fast' },
      { fastMode: false, supported: true, transport: 'openai-priority', custom: true, expected: 'auto' },
      { fastMode: true, supported: false, transport: 'openai-priority', custom: false, expected: undefined },
      { fastMode: true, supported: true, transport: 'claude-code', custom: false, expected: undefined }
    ] as const)('delivers the selected tier for %j', async ({ fastMode, supported, transport, custom, expected }) => {
      let sentBody: Record<string, unknown> | undefined
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: {
          providerId: adapter,
          providerSettings: {
            name: adapter === 'openai-compatible' ? providerId : 'openai',
            apiKey: 'test-key',
            baseURL: 'https://fast.test/v1',
            fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
              sentBody = JSON.parse(String(init?.body))
              return Response.json(
                endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES
                  ? {
                      id: 'resp_fast',
                      created_at: 0,
                      model: modelId,
                      output: [
                        {
                          type: 'message',
                          id: 'msg_fast',
                          role: 'assistant',
                          content: [{ type: 'output_text', text: 'ok', annotations: [] }]
                        }
                      ],
                      usage: { input_tokens: 1, output_tokens: 1 }
                    }
                  : {
                      id: 'chat_fast',
                      created: 0,
                      model: modelId,
                      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
                    }
              )
            }
          }
        },
        credentialReceipt: { attribution: 'unknown' }
      })
      const namespace = adapter === 'openai-compatible' ? providerId : 'openai'
      const result = await buildAgentParams({
        request: {
          conversation: CONVERSATION,
          fastMode,
          disableTools: true,
          callOverrides: custom
            ? { providerOptions: { [namespace]: { serviceTier: 'auto', service_tier: 'auto' } } }
            : undefined
        },
        signal: undefined,
        provider: makeProvider({
          id: providerId,
          fastMode: { transport, serviceTier: fastTier },
          defaultChatEndpoint: endpoint,
          endpointConfigs: { [endpoint]: { adapterFamily: adapter, baseUrl: 'https://fast.test/v1' } }
        }),
        model: makeModel({
          id: `${providerId}::${modelId}`,
          providerId,
          apiModelId: modelId,
          endpointTypes: [endpoint],
          supportsFastMode: supported,
          maxOutputTokens: 256,
          customParameters: custom
            ? [
                { name: 'service_tier', type: 'string', value: 'auto' },
                { name: 'route_hint', type: 'string', value: 'preserved' }
              ]
            : undefined
        })
      })
      const generated = await aiCoreGenerateText<AppProviderSettingsMap>(
        result.sdkConfig.providerId,
        result.sdkConfig.providerSettings,
        {
          ...result.options,
          model: result.sdkConfig.modelId,
          prompt: 'Say ok.'
        }
      )
      expect(generated.text).toBe('ok')
      expect(sentBody?.service_tier).toBe(expected === 'fast' ? fastTier : expected)
      if (fastMode && supported && transport === 'openai-priority') expect(sentBody).not.toHaveProperty('serviceTier')
      expect(sentBody?.model).toBe(modelId)
      if (custom) expect(sentBody?.route_hint).toBe('preserved')
    })
  })

  it('maps Groq service tiers after model custom parameters and before call overrides', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'groq', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'groq',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'groq', baseUrl: 'https://api.groq.com/openai' }
      }
    })
    const model = makeModel({
      id: 'groq::openai/gpt-oss-120b',
      providerId: 'groq',
      apiModelId: 'openai/gpt-oss-120b',
      customParameters: [{ name: 'groq', type: 'json', value: JSON.stringify({ serviceTier: 'auto', seed: 7 }) }]
    })

    const result = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        serviceTier: 'fast',
        callOverrides: { providerOptions: { groq: { serviceTier: 'flex', extra: true } } }
      },
      signal: undefined,
      provider,
      model
    })

    expect(result.options.providerOptions?.groq).toEqual({ serviceTier: 'flex', seed: 7, extra: true })
  })

  it('maps OpenRouter Chat tiers into the OpenRouter provider-options namespace', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openrouter', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'openrouter',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          adapterFamily: 'openrouter',
          baseUrl: 'https://openrouter.ai/api/v1/'
        }
      }
    })
    const model = makeModel({
      id: 'openrouter::openai/gpt-5.4',
      providerId: 'openrouter',
      apiModelId: 'openai/gpt-5.4'
    })

    const result = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        serviceTier: 'flex',
        callOverrides: { providerOptions: { openrouter: { extra: true } } }
      },
      signal: undefined,
      provider,
      model
    })

    expect(result.options.providerOptions?.openrouter).toEqual({ service_tier: 'flex', extra: true })
  })

  it.each([undefined, 'sdk-tier'])('preserves service tier body precedence with SDK tier %s', async (sdkTier) => {
    let sentBody: Record<string, unknown> | undefined
    const innerFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response('{}')
    })
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'anthropic', providerSettings: { fetch: innerFetch } },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'openrouter',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          adapterFamily: 'anthropic',
          baseUrl: 'https://openrouter.ai/api'
        }
      }
    })
    const model = makeModel({
      id: 'openrouter::anthropic/claude-sonnet-4.6',
      providerId: 'openrouter',
      apiModelId: 'anthropic/claude-sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      customParameters: [
        { name: 'service_tier', type: 'string', value: 'custom' },
        { name: 'route_hint', type: 'string', value: 'keep-me' }
      ]
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, serviceTier: 'fast' },
      signal: undefined,
      provider,
      model
    })
    await (result.sdkConfig.providerSettings.fetch as typeof globalThis.fetch)('https://openrouter.ai/api/messages', {
      method: 'POST',
      body: JSON.stringify({ model: model.apiModelId, ...(sdkTier && { service_tier: sdkTier }) })
    })

    expect(sentBody).toEqual({ route_hint: 'keep-me', service_tier: sdkTier ?? 'priority', model: model.apiModelId })
    expect(result.options.providerOptions?.anthropic).not.toHaveProperty('service_tier')
  })

  it('omits service tier parameters when the endpoint declares no capability', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai-compatible', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({ id: 'opencode' })
    const model = makeModel({ id: 'opencode::glm-5', providerId: 'opencode', apiModelId: 'glm-5' })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, serviceTier: 'flex' },
      signal: undefined,
      provider,
      model
    })

    expect(result.options.providerOptions).toBeUndefined()
  })

  it.each(['openai', 'aihubmix'] as const)(
    'guards the serving %s adapter without adding text-only video tools',
    async (providerId) => {
      const sent: any[] = []
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: {
          providerId,
          providerSettings: {
            apiKey: 'test-key',
            baseURL: 'https://astra.test/v1',
            fetch: async (_url: unknown, init: RequestInit) => {
              sent.push(JSON.parse(String(init.body)))
              return Response.json({
                id: 'resp_test',
                created_at: 0,
                model: 'gpt-6.3-astra',
                status: 'completed',
                output: [],
                usage: { input_tokens: 1, output_tokens: 1 }
              })
            }
          }
        },
        credentialReceipt: { attribution: 'unknown' }
      })
      for (const disableTools of [false, true]) {
        const params = await buildAgentParams({
          request: {
            conversation: CONVERSATION,
            disableTools,
            messages: [{ id: 'text', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }]
          },
          signal: undefined,
          provider: makeProvider({ id: providerId, defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES }),
          model: makeModel({
            apiModelId: 'gpt-6.3-astra',
            inputModalities: ['text', 'audio'],
            endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
          })
        })
        const agent = await createAgent<AppProviderSettingsMap>({
          providerId: params.sdkConfig.providerId,
          providerSettings: params.sdkConfig.providerSettings,
          modelId: params.sdkConfig.modelId,
          plugins: params.plugins,
          agentSettings: { tools: params.tools, maxRetries: 0 }
        })
        await agent.generate({ messages: [{ role: 'user', content: 'Hi' }] })
        expect(sent.at(-1).tools ?? []).toEqual([])
        const serving = await resolveLanguageModel<AppProviderSettingsMap>(
          params.sdkConfig.providerId,
          params.sdkConfig.providerSettings,
          params.sdkConfig.modelId,
          params.plugins
        )
        await generateText({
          model: serving,
          maxRetries: 0,
          messages: [
            { role: 'user', content: [{ type: 'file', mediaType: 'audio/flac', data: new Uint8Array([1, 2, 3]) }] }
          ]
        })
        expect(sent.at(-1).input[0].content[0]).toMatchObject({
          type: 'input_text',
          text: expect.stringContaining('audio attachment omitted')
        })
      }
    }
  )

  it.each(['video/mp4', 'application/octet-stream', 'caller-tool-collision'])(
    'connects Astra %s attachments to upload after materialization',
    async (mediaType) => {
      const sent: any[] = []
      let uploads = 0
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: {
          providerId: 'openai',
          providerSettings: {
            apiKey: 'test-key',
            baseURL: 'https://astra.test/v1',
            fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
              if (String(url).endsWith('/files')) {
                uploads++
                return Response.json({ id: 'file-astra' })
              }
              sent.push(JSON.parse(String(init?.body)))
              return Response.json({
                id: 'resp_astra',
                created_at: 0,
                model: 'gpt-6.3-astra',
                status: 'completed',
                output: [],
                usage: { input_tokens: 1, output_tokens: 1 }
              })
            }
          }
        },
        credentialReceipt: { attribution: 'unknown' }
      })
      const params = await buildAgentParams({
        request: {
          conversation: CONVERSATION,
          messages: [
            {
              id: 'video-message',
              role: 'user',
              parts: [
                {
                  type: 'file',
                  mediaType,
                  url: pathToFileURL(path.resolve('scripts/e2e/regression/fixtures/media/sample-5s.mp4')).href
                }
              ]
            }
          ]
        },
        signal: undefined,
        provider: makeProvider({ id: 'openai', defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES }),
        model: makeModel({
          apiModelId: 'gpt-6.3-astra',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
          inputModalities: ['text', 'image', 'audio', 'video']
        })
      })
      expect(params.nativeFileSupport).toMatchObject({ audio: true, video: true })
      const agent = await createAgent<AppProviderSettingsMap>({
        providerId: params.sdkConfig.providerId,
        providerSettings: params.sdkConfig.providerSettings,
        modelId: params.sdkConfig.modelId,
        plugins: params.plugins,
        agentSettings: {
          providerOptions: params.options.providerOptions,
          tools: mediaType === 'caller-tool-collision' ? { video_read: { inputSchema: z.object({}) } } : params.tools,
          maxRetries: 0
        }
      })
      const materialized = await materializeNativeFilePart({
        type: 'file',
        mediaType,
        url: pathToFileURL(path.resolve('scripts/e2e/regression/fixtures/media/sample-5s.mp4')).href
      })
      expect(materialized?.mediaType).toBe('video/mp4')
      const generation = agent.generate({
        messages: [
          {
            role: 'user',
            content: [{ type: 'file', mediaType: materialized!.mediaType, data: new URL(materialized!.url) }]
          }
        ]
      })
      if (mediaType === 'caller-tool-collision') {
        await expect(generation).rejects.toThrow(/video_read.*conflict/i)
        expect(uploads).toBe(0)
        expect(sent).toHaveLength(0)
        return
      }
      await generation
      expect(sent[0].input[0].content[0]).toEqual({
        type: 'input_video_reference',
        execution: 'server',
        file_id: 'file-astra'
      })
      expect(sent[0].tools).toContainEqual({ type: 'video_read', execution: 'server' })
    }
  )

  it('drops dangling video_read history and unused video_read tool after outbound media budget pruning', async () => {
    const sent: Array<{ input: Array<Record<string, unknown>>; tools?: Array<Record<string, unknown>> }> = []
    let uploads = 0
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'openai',
        providerSettings: {
          apiKey: 'test-key',
          baseURL: 'https://astra.test/v1',
          fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
            if (String(url).endsWith('/files')) {
              uploads++
              return Response.json({ id: 'file-unexpected' })
            }
            sent.push(JSON.parse(String(init?.body)))
            return Response.json({
              id: 'resp_followup',
              created_at: 0,
              model: 'gpt-6.3-astra',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  id: 'msg_followup',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'One-sentence summary.', annotations: [] }]
                }
              ],
              usage: { input_tokens: 10, output_tokens: 5 }
            })
          }
        }
      },
      credentialReceipt: { attribution: 'unknown' }
    })

    const provider = makeProvider({ id: 'openai', defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES })
    const model = makeModel({
      apiModelId: 'gpt-6.3-astra',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      inputModalities: ['text', 'image', 'audio', 'video'],
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    })
    const messages = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          {
            type: 'file',
            mediaType: 'video/mp4',
            filename: 'large.mp4',
            url: `data:video/mp4;base64,${'A'.repeat(13 * 1024 * 1024)}`
          },
          { type: 'text', text: 'Summarize this video' }
        ]
      },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-video_read',
            toolCallId: 'call_meta_1',
            state: 'output-available',
            providerExecuted: true,
            input: { type: 'metadata', execution: 'server', fileId: 'file-old-video' },
            output: {
              type: 'metadata',
              execution: 'server',
              output: { durationSeconds: 5, width: 1280, height: 720, sourceFps: 30, hasAudio: true }
            }
          },
          {
            type: 'tool-video_read',
            toolCallId: 'call_read_1',
            state: 'output-available',
            providerExecuted: true,
            input: {
              type: 'read',
              execution: 'server',
              fileId: 'file-old-video',
              startSeconds: 0,
              endSeconds: 5,
              modalities: ['frames', 'audio'],
              frames: { fps: 1 }
            },
            output: {
              type: 'read',
              execution: 'server',
              output: { frames: [{ timestampSeconds: 1 }], audio: { startSeconds: 0 } }
            }
          },
          { type: 'text', text: 'The video shows a test clip.' }
        ]
      },
      {
        id: 'u2',
        role: 'user',
        parts: [{ type: 'text', text: 'Summarize that video again in one sentence.' }]
      }
    ] as UIMessage[]

    // Match AiService.ts:980 where buildAgentParams runs against the unpruned request messages.
    const params = await buildAgentParams({
      request: { conversation: CONVERSATION, messages },
      signal: undefined,
      provider,
      model
    })
    const budgeted = pruneOutboundMedia(messages, outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT, model))
    expect(budgeted.omittedCount).toBe(1)

    const readFileTool = tool({
      description: 'Read file',
      inputSchema: z.object({ filename: z.string() })
    })
    const mergedTools: ToolSet = { ...params.tools, read_file: readFileTool }
    const modelMessages = await toModelMessages(budgeted.messages, undefined, mergedTools)

    const agent = await createAgent<AppProviderSettingsMap>({
      providerId: params.sdkConfig.providerId,
      providerSettings: params.sdkConfig.providerSettings,
      modelId: params.sdkConfig.modelId,
      plugins: params.plugins,
      agentSettings: {
        providerOptions: params.options.providerOptions,
        tools: mergedTools,
        maxRetries: 0
      }
    })
    await agent.generate({ messages: modelMessages })

    expect(uploads).toBe(0)
    expect(sent).toHaveLength(1)
    const forbiddenTypes = new Set([
      'input_video_reference',
      'video_read_call',
      'video_read_call_output',
      'video_metadata_call',
      'video_metadata_call_output'
    ])
    for (const item of sent[0].input) {
      expect(forbiddenTypes.has(String(item.type))).toBe(false)
    }
    const inputText = JSON.stringify(sent[0].input)
    expect(inputText).toContain('media omitted from this request to fit budget')
    expect(inputText).toContain('The video shows a test clip.')
    expect(inputText).toContain('Summarize that video again in one sentence.')
    expect(sent[0].tools?.some((t) => t.type === 'video_read')).toBe(false)
    expect(sent[0].tools).toContainEqual(expect.objectContaining({ type: 'function', name: 'read_file' }))
  })

  it('uses the resolved Vertex MaaS adapter, wire profile, and provider-options namespace', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'google-vertex-maas',
        providerSettings: { project: 'my-project', location: 'global' }
      },
      credentialReceipt: { attribution: 'auth', method: 'iam-gcp' }
    })
    const provider = makeProvider({
      id: 'vertex',
      authType: 'iam-gcp',
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      endpointConfigs: {
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google-vertex' }
      }
    })
    const model = makeModel({
      id: 'vertex::openai/gpt-oss-120b-maas',
      providerId: 'vertex',
      apiModelId: 'openai/gpt-oss-120b-maas',
      capabilities: [
        MODEL_CAPABILITY.REASONING,
        MODEL_CAPABILITY.AUDIO_RECOGNITION,
        MODEL_CAPABILITY.VIDEO_RECOGNITION
      ],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
        selectableEfforts: ['low', 'medium', 'high']
      },
      customParameters: [
        { name: 'chat_template_kwargs', type: 'json', value: JSON.stringify({ enable_thinking: true }) }
      ]
    })
    const assistant = makeAssistant({ settings: { reasoning_effort: 'high' } })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.sdkConfig.providerId).toBe('google-vertex-maas')
    expect(result.nativeFileSupport).toMatchObject({ audio: true, video: false })
    expect(result.credentialReceipt).toEqual({ attribution: 'auth', method: 'iam-gcp' })
    expect(result.options.providerOptions).toMatchObject({
      vertex: {
        reasoningEffort: 'high',
        chat_template_kwargs: { enable_thinking: true }
      }
    })
    expect(result.options.providerOptions).not.toHaveProperty('google')
  })

  it('sends a legacy assistant reasoning effort in the Responses request shape', async () => {
    const url = 'https://api.test/v1/responses'
    const requests: { url: string; body: Record<string, unknown> }[] = []
    const fetchResponse: typeof globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    }
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'open-responses',
        providerSettings: { url, name: 'openai', apiKey: 'sk-test', fetch: fetchResponse }
      },
      credentialReceipt: { attribution: 'auth', method: 'api-key' }
    })
    const provider = makeProvider({
      id: 'openai',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'open-responses' } }
    })
    const model = makeModel({
      id: 'openai::gpt-6.1-sol',
      providerId: 'openai',
      apiModelId: 'gpt-6.1-sol',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      customParameters: [{ name: 'reasoning_effort', type: 'json', value: '"high"' }]
    })
    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model
    })
    const { stream } = await createOpenResponses(
      result.sdkConfig.providerSettings as Parameters<typeof createOpenResponses>[0]
    )(result.sdkConfig.modelId).doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      providerOptions: result.options.providerOptions
    })
    await stream.cancel()

    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ url, body: { reasoning: { effort: 'high' } } })
    expect(requests[0].body).not.toHaveProperty('reasoning_effort')
  })

  it.each([
    { value: 'auto', withTools: false, expected: undefined },
    { value: 'auto', withTools: true, expected: { type: 'auto' } },
    { value: 'any', withTools: true, expected: { type: 'any' } },
    { value: 'required', withTools: true, expected: { type: 'any' } },
    { value: 'none', withTools: true, expected: { type: 'none' } },
    { value: 'any', withTools: true, override: 'none' as const, expected: { type: 'none' } },
    { value: 'any', withTools: true, override: 'auto' as const, expected: { type: 'auto' } },
    { value: 'any', withTools: true, streaming: true, expected: { type: 'any' } },
    { value: 'any', withTools: true, streaming: true, stepChoice: 'auto' as const, expected: { type: 'auto' } },
    { value: { type: 'tool', name: 'lookup' }, withTools: true, expected: { type: 'tool', name: 'lookup' } }
  ])(
    'serializes Anthropic custom tool_choice $value (tools=$withTools, stream=$streaming, override=$override, step=$stepChoice)',
    async ({ value, withTools, override, streaming, stepChoice, expected }) => {
      const requests: { url: string; body: Record<string, unknown> }[] = []
      const captureFetch: typeof globalThis.fetch = async (input, init) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
        const message = {
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'glm-5.3-flash',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 }
        }
        if (streaming) {
          const events = [
            { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
            { type: 'message_stop' }
          ]
          return new Response(
            events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
            {
              headers: { 'content-type': 'text/event-stream' }
            }
          )
        }
        return Response.json(message)
      }
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: {
          providerId: 'anthropic',
          providerSettings: { apiKey: 'test-key', baseURL: 'https://relay.test/v1', fetch: captureFetch }
        },
        credentialReceipt: { attribution: 'auth', method: 'api-key' }
      })
      const result = await buildAgentParams({
        request: { conversation: CONVERSATION, ...(override && { callOverrides: { toolChoice: override } }) },
        signal: undefined,
        provider: makeProvider({
          id: 'custom',
          defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
          endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' } }
        }),
        model: makeModel({
          id: 'custom::glm-5.3-flash',
          providerId: 'custom',
          apiModelId: 'glm-5.3-flash',
          endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          customParameters: [{ name: 'tool_choice', type: 'json', value: JSON.stringify(value) }]
        })
      })
      const params = {
        model: result.sdkConfig.modelId,
        prompt: 'hello',
        providerOptions: result.options.providerOptions,
        toolChoice: result.options.toolChoice,
        ...(withTools && { tools: { lookup: { description: 'Look up a record', inputSchema: z.object({}) } } })
      }
      const { providerId, providerSettings } = result.sdkConfig
      if (streaming) {
        const response = await streamText<AppProviderSettingsMap>(
          providerId,
          providerSettings,
          { ...params, ...(stepChoice && { prepareStep: () => ({ toolChoice: stepChoice }) }) },
          result.plugins
        )
        expect(await response.text).toBe('ok')
      } else {
        await aiCoreGenerateText<AppProviderSettingsMap>(providerId, providerSettings, params, result.plugins)
      }

      expect(requests).toHaveLength(1)
      expect(requests[0].url).toBe('https://relay.test/v1/messages')
      if (expected) expect(requests[0].body.tool_choice).toEqual(expected)
      else {
        expect(requests[0].body).not.toHaveProperty('tool_choice')
        expect(requests[0].body).not.toHaveProperty('tools')
      }
    }
  )

  it.each([
    { primary: 'openai-chat', fallback: 'anthropic', choices: ['any', { type: 'any' }] },
    { primary: 'anthropic', fallback: 'openai-chat', choices: [{ type: 'any' }, 'any'] }
  ] as const)(
    'applies legacy tool_choice for the endpoint serving each $primary → $fallback attempt',
    async ({ primary, fallback, choices }) => {
      const receivedChoices: unknown[] = []
      const receivedTemperatures: unknown[] = []
      const candidates = Object.fromEntries(
        [primary, fallback].map((providerId) => {
          const isAnthropic = providerId === 'anthropic'
          const endpoint = isAnthropic ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
          const apiModelId = isAnthropic ? 'glm-5.3-flash' : 'gpt-test'
          const provider = makeProvider({
            id: providerId,
            isEnabled: true,
            defaultChatEndpoint: endpoint,
            endpointConfigs: { [endpoint]: { adapterFamily: isAnthropic ? 'anthropic' : 'openai' } }
          })
          const model = makeModel({
            id: `${providerId}::${apiModelId}`,
            providerId,
            apiModelId,
            endpointTypes: [endpoint],
            capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
            customParameters: [
              { name: 'tool_choice', type: 'string', value: 'any' },
              ...(providerId === primary ? [{ name: 'temperature', type: 'number' as const, value: 0.7 }] : [])
            ]
          })
          const fetch: typeof globalThis.fetch = async (_input, init) => {
            const body = JSON.parse(String(init?.body))
            receivedChoices.push(body.tool_choice)
            receivedTemperatures.push(body.temperature)
            if (providerId === primary)
              return Response.json({ error: { message: 'primary unavailable' } }, { status: 400 })
            return isAnthropic
              ? Response.json({
                  id: 'msg_test',
                  type: 'message',
                  role: 'assistant',
                  model: apiModelId,
                  content: [{ type: 'text', text: 'ok' }],
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 1 }
                })
              : Response.json({
                  id: 'chatcmpl-test',
                  object: 'chat.completion',
                  created: 0,
                  model: apiModelId,
                  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
                })
          }
          resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
            config: { providerId, providerSettings: { apiKey: 'test-key', baseURL: 'https://relay.test/v1', fetch } },
            credentialReceipt: { attribution: 'auth', method: 'api-key' }
          })
          return [providerId, { provider, model }] as const
        })
      )
      const request = { conversation: CONVERSATION }
      const assistant = makeAssistant()
      const primaryModel = candidates[primary]
      const fallbackModel = candidates[fallback]
      const built = await buildAgentParams({ request, assistant, ...primaryModel, signal: undefined })
      const { providerId, providerSettings, modelId } = built.sdkConfig
      const model = await resolveLanguageModel<AppProviderSettingsMap>(
        providerId,
        providerSettings,
        modelId,
        built.plugins
      )
      const retryPolicy = {
        enabled: true,
        maxAttempts: 1,
        backoffEnabled: false,
        fallbackModelIds: [createUniqueModelId(fallbackModel.provider.id, fallbackModel.model.id)]
      }
      const providerLookup = vi.spyOn(providerService, 'getByProviderId').mockReturnValue(fallbackModel.provider)
      const modelLookup = vi.spyOn(modelService, 'getByKey').mockReturnValue(fallbackModel.model)
      try {
        const fallbacks = buildFallbackModels({
          request,
          assistant,
          signal: undefined,
          retryPolicy,
          primaryHasTools: true,
          primaryUniqueModelId: createUniqueModelId(primaryModel.provider.id, primaryModel.model.id),
          requiredNativeFileSupport: { image: false, pdf: false, audio: false, video: false },
          extraFeatures: [],
          createUsagePlugin: () => ({ name: 'test-usage' })
        })
        const wrapModel = createRetryableWrap({ fallbacks, retryPolicy })!
        const response = await generateText<ToolSet>({
          model: wrapModel(model),
          prompt: 'hello',
          toolChoice: built.options.toolChoice,
          providerOptions: built.options.providerOptions,
          temperature: built.options.temperature,
          tools: { lookup: { inputSchema: z.object({}) } },
          maxRetries: 0
        })
        expect(response.text).toBe('ok')
        expect(receivedChoices).toEqual(choices)
        expect(receivedTemperatures).toEqual([0.7, undefined])
      } finally {
        providerLookup.mockRestore()
        modelLookup.mockRestore()
      }
    }
  )

  describe('vLLM Chat without automatic tool choice support', () => {
    const message = '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'
    const endpointType = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const provider = makeProvider({ id: 'local', defaultChatEndpoint: endpointType })
    const model = makeModel({
      id: 'local::qwen',
      providerId: provider.id,
      apiModelId: 'qwen',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    })
    const tools = Object.fromEntries(
      ['automation_repl', 'automation_repl_reset', FS_READ_TOOL_NAME, 'render_ui'].map((name) => [
        name,
        { inputSchema: z.object({}) }
      ])
    )

    function createChat() {
      const bodies: Record<string, unknown>[] = []
      const baseURL = 'https://local.test/v1'
      const fetch: typeof globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body))
        bodies.push(body)
        if (body.tools || body.tool_choice === 'auto') return Response.json({ error: { message } }, { status: 400 })
        return Response.json({
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
        })
      }
      resolveProviderAiSdkConfigMock.mockImplementation(async () => ({
        config: { providerId: 'openai-compatible', providerSettings: { baseURL, fetch } },
        credentialReceipt: { attribution: 'unknown' }
      }))

      async function send(selected: Model) {
        const {
          sdkConfig,
          options,
          endpointType,
          tools: activeTools
        } = await buildAgentParams({
          request: { conversation: CONVERSATION, callOverrides: { tools } },
          signal: undefined,
          provider,
          model: selected
        })
        const sdk = createOpenAICompatible({ name: provider.id, baseURL, fetch: sdkConfig.providerSettings.fetch })
        const wrap = createRetryableWrap({
          fallbacks: [],
          retryPolicy: { enabled: false, maxAttempts: 3, backoffEnabled: false, fallbackModelIds: [] },
          requestRepairRetries: 3,
          primaryToolChoice: { endpointType, model: selected }
        })!
        return generateText({
          model: wrap(sdk.chatModel(sdkConfig.modelId)),
          prompt: 'hello',
          tools: activeTools,
          providerOptions: options.providerOptions,
          toolChoice: options.toolChoice,
          maxRetries: 0
        })
      }
      return { bodies, send }
    }

    it('keeps explicit auto with tools and succeeds after disabling Tool without editing custom parameters', async () => {
      const { bodies, send } = createChat()
      const configured = {
        ...model,
        customParameters: [{ name: 'tool_choice', type: 'string' as const, value: 'auto' }]
      }
      await expect(send(configured)).rejects.toMatchObject({ statusCode: 400, message })
      expect(bodies).toHaveLength(1)
      expect(bodies[0].tools).toHaveLength(4)
      expect(bodies[0].tool_choice).toBe('auto')

      await expect(send({ ...configured, capabilities: [] })).resolves.toMatchObject({ text: 'OK' })
      expect(bodies).toHaveLength(2)
      expect(bodies[1]).not.toHaveProperty('tools')
      expect(bodies[1]).not.toHaveProperty('tool_choice')
      expect(configured.customParameters).toEqual([{ name: 'tool_choice', type: 'string', value: 'auto' }])
    })

    it('retries once without the four ambient tools when no custom choice or tools are configured', async () => {
      const { bodies, send } = createChat()
      await expect(send(model)).resolves.toMatchObject({ text: 'OK' })
      expect(bodies).toHaveLength(2)
      expect(bodies[0].tools).toHaveLength(4)
      expect(bodies[0]).not.toHaveProperty('tool_choice')
      expect(bodies[1]).not.toHaveProperty('tools')
      expect(bodies[1]).not.toHaveProperty('tool_choice')
    })
  })

  it('preserves model custom parameters while keeping one Chat output budget on the wire', async () => {
    const firstCustomParameters = [
      { name: 'max_completion_tokens', type: 'json' as const, value: '8192' },
      { name: 'reasoning_effort', type: 'json' as const, value: '"high"' },
      { name: 'enable_search', type: 'json' as const, value: 'true' },
      {
        name: 'chat_template_kwargs',
        type: 'json' as const,
        value: JSON.stringify({ enable_thinking: true })
      },
      { name: 'customCamelCase', type: 'json' as const, value: JSON.stringify({ nestedValue: 1 }) },
      { name: 'custom_snake_case', type: 'json' as const, value: JSON.stringify(['one', 'two']) }
    ]
    const secondCustomParameters = [
      { name: 'enable_search', type: 'json' as const, value: 'false' },
      {
        name: 'chat_template_kwargs',
        type: 'json' as const,
        value: JSON.stringify({ enable_thinking: false })
      },
      { name: 'customCamelCase', type: 'json' as const, value: JSON.stringify({ nestedValue: 2 }) },
      { name: 'custom_snake_case', type: 'json' as const, value: JSON.stringify(['three']) }
    ]
    const modelCustomParameterSets = [firstCustomParameters, secondCustomParameters, firstCustomParameters]
    const expectedCustomParameterSets = modelCustomParameterSets.map((customParameters) =>
      Object.fromEntries(customParameters.map(({ name, value }) => [name, JSON.parse(value)]))
    )
    const receivedBodies: Record<string, unknown>[] = []
    const requestFetches: Array<typeof globalThis.fetch> = []
    const innerFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      receivedBodies.push(JSON.parse(init?.body as string))
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 0,
          model: 'gpt-test',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })
    resolveProviderAiSdkConfigMock.mockImplementation(async () => ({
      config: {
        providerId: 'openai-chat' as const,
        providerSettings: {
          apiKey: 'sk-test',
          baseURL: 'https://api.test/v1',
          fetch: innerFetch
        }
      },
      credentialReceipt: { attribution: 'auth', method: 'api-key' }
    }))
    const provider = makeProvider({
      id: 'openai',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai' }
      }
    })
    const model = makeModel({
      id: 'openai::gpt-test',
      providerId: 'openai',
      apiModelId: 'gpt-test'
    })
    for (const customParameters of modelCustomParameterSets) {
      const result = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider,
        model: { ...model, customParameters },
        assistant: makeAssistant({ settings: { enableMaxTokens: true, maxTokens: 4096 } })
      })
      requestFetches.push(result.sdkConfig.providerSettings.fetch as typeof globalThis.fetch)
      await aiCoreGenerateText<AppProviderSettingsMap>(result.sdkConfig.providerId, result.sdkConfig.providerSettings, {
        model: result.sdkConfig.modelId,
        prompt: 'hello',
        maxOutputTokens: result.options.maxOutputTokens,
        providerOptions: result.options.providerOptions
      })
    }

    const receivedCustomParameterSets = expectedCustomParameterSets.map((expectedCustomParameters, index) =>
      Object.fromEntries(Object.keys(expectedCustomParameters).map((name) => [name, receivedBodies[index]?.[name]]))
    )
    expect(receivedBodies[0]).not.toHaveProperty('max_tokens')
    expect(receivedBodies[1]).toHaveProperty('max_tokens', 4096)
    expect(receivedBodies[1]).not.toHaveProperty('max_completion_tokens')
    expect(receivedCustomParameterSets).toEqual(expectedCustomParameterSets)
  })
})

describe('buildAgentParams custom thinking endpoint wiring', () => {
  it('preserves raw passthrough when neither the model nor provider declares an endpoint', async () => {
    const bodies: string[] = []
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'openai-compatible',
        providerSettings: {
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            bodies.push(String(init?.body))
            return new Response(null, { status: 204 })
          }
        }
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider: makeProvider({ id: 'no-declared-endpoint', defaultChatEndpoint: undefined, endpointConfigs: {} }),
      model: makeModel({
        providerId: 'no-declared-endpoint',
        endpointTypes: [],
        customParameters: [{ name: 'thinking', type: 'json', value: '{"type":"adaptive","budget_tokens":2048}' }]
      }),
      assistant: makeAssistant()
    })
    await (result.sdkConfig.providerSettings.fetch as typeof globalThis.fetch)('https://provider.test', {
      method: 'POST',
      body: '{"messages":[]}'
    })
    expect(bodies).toEqual(['{"thinking":{"type":"adaptive","budget_tokens":2048},"messages":[]}'])
  })

  it.each([
    ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
  ])('uses the resolved %s endpoint for raw custom-body validation', async (endpointType) => {
    const bodies: string[] = []
    const innerFetch: typeof globalThis.fetch = async (_input, init) => {
      bodies.push(String(init?.body))
      return Response.json({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 }
      })
    }
    const anthropic = endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    const adapterFamily = anthropic
      ? 'anthropic'
      : endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
        ? 'google'
        : 'openai'
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: anthropic ? 'anthropic' : adapterFamily === 'google' ? 'google' : 'openai-chat',
        providerSettings: { fetch: innerFetch }
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const setup = {
      signal: undefined,
      provider: makeProvider({
        id: 'dmxapi',
        defaultChatEndpoint: endpointType,
        endpointConfigs: { [endpointType]: { adapterFamily } }
      }),
      model: makeModel({
        providerId: 'dmxapi',
        apiModelId: 'claude-opus-4-6',
        endpointTypes: [endpointType],
        customParameters: [
          { name: 'thinking', type: 'json' as const, value: '{"type":"adaptive","budget_tokens":2048}' }
        ]
      }),
      assistant: makeAssistant()
    }
    const ordinary = await buildAgentParams({ ...setup, request: { conversation: CONVERSATION } })
    const wrapped = ordinary.sdkConfig.providerSettings.fetch as typeof globalThis.fetch
    if (!anthropic) {
      await wrapped('https://provider.test', { method: 'POST', body: '{"messages":[]}' })
      expect(bodies).toEqual(['{"thinking":{"type":"adaptive","budget_tokens":2048},"messages":[]}'])
      return
    }
    const sdk = createAnthropic({ apiKey: 'dummy-key', baseURL: 'https://provider.test', fetch: wrapped })(
      'claude-opus-4-6'
    )
    const prompt: LanguageModelV3CallOptions['prompt'] = [{ role: 'user', content: [{ type: 'text', text: 'probe' }] }]
    await sdk.doGenerate({ prompt, providerOptions: ordinary.options.providerOptions })
    expect(JSON.parse(bodies[0]).thinking).toEqual({ type: 'adaptive' })
    const fallback = await buildAgentParams({
      ...setup,
      request: {
        conversation: CONVERSATION,
        // A synthetic caller override exposes the demonstrated raw-body fallback.
        callOverrides: { providerOptions: { anthropic: { thinking: undefined } } }
      }
    })
    const fallbackSdk = createAnthropic({
      apiKey: 'dummy-key',
      baseURL: 'https://provider.test',
      fetch: fallback.sdkConfig.providerSettings.fetch
    })('claude-opus-4-6')
    await expect(
      fallbackSdk.doGenerate({ prompt, providerOptions: fallback.options.providerOptions })
    ).rejects.toMatchObject({ name: 'InvalidAdaptiveThinkingBudgetError' })
    expect(bodies).toHaveLength(1)
  })
})

describe('buildAgentParams standard model parameters', () => {
  async function deepSeekRequestBody(
    apiModelId: string,
    customParameters: Model['customParameters'],
    reasoningEffort?: AiChatRequest['reasoningEffort'],
    providerId = 'deepseek',
    presetProviderId?: string
  ) {
    const requests: { url: string; body: unknown }[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      expect(init?.method).toBe('POST')
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      return Response.json({
        id: 'test',
        created: 0,
        model: apiModelId,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    if (presetProviderId) {
      const { resolveProviderAiSdkConfig: actualResolveProviderAiSdkConfig } =
        await vi.importActual<typeof ProviderConfigModule>('../../../../provider/config')
      resolveProviderAiSdkConfigMock.mockImplementationOnce(async (p, m, opts) => {
        const apiKey = vi.spyOn(providerService, 'resolveApiKey').mockReturnValue({
          value: 'test-key',
          apiKeySelection: { attribution: 'unknown' }
        })
        try {
          const resolved = await actualResolveProviderAiSdkConfig(p, m, opts)
          resolved.config.providerSettings.fetch = fetch
          return resolved
        } finally {
          apiKey.mockRestore()
        }
      })
    } else {
      resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
        config: {
          providerId: 'deepseek',
          providerSettings: { baseURL: 'https://api.deepseek.com/v1', apiKey: 'test-key', fetch }
        },
        credentialReceipt: { attribution: 'auth', method: 'api-key' }
      })
    }
    const { sdkConfig, options } = await buildAgentParams({
      request: { conversation: CONVERSATION, ...(reasoningEffort !== undefined && { reasoningEffort }) },
      signal: undefined,
      provider: makeProvider({
        id: providerId,
        presetProviderId,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' }
        }
      }),
      model: makeModel({
        id: createUniqueModelId(providerId, apiModelId),
        providerId,
        apiModelId,
        customParameters
      })
    })
    await aiCoreGenerateText<AppProviderSettingsMap>(sdkConfig.providerId, sdkConfig.providerSettings, {
      model: sdkConfig.modelId,
      prompt: 'hello',
      providerOptions: options.providerOptions
    })
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://api.deepseek.com/v1/chat/completions')
    expect(requests[0].body).toHaveProperty('model', apiModelId)
    return requests[0].body
  }

  it.each(['', '  ', '\t\n', 'high'])(
    'serializes DeepSeek custom effort %j without sending a blank enum (#22527)',
    async (value) => {
      const body = await deepSeekRequestBody('deepseek-v4-flash', [{ name: 'reasoning_effort', type: 'string', value }])
      if (value === 'high') expect(body).toHaveProperty('reasoning_effort', 'high')
      else expect(body).not.toHaveProperty('reasoning_effort')
    }
  )

  it.each(['{}', '{"budget_tokens":1024}'])(
    'omits DeepSeek custom thinking without a type: %s (#23328)',
    async (value) => {
      const body = await deepSeekRequestBody('deepseek-flash', [{ name: 'thinking', type: 'json', value }])
      expect(body).not.toHaveProperty('thinking')
    }
  )

  it.each(['enabled', 'disabled'])('preserves DeepSeek custom thinking type %s', async (type) => {
    const body = await deepSeekRequestBody('deepseek-flash', [{ name: 'thinking', type: 'json', value: { type } }])
    expect(body).toHaveProperty('thinking', { type })
  })

  it.each([
    [' high ', 'high'],
    ['\tlow\n', 'low'],
    ['  max\r\n ', 'max'],
    ['\u00a0high\u3000', 'high'],
    ['high ', 'high'],
    [' high', 'high'],
    [' medium ', 'medium'],
    ['low', 'low'],
    ['max', 'max'],
    ['HIGH', 'HIGH'],
    ['hi gh', 'hi gh'],
    ['bogus', 'bogus']
  ])('trims only outer whitespace from DeepSeek Chat effort %j', async (value, expected) => {
    const body = await deepSeekRequestBody('deepseek-v4-flash', [{ name: 'reasoning_effort', type: 'string', value }])
    expect(body).toHaveProperty('reasoning_effort', expected)
  })

  it('trims DeepSeek Chat effort decoded from a JSON string', async () => {
    const body = await deepSeekRequestBody('deepseek-v4-flash', [
      { name: 'reasoning_effort', type: 'json', value: '" high "' }
    ])
    expect(body).toHaveProperty('reasoning_effort', 'high')
  })

  it('preserves numeric DeepSeek Chat effort', async () => {
    const body = await deepSeekRequestBody('deepseek-v4-flash', [
      { name: 'reasoning_effort', type: 'number', value: 1 }
    ])
    expect(body).toHaveProperty('reasoning_effort', 1)
  })

  it('preserves unrelated DeepSeek Chat strings without adding effort', async () => {
    const body = await deepSeekRequestBody('deepseek-v4-flash', [
      { name: 'custom_tag', type: 'string', value: ' keep ' }
    ])
    expect(body).toHaveProperty('custom_tag', ' keep ')
    expect(body).not.toHaveProperty('reasoning_effort')
  })

  async function flashResponsesBody(customParameters: Model['customParameters'], providerId = 'deepseek') {
    const { resolveProviderAiSdkConfig: actualResolveProviderAiSdkConfig } =
      await vi.importActual<typeof ProviderConfigModule>('../../../../provider/config')
    const preset = providerRegistryService.getProviderPreset('deepseek', ['endpointConfigs', 'models'])
    const apiModelId = 'deepseek-flash'
    const flash = preset.models?.find((entry) => entry.apiModelId === apiModelId)
    assert.isDefined(flash)
    const isOpenAI = providerId === 'openai'
    const provider = makeProvider({
      id: providerId,
      presetProviderId: providerId === 'custom-deepseek' ? 'deepseek' : undefined,
      defaultChatEndpoint: isOpenAI ? ENDPOINT_TYPE.OPENAI_RESPONSES : ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs:
        (isOpenAI ? providerRegistryService.getProviderPreset('openai', ['endpointConfigs']) : preset)
          .endpointConfigs ?? undefined
    })
    const captureFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        id: 'response',
        created_at: 0,
        model: apiModelId,
        output: [],
        usage: { input_tokens: 100, output_tokens: 10 }
      })
    )
    const apiKey = vi.spyOn(providerService, 'resolveApiKey').mockReturnValue({
      value: 'test-key',
      apiKeySelection: { attribution: 'unknown' }
    })
    try {
      resolveProviderAiSdkConfigMock.mockImplementationOnce(async (p, m, opts) => {
        const resolved = await actualResolveProviderAiSdkConfig(p, m, opts)
        resolved.config.providerSettings.fetch = captureFetch
        return resolved
      })
      const built = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider,
        model: { ...flash, id: createUniqueModelId(providerId, apiModelId), providerId, customParameters },
        assistant: makeAssistant()
      })
      expect(built.endpointType).toBe(ENDPOINT_TYPE.OPENAI_RESPONSES)
      expect(built.sdkConfig.providerId).toBe('openai')
      const { sdkConfig, options } = built
      await aiCoreGenerateText<AppProviderSettingsMap>(sdkConfig.providerId, sdkConfig.providerSettings, {
        model: sdkConfig.modelId,
        prompt: 'hello',
        providerOptions: options.providerOptions
      })
      const [url, init] = captureFetch.mock.calls[0]
      expect(init?.method).toBe('POST')
      expect(String(url)).toBe(
        isOpenAI ? 'https://api.openai.com/v1/responses' : 'https://api.deepseek.com/v1/responses'
      )
      const body = JSON.parse(String(init?.body))
      expect(body.model).toBe(apiModelId)
      expect(body).not.toHaveProperty('reasoning_effort')
      return body
    } finally {
      apiKey.mockRestore()
    }
  }

  it.each([
    [' high ', 'high'],
    ['\tlow\n', 'low'],
    ['  max\r\n ', 'max'],
    [' none ', 'none'],
    ['high', 'high'],
    ['none', 'none']
  ])('serializes DeepSeek Responses effort %j', async (value, expected) => {
    const body = await flashResponsesBody([{ name: 'reasoning_effort', type: 'string', value }])
    expect(body.reasoning?.effort).toBe(expected)
  })

  it.each(['', '  ', '\t\n'])('omits blank DeepSeek Responses effort %j', async (value) => {
    const body = await flashResponsesBody([{ name: 'reasoning_effort', type: 'string', value }])
    expect(body).not.toHaveProperty('reasoning.effort')
  })

  it('trims Responses effort for a derived DeepSeek provider', async () => {
    const body = await flashResponsesBody(
      [{ name: 'reasoning_effort', type: 'string', value: ' high ' }],
      'custom-deepseek'
    )
    expect(body.reasoning?.effort).toBe('high')
  })

  it('preserves unrelated DeepSeek Responses strings', async () => {
    const body = await flashResponsesBody([{ name: 'custom_tag', type: 'string', value: ' keep ' }])
    expect(body.custom_tag).toBe(' keep ')
  })

  it('preserves effort for a DeepSeek model served by OpenAI', async () => {
    const body = await flashResponsesBody([{ name: 'reasoning_effort', type: 'string', value: ' high ' }], 'openai')
    expect(body.reasoning?.effort).toBe(' high ')
  })

  it.each(['', '  ', '\t\n', 'high'])(
    'serializes DeepSeek namespace effort %j without sending blanks (#27849)',
    async (value) => {
      const body = await deepSeekRequestBody('deepseek-flash', [
        { name: 'deepseek', type: 'json', value: JSON.stringify({ reasoningEffort: value }) }
      ])
      expect(body).not.toHaveProperty('reasoningEffort')
      expect(body).not.toHaveProperty('deepseek')
      if (value === 'high') expect(body).toHaveProperty('reasoning_effort', 'high')
      else expect(body).not.toHaveProperty('reasoning_effort')
    }
  )

  it('preserves DeepSeek namespace siblings without mutating the custom parameter', async () => {
    const namespace = { reasoningEffort: '  ', logprobs: true }
    const body = await deepSeekRequestBody('deepseek-flash', [{ name: 'deepseek', type: 'json', value: namespace }])
    expect(body).toHaveProperty('logprobs', true)
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).not.toHaveProperty('reasoningEffort')
    expect(namespace).toEqual({ reasoningEffort: '  ', logprobs: true })
  })

  it('keeps the base effort when DeepSeek namespace effort is blank', async () => {
    const body = await deepSeekRequestBody(
      'deepseek-flash',
      [{ name: 'deepseek', type: 'json', value: '{"reasoningEffort":"  "}' }],
      'low'
    )
    expect(body).toHaveProperty('reasoning_effort', 'low')
  })

  describe('derived DeepSeek Chat namespace effort (#28139)', () => {
    const alias = 'custom-deepseek'
    async function requestBody(parameters: Model['customParameters'], effort?: AiChatRequest['reasoningEffort']) {
      const body = await deepSeekRequestBody('deepseek-v4-flash', parameters, effort, alias, 'deepseek')
      expect(body).not.toHaveProperty('reasoningEffort')
      expect(body).not.toHaveProperty(alias)
      expect(body).not.toHaveProperty('deepseek')
      return body
    }

    it.each(['', '  ', '\t ', '\t\n'])('keeps Max for blank alias effort %j', async (reasoningEffort) => {
      const body = await requestBody([{ name: alias, type: 'json', value: JSON.stringify({ reasoningEffort }) }], 'max')
      expect(body).toHaveProperty('reasoning_effort', 'max')
    })

    it('omits blank alias effort without a selection and preserves siblings and input', async () => {
      const namespace = { reasoningEffort: '\t ', logprobs: true }
      const body = await requestBody([{ name: alias, type: 'json', value: namespace }])
      expect(body).not.toHaveProperty('reasoning_effort')
      expect(body).toHaveProperty('logprobs', true)
      expect(namespace).toEqual({ reasoningEffort: '\t ', logprobs: true })
    })

    it.each([
      [alias, '{"reasoningEffort":"high"}', 'high'],
      [alias, '{}', 'max'],
      ['deepseek', '{"reasoningEffort":"  "}', 'max']
    ])('sends %s namespace %s with effort %s', async (name, value, expected) => {
      const body = await requestBody([{ name, type: 'json', value }], 'max')
      expect(body).toHaveProperty('reasoning_effort', expected)
    })

    it.each([
      [alias, 'deepseek'],
      ['deepseek', alias]
    ])('keeps valid %s effort when %s is blank', async (valid, blank) => {
      const body = await requestBody(
        [
          { name: valid, type: 'json', value: { reasoningEffort: 'high' } },
          { name: blank, type: 'json', value: { reasoningEffort: ' ' } }
        ],
        'max'
      )
      expect(body).toHaveProperty('reasoning_effort', 'high')
    })
  })

  it('keeps OpenAI store out of native Gemini requests while preserving custom Gemini fields', async () => {
    const baseURL = 'https://generativelanguage.googleapis.com/v1beta'
    const requests: { url: string; body: unknown }[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini answer' }] }, finishReason: 'STOP' }]
      })
    }
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'google', providerSettings: { baseURL, apiKey: 'test-key', fetch } },
      credentialReceipt: { attribution: 'auth', method: 'api-key' }
    })
    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, contextOwner: 'caller' },
      signal: undefined,
      provider: makeProvider({
        id: 'gemini',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: { [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google' } }
      }),
      model: makeModel({
        id: 'gemini::gemini-3.6-flash',
        providerId: 'gemini',
        apiModelId: 'gemini-3.6-flash',
        customParameters: [
          { name: 'store', type: 'boolean', value: false },
          {
            name: 'safetySettings',
            type: 'json',
            value: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
          }
        ]
      })
    })
    const model = createGoogleGenerativeAI({
      baseURL,
      apiKey: 'test-key',
      fetch: result.sdkConfig.providerSettings.fetch
    })('gemini-3.6-flash')
    const response = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      providerOptions: result.options.providerOptions
    })
    expect(response.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'Gemini answer' }))
    expect(requests).toHaveLength(1)
    expect(new URL(requests[0].url).pathname).toBe('/v1beta/models/gemini-3.6-flash:generateContent')
    expect(requests[0].body).toMatchObject({
      safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
    })
    expect(requests[0].body).not.toHaveProperty('store')
  })

  it('strips Gemini 3.x top-k custom parameters before serializing a native Gemini request', async () => {
    const baseURL = 'https://generativelanguage.googleapis.com/v1beta'
    const requests: { url: string; body: Record<string, unknown> }[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini answer' }] }, finishReason: 'STOP' }]
      })
    }
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'google', providerSettings: { baseURL, apiKey: 'test-key', fetch } },
      credentialReceipt: { attribution: 'auth', method: 'api-key' }
    })
    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, contextOwner: 'caller' },
      signal: undefined,
      provider: makeProvider({
        id: 'gemini',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: { [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google' } }
      }),
      model: makeModel({
        id: 'gemini::gemini-3.6-flash',
        providerId: 'gemini',
        apiModelId: 'gemini-3.6-flash',
        customParameters: [
          { name: 'top_k', type: 'number', value: 5 },
          { name: 'google', type: 'json', value: JSON.stringify({ topK: 7, top_k: 7, user: 'probe-user' }) },
          {
            name: 'safetySettings',
            type: 'json',
            value: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
          }
        ]
      })
    })
    const model = createGoogleGenerativeAI({
      baseURL,
      apiKey: 'test-key',
      fetch: result.sdkConfig.providerSettings.fetch
    })('gemini-3.6-flash')
    const response = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      providerOptions: result.options.providerOptions
    })
    expect(response.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'Gemini answer' }))
    expect(requests).toHaveLength(1)
    expect(requests[0].body).toMatchObject({
      safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
    })
    expect(requests[0].body).not.toHaveProperty('top_k')
    expect(requests[0].body).not.toHaveProperty('topK')
    expect(result.options.providerOptions?.google).toMatchObject({ user: 'probe-user' })
    expect(result.options.providerOptions?.google).not.toHaveProperty('topK')
    expect(result.options.providerOptions?.google).not.toHaveProperty('top_k')
  })

  it('keeps disabled stream usage off when a saved custom parameter supplies stream_options', async () => {
    const bodies: unknown[] = []
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({ error: { message: 'fixture rejection' } }, { status: 400 })
    }
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'openai-chat', providerSettings: { apiKey: 'test-key', fetch } },
      credentialReceipt: { attribution: 'auth', method: 'api-key' }
    })
    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider: makeProvider({
        id: 'openai',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai', dialect: { streamOptions: false } }
        }
      }),
      model: makeModel({
        id: 'openai::gpt-4o',
        providerId: 'openai',
        apiModelId: 'gpt-4o',
        customParameters: [{ name: 'stream_options', type: 'json', value: '{"include_usage":true}' }]
      })
    })
    const model = createOpenAI({ apiKey: 'test-key', fetch: result.sdkConfig.providerSettings.fetch }).chat('gpt-4o')
    await expect(model.doStream({ prompt: [], providerOptions: result.options.providerOptions })).rejects.toThrow(
      'fixture rejection'
    )
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).not.toHaveProperty('stream_options')
  })

  function makeSetup(endpointType: EndpointType, maxOutputTokens?: number) {
    const providerId = endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES ? 'anthropic' : 'openai-compatible'
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId,
        providerSettings: {}
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'custom',
      defaultChatEndpoint: endpointType,
      endpointConfigs: {
        [endpointType]: { adapterFamily: providerId }
      }
    })
    const model = makeModel({
      id: 'custom::model',
      providerId: 'custom',
      endpointTypes: [endpointType],
      maxOutputTokens
    })
    return { provider, model }
  }

  it('passes enabled assistant sampling settings directly to ToolLoopAgent options', async () => {
    const { provider, model } = makeSetup(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    const assistant = makeAssistant({
      settings: {
        enableTemperature: true,
        temperature: 0.4,
        enableTopP: true,
        topP: 0.8,
        enableMaxTokens: true,
        maxTokens: 12_000
      }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.options).toMatchObject({
      temperature: 0.4,
      topP: 0.8,
      maxOutputTokens: 12_000
    })
  })

  it('uses the model catalog limit for an Anthropic-compatible non-Claude model', async () => {
    const { provider, model } = makeSetup(ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 65_536)
    const assistant = makeAssistant({ settings: { enableMaxTokens: false, maxTokens: 4096 } })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.options.maxOutputTokens).toBe(65_536)
  })

  it('leaves maxOutputTokens unset when an Anthropic-compatible model has no limit metadata', async () => {
    const { provider, model } = makeSetup(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const assistant = makeAssistant({ settings: { enableMaxTokens: false, maxTokens: 4096 } })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.options.maxOutputTokens).toBeUndefined()
  })

  describe('Anthropic-compatible relay default maxOutputTokens (#31738)', () => {
    const RELAY_MODEL_ID = '[ant]claude-opus-5-5'

    function makeRelayFetch() {
      const bodies: Array<Record<string, unknown>> = []
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        bodies.push(body)
        if (typeof body.max_tokens === 'number' && body.max_tokens > 32_768) {
          return new Response(
            JSON.stringify({
              type: 'error',
              error: { type: 'invalid_request_error', message: `parameter error: max_tokens: "${body.max_tokens}"` }
            }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: RELAY_MODEL_ID,
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 }
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      })
      return { bodies, fetch }
    }

    it('sends max_tokens 8192 instead of 128000 for undeclared [ant]claude-opus-5-5 on custom Anthropic relay', async () => {
      const { bodies, fetch } = makeRelayFetch()
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: {
          providerId: 'anthropic',
          providerSettings: { apiKey: 'sk-test', baseURL: 'https://relay.example.com/v1', fetch }
        },
        credentialReceipt: { attribution: 'unknown' }
      })
      const provider = makeProvider({
        id: 'custom-relay',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://relay.example.com/v1',
            adapterFamily: 'anthropic'
          }
        }
      })
      const model = makeModel({
        id: createUniqueModelId('custom-relay', RELAY_MODEL_ID),
        providerId: 'custom-relay',
        apiModelId: RELAY_MODEL_ID,
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
        contextWindow: undefined,
        maxOutputTokens: undefined
      })
      const assistant = makeAssistant({ settings: { enableMaxTokens: false, maxTokens: 4096 } })

      const result = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider,
        model,
        assistant
      })

      const sdkModel = createAnthropic({
        apiKey: 'sk-test',
        baseURL: 'https://relay.example.com/v1',
        fetch: result.sdkConfig.providerSettings.fetch
      })(RELAY_MODEL_ID)
      await sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        maxOutputTokens: result.options.maxOutputTokens,
        providerOptions: result.options.providerOptions
      })

      expect(result.options.maxOutputTokens).toBe(8_192)
      expect(bodies).toHaveLength(1)
      expect(bodies[0].max_tokens).toBe(8_192)
    })

    it('sends max_tokens 8192 instead of 128000 for undeclared [ant]claude-opus-5-5 on new-api preset', async () => {
      const { bodies, fetch } = makeRelayFetch()
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: {
          providerId: 'newapi',
          providerSettings: {
            apiKey: 'sk-test',
            baseURL: 'https://relay.example.com/v1',
            endpointType: 'anthropic',
            fetch
          }
        },
        credentialReceipt: { attribution: 'unknown' }
      })
      const provider = makeProvider({
        id: 'new-api',
        presetProviderId: 'new-api',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://relay.example.com/v1',
            adapterFamily: 'newapi'
          }
        }
      })
      const model = makeModel({
        id: createUniqueModelId('new-api', RELAY_MODEL_ID),
        providerId: 'new-api',
        apiModelId: RELAY_MODEL_ID,
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
        contextWindow: undefined,
        maxOutputTokens: undefined
      })
      const assistant = makeAssistant({ settings: { enableMaxTokens: false, maxTokens: 4096 } })

      const result = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider,
        model,
        assistant
      })

      const sdkModel = createNewApi({
        apiKey: 'sk-test',
        baseURL: 'https://relay.example.com/v1',
        endpointType: 'anthropic',
        fetch: result.sdkConfig.providerSettings.fetch
      }).languageModel(RELAY_MODEL_ID)
      await sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        maxOutputTokens: result.options.maxOutputTokens,
        providerOptions: result.options.providerOptions
      })

      expect(result.options.maxOutputTokens).toBe(8_192)
      expect(bodies).toHaveLength(1)
      expect(bodies[0].max_tokens).toBe(8_192)
    })

    it.each([8_192, 16_384])(
      'preserves declared maxOutputTokens (%i) on wire for [ant]claude-opus-5-5',
      async (declared) => {
        const { bodies, fetch } = makeRelayFetch()
        resolveProviderAiSdkConfigMock.mockResolvedValue({
          config: {
            providerId: 'anthropic',
            providerSettings: { apiKey: 'sk-test', baseURL: 'https://relay.example.com/v1', fetch }
          },
          credentialReceipt: { attribution: 'unknown' }
        })
        const provider = makeProvider({
          id: 'custom-relay',
          defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
          endpointConfigs: {
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
              baseUrl: 'https://relay.example.com/v1',
              adapterFamily: 'anthropic'
            }
          }
        })
        const model = makeModel({
          id: createUniqueModelId('custom-relay', RELAY_MODEL_ID),
          providerId: 'custom-relay',
          apiModelId: RELAY_MODEL_ID,
          endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
          contextWindow: 200_000,
          maxOutputTokens: declared
        })
        const assistant = makeAssistant({ settings: { enableMaxTokens: false, maxTokens: 4096 } })

        const result = await buildAgentParams({
          request: { conversation: CONVERSATION },
          signal: undefined,
          provider,
          model,
          assistant
        })

        const sdkModel = createAnthropic({
          apiKey: 'sk-test',
          baseURL: 'https://relay.example.com/v1',
          fetch: result.sdkConfig.providerSettings.fetch
        })(RELAY_MODEL_ID)
        await sdkModel.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          maxOutputTokens: result.options.maxOutputTokens,
          providerOptions: result.options.providerOptions
        })

        expect(result.options.maxOutputTokens).toBe(declared)
        expect(bodies).toHaveLength(1)
        expect(bodies[0].max_tokens).toBe(declared)
      }
    )

    it('keeps caller-owned (Work/Agent) maxOutputTokens unset for undeclared relay [ant]claude-opus-5-5', async () => {
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'anthropic', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      const provider = makeProvider({
        id: 'custom-relay',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://relay.example.com/v1',
            adapterFamily: 'anthropic'
          }
        }
      })
      const model = makeModel({
        id: createUniqueModelId('custom-relay', RELAY_MODEL_ID),
        providerId: 'custom-relay',
        apiModelId: RELAY_MODEL_ID,
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
        contextWindow: undefined,
        maxOutputTokens: undefined
      })

      const result = await buildAgentParams({
        request: { conversation: CONVERSATION, contextOwner: 'caller' },
        signal: undefined,
        provider,
        model
      })

      expect(result.options.maxOutputTokens).toBeUndefined()
    })
  })

  it('applies call override over custom parameter and enabled assistant max tokens', async () => {
    const { provider, model } = makeSetup(ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 65_536)
    const assistant = makeAssistant({
      settings: {
        enableMaxTokens: true,
        maxTokens: 12_000
      }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, callOverrides: { maxOutputTokens: 32_000 } },
      signal: undefined,
      provider,
      model: { ...model, customParameters: [{ name: 'maxOutputTokens', type: 'number', value: 24_000 }] },
      assistant
    })

    expect(result.options.maxOutputTokens).toBe(32_000)
  })

  describe('DashScope serialized temperatures', () => {
    it.each([
      { apiModelId: 'qwen-long', providerId: 'dashscope', source: 'assistant', temperature: 2, expected: 1.9 },
      { apiModelId: 'qwen-long', providerId: 'dashscope', source: 'assistant', temperature: 1.5, expected: 1.5 },
      { apiModelId: 'qwen-long', providerId: 'dashscope', source: 'gateway', temperature: 2, expected: 1.9 },
      { apiModelId: 'qwen-long', providerId: 'dashscope', source: 'gateway namespace', temperature: 2, expected: 1.9 },
      { apiModelId: 'deepseek-v3', providerId: 'dashscope', source: 'assistant', temperature: 2, expected: 2 },
      {
        apiModelId: 'qwen-long',
        providerId: 'copied-dashscope-uuid',
        presetProviderId: 'dashscope',
        source: 'assistant',
        temperature: 2,
        expected: 1.9
      }
    ])(
      'sends $expected for $apiModelId via $providerId with $source temperature $temperature',
      async ({ apiModelId, providerId, presetProviderId, source, temperature, expected }) => {
        let serializedBody: string | undefined
        const providerSettings = {
          apiKey: 'sk-test',
          baseURL: 'https://provider.test/compatible-mode/v1',
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            serializedBody = String(init?.body)
            throw new Error('request captured')
          }
        }
        resolveProviderAiSdkConfigMock.mockResolvedValue({
          config: { providerId: 'dashscope', providerSettings },
          credentialReceipt: { attribution: 'unknown' }
        })
        const result = await buildAgentParams({
          request: {
            conversation: CONVERSATION,
            ...(source === 'gateway' && { callOverrides: { temperature } }),
            ...(source === 'gateway namespace' && {
              callOverrides: { providerOptions: { dashscope: { temperature } } }
            })
          },
          signal: undefined,
          provider: makeProvider({
            id: providerId,
            ...(presetProviderId && { presetProviderId }),
            defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
            endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai-compatible' } }
          }),
          model: makeModel({ id: createUniqueModelId(providerId, apiModelId), providerId, apiModelId }),
          assistant: source.startsWith('gateway')
            ? undefined
            : makeAssistant({ settings: { enableTemperature: true, temperature } })
        })
        const sdkModel = createDashScopeProvider({
          ...providerSettings,
          fetch: result.sdkConfig.providerSettings.fetch
        }).languageModel(apiModelId)
        await expect(
          sdkModel.doGenerate({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
            temperature: result.options.temperature,
            providerOptions: result.options.providerOptions
          })
        ).rejects.toThrow('request captured')
        expect(serializedBody).toBeDefined()
        expect(JSON.parse(serializedBody!).temperature).toBe(expected)
      }
    )
  })

  describe('GLM-5.1 serialized temperatures', () => {
    it.each([
      { providerId: 'zhipu', apiModelId: 'glm-5.1', temperature: 0, expected: 0 },
      { providerId: 'zhipu', apiModelId: 'glm-5.1', temperature: 1, expected: 1 },
      { providerId: 'zhipu', apiModelId: 'glm-5.1', temperature: 1.5, expected: 1, override: true },
      { providerId: 'zhipu', apiModelId: 'glm-5.1', temperature: -0.5, expected: 0 },
      { providerId: 'zhipu', apiModelId: 'glm-5.1', temperature: 2, expected: 1, storedMax: 2 },
      { providerId: 'zhipu', apiModelId: 'glm-4.7', temperature: 1.5, expected: 1.5, override: true },
      { providerId: 'openrouter', apiModelId: 'glm-5.1', temperature: 1.5, expected: 1.5, override: true },
      {
        providerId: 'copied-zhipu-uuid',
        presetProviderId: 'zhipu',
        apiModelId: 'glm-5.1',
        temperature: 1.5,
        expected: 1,
        override: true
      }
    ])(
      'sends $expected for $providerId:$apiModelId with temperature $temperature',
      async ({ providerId, presetProviderId, apiModelId, temperature, expected, override, storedMax }) => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () =>
          Response.json({
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
          })
        )
        resolveProviderAiSdkConfigMock.mockResolvedValue({
          config: { providerId: 'openai-compatible', providerSettings: { baseURL: 'https://provider.test/v1', fetch } },
          credentialReceipt: { attribution: 'unknown' }
        })
        const { sdkConfig, options } = await buildAgentParams({
          request: { conversation: CONVERSATION, ...(override && { callOverrides: { temperature } }) },
          signal: undefined,
          provider: makeProvider({
            id: providerId,
            ...(presetProviderId && { presetProviderId }),
            defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
          }),
          model: makeModel({
            id: createUniqueModelId(providerId, apiModelId),
            providerId,
            apiModelId,
            ...(storedMax !== undefined && {
              parameterSupport: {
                temperature: { supported: true, range: { min: 0, max: storedMax } },
                maxTokens: true,
                stopSequences: true,
                systemMessage: true
              }
            })
          }),
          assistant: makeAssistant({ settings: { enableTemperature: true, temperature } })
        })

        await aiCoreGenerateText<AppProviderSettingsMap>(sdkConfig.providerId, sdkConfig.providerSettings, {
          model: sdkConfig.modelId,
          prompt: 'Hello',
          temperature: options.temperature,
          providerOptions: options.providerOptions
        })
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
          model: apiModelId,
          temperature: expected
        })
      }
    )
  })

  describe('sampling constraints across request inputs', () => {
    const provider = makeProvider({
      id: 'dashscope',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai-compatible' } }
    })
    const model = makeModel({
      id: 'dashscope::kimi-k3',
      providerId: 'dashscope',
      parameterSupport: {
        temperature: { supported: false, min: 0, max: 1 },
        topP: { supported: false, min: 0, max: 1 },
        maxTokens: true,
        stopSequences: true,
        systemMessage: true
      }
    })

    beforeEach(() => {
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'openai-compatible', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
    })

    it.each(['settings', 'custom', 'namespace', 'gateway', 'gateway namespace'])(
      'omits unsupported sampling from %s while retaining other parameters',
      async (source) => {
        const assistant = source.startsWith('gateway')
          ? undefined
          : makeAssistant({
              settings: {
                enableTemperature: true,
                temperature: 0.7,
                enableTopP: true,
                topP: 0.9
              }
            })
        const customParameters: Model['customParameters'] =
          source === 'custom'
            ? [
                { name: 'temperature', type: 'number', value: 0.3 },
                { name: 'topP', type: 'number', value: 0.8 }
              ]
            : source === 'namespace'
              ? [
                  {
                    name: 'dashscope',
                    type: 'json',
                    value: JSON.stringify({ temperature: 0.3, top_p: 0.8, user: 'kept' })
                  }
                ]
              : []
        const callOverrides: CallOverrides = {
          maxOutputTokens: 100,
          ...(source === 'gateway' && { temperature: 0.3, topP: 0.8 }),
          ...(source === 'gateway namespace' && {
            providerOptions: { 'openai-compatible': { temperature: 0.3, topP: 0.8, top_p: 0.8, user: 'kept' } }
          })
        }
        const { options } = await buildAgentParams({
          request: { conversation: CONVERSATION, callOverrides },
          signal: undefined,
          provider,
          model: { ...model, customParameters },
          assistant
        })

        expect(options).not.toHaveProperty('temperature')
        expect(options).not.toHaveProperty('topP')
        expect(options.maxOutputTokens).toBe(100)
        for (const namespace of Object.values(options.providerOptions ?? {})) {
          expect(namespace).not.toHaveProperty('temperature')
          expect(namespace).not.toHaveProperty('topP')
          expect(namespace).not.toHaveProperty('top_p')
        }
        if (source.endsWith('namespace')) {
          expect(Object.values(options.providerOptions ?? {})).toContainEqual(expect.objectContaining({ user: 'kept' }))
        }
      }
    )

    it.each(['gemini::gemini-3-pro', 'gemini::gemini-4-argon', 'anthropic::claude-opus-4-7-20260101'] as const)(
      'preserves the sampling family policy for gateway requests to %s',
      async (id) => {
        const { options } = await buildAgentParams({
          request: {
            conversation: CONVERSATION,
            callOverrides: { temperature: 0.7, topP: 0.9, topK: 40, maxOutputTokens: 100 }
          },
          signal: undefined,
          provider,
          model: makeModel({ id })
        })
        expect(options).not.toHaveProperty('temperature')
        expect(options).not.toHaveProperty('topP')
        expect(options).not.toHaveProperty('topK')
        expect(options.maxOutputTokens).toBe(100)
      }
    )

    it.each([false, true])(
      'honors sampling support=%s through SDK serialization and body passthrough',
      async (supported) => {
        let body: Record<string, unknown> | undefined
        resolveProviderAiSdkConfigMock.mockResolvedValue({
          config: {
            providerId: 'openai-compatible',
            providerSettings: {
              fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
                body = JSON.parse(String(init?.body))
                throw new Error('request captured')
              }
            }
          },
          credentialReceipt: { attribution: 'unknown' }
        })
        const result = await buildAgentParams({
          request: { conversation: CONVERSATION },
          signal: undefined,
          provider,
          model: {
            ...(supported ? makeModel({ id: 'dashscope::kimi-k2', providerId: 'dashscope' }) : model),
            customParameters: [
              { name: 'temperature', type: 'number', value: 0.3 },
              { name: 'top_p', type: 'number', value: 0.8 },
              { name: 'user', type: 'string', value: 'probe-user' }
            ]
          }
        })
        const sdkModel = createOpenAICompatible({
          name: 'openai-compatible',
          baseURL: 'https://provider.test/v1',
          fetch: result.sdkConfig.providerSettings.fetch
        }).chatModel('kimi')
        await expect(
          sdkModel.doGenerate({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
            temperature: result.options.temperature,
            topP: result.options.topP,
            providerOptions: result.options.providerOptions
          })
        ).rejects.toThrow('request captured')

        expect(body).toMatchObject({ model: 'kimi', user: 'probe-user' })
        if (supported) {
          expect(body).toMatchObject({ temperature: 0.3, top_p: 0.8 })
        } else {
          expect(body).not.toHaveProperty('temperature')
          expect(body).not.toHaveProperty('top_p')
        }
        expect(body).not.toHaveProperty('topP')
      }
    )

    it.each(['flat custom', 'model namespace', 'gateway namespace'])(
      'removes fixed-sampling Claude top-k from %s before serializing the request',
      async (source) => {
        let body: Record<string, unknown> | undefined
        resolveProviderAiSdkConfigMock.mockResolvedValue({
          config: {
            providerId: 'anthropic',
            providerSettings: {
              fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
                body = JSON.parse(String(init?.body))
                throw new Error('request captured')
              }
            }
          },
          credentialReceipt: { attribution: 'unknown' }
        })
        const namespace = { topK: 5, top_k: 5, user: 'probe-user' }
        const result = await buildAgentParams({
          request: {
            conversation: CONVERSATION,
            callOverrides: {
              maxOutputTokens: 100,
              ...(source === 'gateway namespace' && { providerOptions: { anthropic: namespace } })
            }
          },
          signal: undefined,
          provider: makeProvider({
            id: 'anthropic',
            defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
          }),
          model: makeModel({
            id: 'anthropic::claude-sonnet-5',
            providerId: 'anthropic',
            apiModelId: 'claude-sonnet-5',
            customParameters:
              source === 'gateway namespace'
                ? undefined
                : source === 'flat custom'
                  ? [
                      { name: 'top_k', type: 'number', value: 5 },
                      { name: 'user', type: 'string', value: 'probe-user' }
                    ]
                  : [{ name: 'anthropic', type: 'json', value: JSON.stringify(namespace) }]
          })
        })
        const sdkModel = createAnthropic({
          apiKey: 'test-key',
          baseURL: 'https://provider.test/v1',
          fetch: result.sdkConfig.providerSettings.fetch
        })('claude-sonnet-5')
        await expect(
          sdkModel.doGenerate({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
            maxOutputTokens: result.options.maxOutputTokens,
            providerOptions: result.options.providerOptions
          })
        ).rejects.toThrow('request captured')

        expect(body).toMatchObject({ model: 'claude-sonnet-5', max_tokens: 100 })
        expect(body).not.toHaveProperty('top_k')
        expect(body).not.toHaveProperty('topK')
        if (source === 'flat custom') expect(body).toHaveProperty('user', 'probe-user')
        expect(result.options.providerOptions?.anthropic).toMatchObject({ user: 'probe-user' })
        expect(result.options.providerOptions?.anthropic).not.toHaveProperty('top_k')
        expect(result.options.providerOptions?.anthropic).not.toHaveProperty('topK')
      }
    )

    it('falls back to assistant sampling when custom values are explicitly undefined', async () => {
      const { options } = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider,
        model: makeModel({
          customParameters: [
            { name: 'temperature', type: 'json', value: 'undefined' },
            { name: 'topP', type: 'json', value: 'undefined' }
          ]
        }),
        assistant: makeAssistant({
          settings: { enableTemperature: true, temperature: 0.2, enableTopP: true, topP: 0.9 }
        })
      })
      expect(options).toMatchObject({ temperature: 0.2, topP: 0.9 })
    })

    it('keeps gateway > custom > assistant precedence for supported sampling', async () => {
      const assistant = makeAssistant({
        settings: {
          enableTemperature: true,
          temperature: 0.2
        }
      })
      for (const [callOverrides, expected] of [
        [undefined, 0.3],
        [{ temperature: 0.4 }, 0.4]
      ] as const) {
        const { options } = await buildAgentParams({
          request: { conversation: CONVERSATION, callOverrides },
          signal: undefined,
          provider,
          model: makeModel({ customParameters: [{ name: 'temperature', type: 'number', value: 0.3 }] }),
          assistant
        })
        expect(options.temperature).toBe(expected)
      }
    })
  })

  it('subtracts the effective API Gateway thinking override from the caller total-token cap', async () => {
    const { provider, model } = makeSetup(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)

    const result = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          maxOutputTokens: 10_000,
          providerOptions: {
            anthropic: { thinking: { type: 'enabled', budgetTokens: 4000 } }
          }
        }
      },
      signal: undefined,
      provider,
      model
    })

    expect(result.options.providerOptions).toMatchObject({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 4000 } }
    })
    expect(result.options.maxOutputTokens).toBe(6000)
  })

  it('does not apply a model catalog limit to a non-Anthropic endpoint', async () => {
    const { provider, model } = makeSetup(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 65_536)
    const assistant = makeAssistant({ settings: { enableMaxTokens: false, maxTokens: 4096 } })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.options.maxOutputTokens).toBeUndefined()
  })

  it.each([
    { providerId: 'anthropic', apiModelId: 'claude-sonnet-4-5' },
    { providerId: 'opencode', apiModelId: 'qwen3.5-plus' }
  ])('subtracts the additive thinking budget once for $apiModelId', async ({ providerId, apiModelId }) => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: providerId,
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' }
      }
    })
    const model = makeModel({
      id: `${providerId}::${apiModelId}`,
      providerId,
      apiModelId,
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      maxOutputTokens: 10_000,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'budget', min: 1024, max: 8192 }],
        selectableEfforts: ['low', 'medium', 'high']
      }
    })
    const assistant = makeAssistant({
      settings: {
        enableMaxTokens: true,
        maxTokens: 10_000,
        reasoning_effort: 'high'
      }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })
    const thinking = result.options.providerOptions?.anthropic?.thinking as { budgetTokens: number }

    expect(thinking.budgetTokens).toBeGreaterThan(0)
    expect(result.options.maxOutputTokens).toBe(10_000 - thinking.budgetTokens)
  })

  it('does not subtract an adaptive thinking mode without a budget', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'opencode',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' }
      }
    })
    const model = makeModel({
      id: 'opencode::minimax-m3',
      providerId: 'opencode',
      apiModelId: 'minimax-m3',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      maxOutputTokens: 10_000,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'toggle', default: true }],
        selectableEfforts: ['none', 'auto']
      }
    })
    const assistant = makeAssistant({
      settings: {
        enableMaxTokens: true,
        maxTokens: 10_000,
        reasoning_effort: 'auto'
      }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.options.providerOptions).toMatchObject({ anthropic: { thinking: { type: 'adaptive' } } })
    expect(result.options.maxOutputTokens).toBe(10_000)
  })

  // Catches @ai-sdk/anthropic adding its 1024-token default budget on top of maxOutputTokens when thinking.type === 'enabled' omits budgetTokens (#29714).
  it('subtracts @ai-sdk/anthropic default 1024-token budget when enabled thinking omits budgetTokens', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const longcatProvider = makeProvider({
      id: 'longcat',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          adapterFamily: 'anthropic',
          baseUrl: 'https://api.longcat.chat/anthropic'
        }
      }
    })
    const longcatModel = makeModel({
      id: 'longcat::LongCat-2.5',
      providerId: 'longcat',
      apiModelId: 'LongCat-2.5',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      contextWindow: 1_048_576,
      maxOutputTokens: 262_144,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'toggle' }],
        selectableEfforts: ['none', 'auto']
      }
    })

    // 1. Work / API Gateway callOverrides path
    const gatewayResult = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          maxOutputTokens: 262_144,
          providerOptions: { anthropic: { thinking: { type: 'enabled' } } }
        }
      },
      signal: undefined,
      provider: longcatProvider,
      model: longcatModel
    })

    expect(gatewayResult.options.maxOutputTokens).toBe(261_120)

    // Verify end-to-end against real @ai-sdk/anthropic serialization: wire max_tokens must stay <= 262144.
    let wireBody: Record<string, unknown> | undefined
    const sdkModel = createAnthropic({
      apiKey: 'test',
      baseURL: 'https://api.longcat.chat/anthropic/v1',
      fetch: async (_url, init) => {
        wireBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: 'LongCat-2.5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 }
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      }
    })('LongCat-2.5')
    await sdkModel.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      maxOutputTokens: gatewayResult.options.maxOutputTokens,
      providerOptions: gatewayResult.options.providerOptions
    })
    expect(wireBody).toMatchObject({
      max_tokens: 262_144,
      thinking: { type: 'enabled', budget_tokens: 1024 }
    })

    // 2. Direct chat path using LongCat's toggle reasoning profile (auto vs none)
    const autoResult = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider: longcatProvider,
      model: longcatModel,
      assistant: makeAssistant({ settings: { enableMaxTokens: false, reasoning_effort: 'auto' } })
    })
    expect(autoResult.options.providerOptions).toMatchObject({ anthropic: { thinking: { type: 'enabled' } } })
    expect(autoResult.options.maxOutputTokens).toBe(261_120)

    const offResult = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider: longcatProvider,
      model: longcatModel,
      assistant: makeAssistant({ settings: { enableMaxTokens: false, reasoning_effort: 'none' } })
    })
    expect(offResult.options.providerOptions).toMatchObject({ anthropic: { thinking: { type: 'disabled' } } })
    expect(offResult.options.maxOutputTokens).toBe(262_144)
  })

  it('keeps explicit zero budgetTokens and non-Anthropic enabled thinking unadjusted', async () => {
    const { provider: anthropicProvider, model: anthropicModel } = makeSetup(ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 262_144)
    const zeroBudget = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          maxOutputTokens: 262_144,
          providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 0 } } }
        }
      },
      signal: undefined,
      provider: anthropicProvider,
      model: anthropicModel
    })
    expect(zeroBudget.options.maxOutputTokens).toBe(262_144)

    const { provider: chatProvider, model: chatModel } = makeSetup(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 262_144)
    const chatEnabled = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          maxOutputTokens: 262_144,
          providerOptions: { openai: { thinking: { type: 'enabled' } } }
        }
      },
      signal: undefined,
      provider: chatProvider,
      model: chatModel
    })
    expect(chatEnabled.options.maxOutputTokens).toBe(262_144)
  })
})

describe.each(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-4-6', 'claude-sonnet-4-5'] as const)(
  '%s request boundary',
  (modelId) => {
    const selections =
      modelId === 'claude-opus-4-6' || modelId === 'claude-sonnet-4-5'
        ? (['default'] as const)
        : (['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'] as const)
    // Catches omitted progress text at the default tier and rejected disabled/budget thinking.
    it.each(selections)('sends the native %s mode through the catalog and SDK', async (selection) => {
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'anthropic', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      const model = makeModel({
        id: `anthropic::${modelId}`,
        providerId: 'anthropic',
        apiModelId: modelId,
        presetModelId: modelId,
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
        capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL]
      })
      const { options } = await buildAgentParams({
        request: { conversation: CONVERSATION, reasoningEffort: selection },
        provider: makeProvider({
          id: 'anthropic',
          defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        }),
        model,
        assistant: makeAssistant(),
        signal: undefined
      })
      let body: Record<string, unknown> | undefined
      const sdkModel = createAnthropic({
        apiKey: 'test',
        fetch: async (_url, init) => {
          body = JSON.parse(String(init?.body))
          return new Response('{}')
        }
      })(modelId)
      await sdkModel.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        providerOptions: options.providerOptions
      })
      if (modelId === 'claude-opus-4-6' || modelId === 'claude-sonnet-4-5') {
        expect(body).not.toHaveProperty('thinking')
      } else if (selection === 'none') {
        expect(body?.thinking).toEqual(modelId === 'claude-sonnet-5-5' ? { type: 'between_tools' } : undefined)
      } else {
        expect(body?.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
      }
      if (modelId === 'claude-opus-4-6' || modelId === 'claude-sonnet-4-5' || selection === 'none') {
        expect(body).not.toHaveProperty('output_config')
      } else if (selection === 'default') {
        expect(body?.output_config).toEqual({ effort: modelId === 'claude-sonnet-5-5' ? 'high' : 'medium' })
      } else {
        expect(body?.output_config).toEqual({ effort: selection })
      }
    })
  }
)

describe('custom Anthropic-compatible provider with adaptive always-on models', () => {
  const sendAndCaptureBody = async (model: Model, selection: 'default' | 'high' | 'max') => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const { options } = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: selection },
      provider: makeProvider({
        id: 'custom-anthropic',
        presetProviderId: undefined,
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      }),
      model,
      assistant: makeAssistant(),
      signal: undefined
    })
    let body: Record<string, unknown> | undefined
    const sdkModel = createAnthropic({
      apiKey: 'test',
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return new Response('{}')
      }
    })(model.apiModelId ?? model.id)
    await sdkModel.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      providerOptions: options.providerOptions
    })
    return body
  }

  it.each([
    [
      'pure custom row without defaultEffort',
      makeModel({
        id: 'custom-anthropic::claude-fable-5-2',
        providerId: 'custom-anthropic',
        apiModelId: 'claude-fable-5-2',
        presetModelId: null,
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
        capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
          selectableEfforts: ['low', 'medium', 'high', 'xhigh', 'max']
        }
      })
    ],
    [
      'catalog-derived row',
      makeModel({
        id: 'custom-anthropic::claude-fable-5-2',
        providerId: 'custom-anthropic',
        apiModelId: 'claude-fable-5-2',
        presetModelId: 'claude-fable-5-2',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
        capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL]
      })
    ]
  ] as const)('sends adaptive thinking with output_config.effort for claude-fable-5-2 (%s)', async (_label, model) => {
    const defaultBody = await sendAndCaptureBody(model, 'default')
    expect(defaultBody?.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(defaultBody?.output_config).toEqual({ effort: 'high' })

    const highBody = await sendAndCaptureBody(model, 'high')
    expect(highBody?.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(highBody?.output_config).toEqual({ effort: 'high' })

    const maxBody = await sendAndCaptureBody(model, 'max')
    expect(maxBody?.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(maxBody?.output_config).toEqual({ effort: 'max' })
  })

  it('omits both thinking and output_config at default for claude-fable-5-2-fast without defaultEffort', async () => {
    const fastModel = makeModel({
      id: 'custom-anthropic::claude-fable-5-2-fast',
      providerId: 'custom-anthropic',
      apiModelId: 'claude-fable-5-2-fast',
      presetModelId: null,
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
        selectableEfforts: ['low', 'medium', 'high', 'xhigh', 'max']
      }
    })
    const defaultBody = await sendAndCaptureBody(fastModel, 'default')
    expect(defaultBody).not.toHaveProperty('thinking')
    expect(defaultBody).not.toHaveProperty('output_config')
  })
})

describe('buildAgentParams web-tool routing', () => {
  const provider = makeProvider({
    id: 'anthropic',
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: {
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' }
    },
    serverTools: [
      { id: SERVER_TOOL.WEB_SEARCH, modelScope: 'all-chat-models' },
      { id: SERVER_TOOL.URL_CONTEXT, modelScope: 'model-dependent' }
    ]
  })
  const model = makeModel({
    id: 'anthropic::claude-sonnet-4-6',
    providerId: 'anthropic',
    apiModelId: 'claude-sonnet-4-6',
    capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
  })
  const assistant = makeAssistant({ settings: { enableWebSearch: true } })
  const clientSearchEntry: ToolEntry = {
    name: 'web_search',
    namespace: 'web',
    description: 'client search',
    defer: 'never',
    tool: {} as Tool,
    applies: (scope) => scope.webToolRoutes?.webSearch === 'client'
  }
  const clientFetchEntry: ToolEntry = {
    name: 'web_fetch',
    namespace: 'web',
    description: 'client fetch',
    defer: 'never',
    tool: {} as Tool,
    applies: (scope) => scope.webToolRoutes?.webFetch === 'client'
  }

  beforeEach(() => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
  })

  afterEach(() => {
    registry.deregister(clientSearchEntry.name)
    registry.deregister(clientFetchEntry.name)
  })

  it.each([
    {
      name: 'model-native tools are preferred',
      modelToolsPreferred: true,
      defaultSearchKeywordsProvider: 'exa-mcp',
      defaultFetchUrlsProvider: 'jina',
      expectedRoute: 'server'
    },
    {
      name: 'configured services are preferred',
      modelToolsPreferred: false,
      defaultSearchKeywordsProvider: 'exa-mcp',
      defaultFetchUrlsProvider: 'jina',
      expectedRoute: 'client'
    },
    {
      name: 'Web Search plugin is disabled but native search is available',
      disabled: ['builtin.web-search'],
      modelToolsPreferred: false,
      defaultSearchKeywordsProvider: 'exa-mcp',
      defaultFetchUrlsProvider: 'jina',
      expectedRoute: 'server'
    },
    {
      name: 'configured services are preferred but unavailable',
      modelToolsPreferred: false,
      defaultSearchKeywordsProvider: null,
      defaultFetchUrlsProvider: null,
      expectedRoute: 'server'
    }
  ])(
    'injects only $expectedRoute implementations when $name',
    async ({
      modelToolsPreferred,
      defaultSearchKeywordsProvider,
      defaultFetchUrlsProvider,
      expectedRoute,
      disabled
    }) => {
      mockBuiltinPlugins(disabled)
      const preferences = new Map<string, unknown>([
        ['app.developer_mode.enabled', false],
        ['chat.web_search.model_tools_preferred', modelToolsPreferred],
        ['chat.web_search.default_search_keywords_provider', defaultSearchKeywordsProvider],
        ['chat.web_search.default_fetch_urls_provider', defaultFetchUrlsProvider],
        ['chat.web_search.provider_overrides', {}],
        ['chat.web_search.max_results', 5],
        ['chat.web_search.exclude_domains', []]
      ])
      preferenceGetMock.mockImplementation((key: string) => preferences.get(key) ?? null)
      registry.register(clientSearchEntry)
      registry.register(clientFetchEntry)

      const result = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider,
        model,
        assistant
      })
      const hasClientSearch = result.tools?.web_search === clientSearchEntry.tool
      const hasClientFetch = result.tools?.web_fetch === clientFetchEntry.tool
      const hasServerSearch = result.plugins.some((plugin) => plugin.name === 'webSearch')
      const hasServerFetch = result.plugins.some((plugin) => plugin.name === 'urlContext')

      expect(hasClientSearch).toBe(expectedRoute === 'client')
      expect(hasClientFetch).toBe(expectedRoute === 'client')
      expect(hasServerSearch).toBe(expectedRoute === 'server')
      expect(hasServerFetch).toBe(expectedRoute === 'server')
      expect(Number(hasClientSearch) + Number(hasServerSearch)).toBe(1)
      expect(Number(hasClientFetch) + Number(hasServerFetch)).toBe(1)
    }
  )

  describe.each(['qwen-turbo', 'qwen-plus-2025-01-25'])('DashScope Responses fallback for %s', (apiModelId) => {
    it.each([true, false])('injects client search only when ready: %s', async (ready) => {
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'openai', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      const dashscopeEntry = bundledCatalog.providers.providers.find(({ id }) => id === 'dashscope')!
      const dashscopeProvider = makeProvider({
        id: 'dashscope',
        presetProviderId: 'dashscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'openai' } },
        serverTools: dashscopeEntry.serverTools
      })
      const dashscopeModel = makeModel({
        id: `dashscope::${apiModelId}`,
        providerId: 'dashscope',
        apiModelId,
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      })
      const preferences = new Map<string, unknown>([
        ['app.developer_mode.enabled', false],
        ['chat.web_search.model_tools_preferred', true],
        ['chat.web_search.default_search_keywords_provider', ready ? 'exa-mcp' : null],
        ['chat.web_search.provider_overrides', {}],
        ['chat.web_search.max_results', 5],
        ['chat.web_search.exclude_domains', []]
      ])
      preferenceGetMock.mockImplementation((key: string) => preferences.get(key) ?? null)
      registry.register(clientSearchEntry)

      const result = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider: dashscopeProvider,
        model: dashscopeModel,
        assistant
      })

      expect(result.tools?.web_search).toBe(ready ? clientSearchEntry.tool : undefined)
      expect(result.plugins.some((plugin) => plugin.name === 'webSearch')).toBe(false)
    })
  })

  it('attaches provider-native webSearch plugin for DashScope qwen-plus on Responses', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const dashscopeEntry = bundledCatalog.providers.providers.find(({ id }) => id === 'dashscope')!
    const dashscopeProvider = makeProvider({
      id: 'dashscope',
      presetProviderId: 'dashscope',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'openai' } },
      serverTools: dashscopeEntry.serverTools
    })
    const dashscopeModel = makeModel({
      id: 'dashscope::qwen-plus',
      providerId: 'dashscope',
      apiModelId: 'qwen-plus',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    })
    const preferences = new Map<string, unknown>([
      ['app.developer_mode.enabled', false],
      ['chat.web_search.model_tools_preferred', true],
      ['chat.web_search.default_search_keywords_provider', 'exa-mcp'],
      ['chat.web_search.provider_overrides', {}],
      ['chat.web_search.max_results', 5],
      ['chat.web_search.exclude_domains', []]
    ])
    preferenceGetMock.mockImplementation((key: string) => preferences.get(key) ?? null)
    registry.register(clientSearchEntry)

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider: dashscopeProvider,
      model: dashscopeModel,
      assistant
    })

    expect(result.tools?.web_search).toBeUndefined()
    expect(result.plugins.some((plugin) => plugin.name === 'webSearch')).toBe(true)
  })

  it('keeps client search available through ExaMCP when the selected provider has no key', async () => {
    const preferences = new Map<string, unknown>([
      ['app.developer_mode.enabled', false],
      ['chat.web_search.model_tools_preferred', false],
      ['chat.web_search.default_search_keywords_provider', 'tavily'],
      ['chat.web_search.default_fetch_urls_provider', null],
      ['chat.web_search.provider_overrides', { tavily: { apiKeys: [] } }],
      ['chat.web_search.max_results', 5],
      ['chat.web_search.exclude_domains', []]
    ])
    preferenceGetMock.mockImplementation((key: string) => preferences.get(key) ?? null)
    registry.register(clientSearchEntry)

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.tools?.web_search).toBe(clientSearchEntry.tool)
    expect(result.plugins.some((plugin) => plugin.name === 'webSearch')).toBe(false)
  })
  it('disables Responses storage for assistant-backed calls too', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'openai',
      presetProviderId: 'openai',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'openai' } }
    })
    const model = makeModel({
      id: 'openai::gpt-5.6',
      providerId: 'openai',
      apiModelId: 'gpt-5.6',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.options.providerOptions?.openai).toMatchObject({ store: false })
  })

  it.each(['deepseek-v3', 'deepseek-v3.2'])(
    'keeps Bailian built-in search enabled for %s on Chat Completions',
    async (apiModelId) => {
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'openai-compatible', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      const dashscopeProvider = makeProvider({
        id: 'dashscope',
        presetProviderId: 'dashscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai-compatible' }
        },
        serverTools: [{ id: SERVER_TOOL.WEB_SEARCH, modelScope: 'model-dependent' }]
      })
      const dashscopeModel = makeModel({
        id: `dashscope::${apiModelId}`,
        providerId: 'dashscope',
        apiModelId,
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      })
      preferenceGetMock.mockImplementation((key: string) => {
        if (key === 'chat.web_search.model_tools_preferred') return true
        if (key === 'chat.web_search.max_results') return 5
        if (key === 'chat.web_search.exclude_domains') return []
        return null
      })

      const result = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider: dashscopeProvider,
        model: dashscopeModel,
        assistant
      })

      expect(result.options.providerOptions).toMatchObject({
        dashscope: { enable_search: true, search_options: { forced_search: true } }
      })
      expect(result.tools?.web_search).toBeUndefined()
    }
  )

  // Owning a knowledge base is global account state; the KB tools only load when this request also
  // scopes one (their `applies` requires both). Treating the global flag as a function-tool signal
  // made every Gemini 2.5 request look like a native-tool conflict and lose the server route.
})

describe('buildAgentParams assistant-less reasoning', () => {
  it('disables Bailian qwen3.7-max reasoning in the serialized Responses request', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'openai',
        providerSettings: {}
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'dashscope',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai-compatible' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'openai' }
      }
    })
    const model = makeModel({
      id: 'dashscope::qwen3-7-max',
      providerId: 'dashscope',
      apiModelId: 'qwen3.7-max',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'toggle' }],
        selectableEfforts: ['none', 'auto']
      }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'none' },
      signal: undefined,
      provider,
      model
    })
    const prompt: LanguageModelV3CallOptions['prompt'] = [
      { role: 'user', content: [{ type: 'text', text: 'Translate this.' }] }
    ]
    let requestBody: Record<string, unknown> | undefined
    const sdkModel = createOpenAI({
      apiKey: 'sk-test',
      baseURL: 'https://example.com/v1',
      fetch: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body))
        throw new Error('request captured')
      }
    }).responses('qwen3.7-max')

    await expect(sdkModel.doGenerate({ prompt, providerOptions: result.options.providerOptions })).rejects.toThrow(
      'request captured'
    )
    expect(requestBody).toMatchObject({ store: false, reasoning: { effort: 'none' } })
  })

  it('serializes gateway reasoning overrides with Responses storage disabled', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'newapi', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'new-api',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'newapi' } }
    })
    const model = makeModel({
      id: 'new-api::gpt-5.6-sol',
      providerId: 'new-api',
      apiModelId: 'gpt-5.6-sol',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      capabilities: [MODEL_CAPABILITY.REASONING]
    })

    const result = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: { providerOptions: { openai: { reasoningEffort: 'none', forceReasoning: true } } }
      },
      signal: undefined,
      provider,
      model
    })
    let requestBody: Record<string, unknown> | undefined
    const sdkModel = createOpenAI({
      apiKey: 'sk-test',
      baseURL: 'https://example.com/v1',
      fetch: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body))
        throw new Error('request captured')
      }
    }).responses('gpt-5.6-sol')

    await expect(
      sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run the task.' }] }],
        providerOptions: result.options.providerOptions
      })
    ).rejects.toThrow('request captured')
    expect(requestBody).toMatchObject({ store: false, reasoning: { effort: 'none' } })
  })

  it('serializes reasoning.summary when a compatible Responses endpoint explicitly opts in', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'newapi', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'new-api',
      presetProviderId: 'new-api',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          adapterFamily: 'newapi',
          dialect: { reasoningSummary: true }
        }
      }
    })
    const model = makeModel({
      id: 'new-api::gpt-5.6-sol',
      providerId: 'new-api',
      apiModelId: 'gpt-5.6-sol',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
        selectableEfforts: ['low', 'medium', 'high']
      }
    })
    const assistant = makeAssistant({
      settings: { reasoning_effort: 'high', reasoning_summary: 'detailed' }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })
    let requestBody: Record<string, unknown> | undefined
    const sdkModel = createOpenAI({
      apiKey: 'sk-test',
      baseURL: 'https://example.com/v1',
      fetch: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body))
        throw new Error('request captured')
      }
    }).responses('gpt-5.6-sol')

    await expect(
      sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run the task.' }] }],
        providerOptions: result.options.providerOptions
      })
    ).rejects.toThrow('request captured')
    expect(requestBody).toMatchObject({
      store: false,
      reasoning: { effort: 'high', summary: 'detailed' }
    })
  })

  it('omits reasoning.summary for a Responses endpoint without explicit support', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'newapi', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'new-api',
      presetProviderId: 'new-api',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'newapi' } }
    })
    const model = makeModel({
      id: 'new-api::gpt-5.6-sol',
      providerId: 'new-api',
      apiModelId: 'gpt-5.6-sol',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
        selectableEfforts: ['low', 'medium', 'high']
      }
    })
    const assistant = makeAssistant({ settings: { reasoning_effort: 'high', reasoning_summary: 'detailed' } })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(result.options.providerOptions?.openai).toMatchObject({ reasoningEffort: 'high' })
    expect(result.options.providerOptions?.openai).not.toHaveProperty('reasoningSummary')
  })

  it.each([
    {
      label: 'custom reasoning.summary with UI effort high',
      customReasoning: '{"summary":"detailed"}',
      uiEffort: 'high' as const,
      userDefaultReasoningEffort: undefined,
      expectedReasoning: { effort: 'high', summary: 'detailed' }
    },
    {
      label: 'custom reasoning.effort+summary with UI effort high',
      customReasoning: '{"effort":"low","summary":"detailed"}',
      uiEffort: 'high' as const,
      userDefaultReasoningEffort: undefined,
      expectedReasoning: { effort: 'high', summary: 'detailed' }
    },
    {
      label: 'custom reasoning.summary with UI effort default and model default effort medium',
      customReasoning: '{"summary":"detailed"}',
      uiEffort: 'default' as const,
      userDefaultReasoningEffort: 'medium' as const,
      expectedReasoning: { effort: 'medium', summary: 'detailed' }
    }
  ])(
    'merges custom reasoning with SDK reasoning on Responses ($label)',
    async ({ customReasoning, uiEffort, userDefaultReasoningEffort, expectedReasoning }) => {
      let requestBody: Record<string, unknown> | undefined
      const captureFetch: typeof globalThis.fetch = async (_input, init) => {
        requestBody = JSON.parse(String(init?.body))
        throw new Error('request captured')
      }
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'openai', providerSettings: { apiKey: 'sk-test', fetch: captureFetch } },
        credentialReceipt: { attribution: 'unknown' }
      })
      const provider = makeProvider({
        id: 'custom-responses',
        presetProviderId: undefined,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            adapterFamily: 'openai',
            baseUrl: 'https://example.com/v1'
          }
        }
      })
      const model = makeModel({
        id: 'custom-responses::gpt-5.6-sol',
        providerId: 'custom-responses',
        apiModelId: 'gpt-5.6-sol',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
          selectableEfforts: ['low', 'medium', 'high']
        },
        ...(userDefaultReasoningEffort ? { userDefaultReasoningEffort } : {}),
        customParameters: [{ name: 'reasoning', type: 'json', value: customReasoning }]
      })
      const assistant = makeAssistant({
        settings: { reasoning_effort: uiEffort }
      })

      const result = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider,
        model,
        assistant
      })
      const sdkModel = createOpenAI({
        apiKey: 'sk-test',
        baseURL: 'https://example.com/v1',
        fetch: result.sdkConfig.providerSettings.fetch
      }).responses('gpt-5.6-sol')

      await expect(
        sdkModel.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run the task.' }] }],
          providerOptions: result.options.providerOptions
        })
      ).rejects.toThrow('request captured')
      expect(requestBody?.reasoning).toEqual(expectedReasoning)
    }
  )

  it.each([
    { selection: 'default', expectedEffort: undefined },
    { selection: 'xhigh', expectedEffort: 'xhigh' }
  ] as const)(
    'serializes generic Chat Completions reasoning selection $selection',
    async ({ selection, expectedEffort }) => {
      const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      const provider = makeProvider({ id: 'self-hosted', defaultChatEndpoint: endpoint })
      const apiModelId = 'custom-reasoner'
      const model = makeModel({
        id: `self-hosted::${apiModelId}`,
        providerId: provider.id,
        apiModelId,
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'xhigh'] }],
          selectableEfforts: ['none', 'low', 'medium', 'xhigh']
        }
      })
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'openai-compatible', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      const { options } = await buildAgentParams({
        request: { conversation: CONVERSATION, reasoningEffort: selection },
        signal: undefined,
        provider,
        model
      })
      if (expectedEffort !== undefined)
        expect(options.providerOptions).toEqual({ [provider.id]: { reasoningEffort: expectedEffort } })
      let body: Record<string, unknown> | undefined
      const sdkModel = createOpenAICompatible({
        name: provider.id,
        baseURL: 'https://provider.test/v1',
        fetch: async (_input, init) => {
          body = JSON.parse(String(init?.body))
          throw new Error('request captured')
        }
      }).chatModel(apiModelId)

      await expect(
        sdkModel.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          providerOptions: options.providerOptions
        })
      ).rejects.toThrow('request captured')
      expect(body).toMatchObject({ model: apiModelId })
      if (expectedEffort === undefined) {
        expect(body).not.toHaveProperty('reasoning_effort')
      } else {
        expect(body).toHaveProperty('reasoning_effort', expectedEffort)
      }
    }
  )

  const makeOffCapableSetup = () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'anthropic',
        providerSettings: {}
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'custom-claude',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' }
      }
    })
    const model = makeModel({
      id: 'custom-claude::claude-x',
      providerId: 'custom-claude',
      apiModelId: 'claude-x',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'toggle' }],
        selectableEfforts: ['none', 'auto']
      }
    })
    return { provider, model }
  }

  it("encodes an explicit 'none' selection into the off wire mode without an assistant (translate)", async () => {
    const { provider, model } = makeOffCapableSetup()

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'none' },
      signal: undefined,
      provider,
      model
    })

    expect(result.options.providerOptions).toEqual({ anthropic: { thinking: { type: 'disabled' } } })
  })

  it("omits reasoning params when the model cannot be turned off ('none' degrades to omit)", async () => {
    const { provider } = makeOffCapableSetup()
    const model = makeModel({
      id: 'custom-claude::claude-fixed',
      providerId: 'custom-claude',
      apiModelId: 'claude-fixed',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
        selectableEfforts: ['low', 'medium', 'high']
      }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'none' },
      signal: undefined,
      provider,
      model
    })

    expect(result.options.providerOptions).toBeUndefined()
  })

  it.each([
    { providerId: 'opencode', runtimeProviderId: 'openai-compatible', adapterFamily: 'openai-compatible' },
    { providerId: 'openrouter', runtimeProviderId: 'openrouter', adapterFamily: 'openrouter' }
  ])('treats stale Auto as Default for mandatory-thinking GLM on $providerId', async (providerConfig) => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: providerConfig.runtimeProviderId, providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const endpointType = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const provider = makeProvider({
      id: providerConfig.providerId,
      defaultChatEndpoint: endpointType,
      endpointConfigs: { [endpointType]: { adapterFamily: providerConfig.adapterFamily } }
    })
    const model = makeModel({
      id: `${providerConfig.providerId}::glm-5.3-flash`,
      providerId: providerConfig.providerId,
      apiModelId: 'glm-5.3-flash',
      presetModelId: 'glm-5-3-flash',
      endpointTypes: [endpointType],
      capabilities: [MODEL_CAPABILITY.REASONING]
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'auto' },
      signal: undefined,
      provider,
      model
    })

    const providerOptions = result.options.providerOptions?.[result.sdkConfig.providerOptionsKey] ?? {}
    expect(providerOptions).not.toHaveProperty('reasoning')
    expect(providerOptions).not.toHaveProperty('reasoningEffort')
    expect(providerOptions).not.toHaveProperty('reasoning_effort')
  })

  it('omits thinking disable and converges stored effort for zhipu glm-5.4 even on stale toggle rows (#26415)', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'zhipu', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const endpointType = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const provider = makeProvider({
      id: 'zhipu',
      defaultChatEndpoint: endpointType,
      endpointConfigs: { [endpointType]: { adapterFamily: 'openai-compatible' } }
    })
    const staleCustomModel = makeModel({
      id: 'zhipu::glm-5.4',
      providerId: 'zhipu',
      apiModelId: 'glm-5.4',
      presetModelId: null,
      endpointTypes: [endpointType],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'toggle' }],
        selectableEfforts: ['none', 'auto']
      }
    })

    const noneResult = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'none' },
      signal: undefined,
      provider,
      model: staleCustomModel
    })
    const noneOptions = noneResult.options.providerOptions?.[noneResult.sdkConfig.providerOptionsKey] ?? {}
    expect(noneOptions).not.toHaveProperty('thinking')
    expect(noneOptions).not.toHaveProperty('reasoningEffort')

    const mediumResult = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'medium' },
      signal: undefined,
      provider,
      model: staleCustomModel
    })
    expect(mediumResult.options.providerOptions?.[mediumResult.sdkConfig.providerOptionsKey]).toMatchObject({
      thinking: { type: 'enabled' },
      reasoningEffort: 'high'
    })
  })

  it('carries the AiHubMix Gemini provider-options namespace from endpoint resolution into translation', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'aihubmix',
        providerSettings: {}
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'aihubmix',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'aihubmix' },
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'aihubmix' }
      }
    })
    const model = makeModel({
      id: 'aihubmix::gemini-2.5-flash',
      providerId: 'aihubmix',
      apiModelId: 'gemini-2.5-flash',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'toggle' }],
        selectableEfforts: ['none', 'auto']
      }
    })

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'none' },
      signal: undefined,
      provider,
      model
    })

    expect(result.sdkConfig.providerOptionsKey).toBe('google')
    // Gemini 2.5 speaks the budget dialect and hard-rejects `thinkingLevel`, so
    // turning reasoning off must send `thinkingBudget: 0`. This row is exactly
    // the shape that used to leak the Gemini 3 field: a catalog-backed custom
    // row (resolvable apiModelId, no presetModelId) on a gateway with no pin.
    expect(result.options.providerOptions?.google).toMatchObject({
      thinkingConfig: { includeThoughts: false, thinkingBudget: 0 }
    })
    expect(Object.keys(result.options.providerOptions ?? {})).toEqual(['google'])
  })

  it('leaves assistant-less requests without an explicit selection un-emitted (gateway regression guard)', async () => {
    const { provider, model } = makeOffCapableSetup()

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model
    })

    expect(result.options.providerOptions).toBeUndefined()
  })

  it('leaves reasoning un-emitted on assistant-less unregistered Chat Completions requests', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai-compatible', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'claude-gateway',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai-compatible' }
      }
    })
    const model = makeModel({
      id: 'claude-gateway::claude-sonnet-4-6',
      providerId: provider.id,
      apiModelId: 'claude-sonnet-4-6',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: { controls: [{ kind: 'toggle' }], selectableEfforts: ['none', 'auto'] }
    })
    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model
    })

    let body: Record<string, unknown> | undefined
    const sdkModel = createOpenAICompatible({
      name: provider.id,
      baseURL: 'https://gateway.test/v1',
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body))
        throw new Error('request captured')
      }
    }).chatModel('claude-sonnet-4-6')

    await expect(
      sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Summarize.' }] }],
        providerOptions: result.options.providerOptions
      })
    ).rejects.toThrow('request captured')
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(result.options.providerOptions).toBeUndefined()
  })

  it('serializes explicit off on assistant-less unregistered Chat Completions requests for Qwen3/vLLM', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai-compatible', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const provider = makeProvider({
      id: 'vllm-qwen3',
      defaultChatEndpoint: endpoint,
      endpointConfigs: {
        [endpoint]: { adapterFamily: 'openai-compatible', baseUrl: 'http://localhost:8000/v1' }
      }
    })
    const model = makeModel({
      id: 'vllm-qwen3::Qwen/Qwen3-32B',
      providerId: provider.id,
      apiModelId: 'Qwen/Qwen3-32B',
      endpointTypes: [endpoint],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'toggle' }, { kind: 'budget', min: 1024, max: 38912 }],
        selectableEfforts: ['none', 'auto']
      }
    })
    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'none' },
      signal: undefined,
      provider,
      model
    })
    expect(result.options.providerOptions).toEqual({ [provider.id]: { reasoningEffort: 'none' } })

    let body: Record<string, unknown> | undefined
    const sdkModel = createOpenAICompatible({
      name: provider.id,
      baseURL: 'http://localhost:8000/v1',
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body))
        throw new Error('request captured')
      }
    }).chatModel('Qwen/Qwen3-32B')

    await expect(
      sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Summarize.' }] }],
        providerOptions: result.options.providerOptions
      })
    ).rejects.toThrow('request captured')
    expect(body).toHaveProperty('reasoning_effort', 'none')
  })

  it('serializes explicit off on assistant-less DeepSeek Chat Completions requests', async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      return Response.json({
        id: 'test',
        created: 0,
        model: 'deepseek-flash',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'deepseek',
        providerSettings: { baseURL: 'https://api.deepseek.com/v1', apiKey: 'test-key', fetch }
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'deepseek',
      presetProviderId: 'deepseek',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          adapterFamily: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1'
        }
      }
    })
    const model = makeModel({
      id: 'deepseek::deepseek-flash',
      providerId: 'deepseek',
      apiModelId: 'deepseek-flash',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: { controls: [{ kind: 'toggle' }], selectableEfforts: ['none', 'auto'] }
    })

    const { sdkConfig, options } = await buildAgentParams({
      request: { conversation: CONVERSATION, reasoningEffort: 'none' },
      signal: undefined,
      provider,
      model
    })
    await aiCoreGenerateText<AppProviderSettingsMap>(sdkConfig.providerId, sdkConfig.providerSettings, {
      model: sdkConfig.modelId,
      prompt: 'hello',
      providerOptions: options.providerOptions
    })

    expect(requests).toHaveLength(1)
    expect(requests[0].body).toHaveProperty('thinking', { type: 'disabled' })
  })
})

/**
 * Custom rows carry no `presetModelId`, and `wireDialect` is a catalog fact that
 * is never persisted on the row — so the dialect has to be re-resolved through
 * `apiModelId` at request time. When that lookup is missing these rows silently
 * fall back to the newer wire and emit a field the vendor rejects outright
 * (Gemini 2.x `thinkingLevel`, Claude <=4.5 `thinking.type=adaptive`).
 */
describe('buildAgentParams native-dialect resolution for catalog-backed custom rows', () => {
  const buildFor = async (
    endpoint: (typeof ENDPOINT_TYPE)[keyof typeof ENDPOINT_TYPE],
    adapterFamily: string,
    apiModelId: string
  ) => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: adapterFamily, providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'my-gateway',
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { adapterFamily } }
    })
    // No presetModelId — the row a user gets by typing the id on a custom provider.
    const model = makeModel({
      id: `my-gateway::${apiModelId}`,
      providerId: 'my-gateway',
      apiModelId,
      maxOutputTokens: 32_000,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: { controls: [{ kind: 'budget', min: 1024, max: 8192 }], selectableEfforts: ['low', 'high'] }
    })
    const assistant = makeAssistant({ settings: { reasoning_effort: 'high' } })
    const result = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })
    return result.options.providerOptions ?? {}
  }

  it('keeps Claude 4.5 on the budget dialect', async () => {
    const options = await buildFor(ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'anthropic', 'claude-sonnet-4-5')
    const thinking = options.anthropic?.thinking as { type?: string; budgetTokens?: number } | undefined
    expect(thinking?.type).toBe('enabled')
    expect(thinking?.budgetTokens).toBeGreaterThan(0)
  })

  it('keeps Gemini 2.5 on the budget dialect', async () => {
    const options = await buildFor(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'google', 'gemini-2.5-flash')
    const config = options.google?.thinkingConfig as Record<string, unknown> | undefined
    expect(config).toHaveProperty('thinkingBudget')
    expect(config).not.toHaveProperty('thinkingLevel')
  })

  // Positive control: the fallback must not force every model onto budget.
  it('leaves Gemini 3 on the level dialect', async () => {
    const options = await buildFor(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'google', 'gemini-3-flash')
    const config = options.google?.thinkingConfig as Record<string, unknown> | undefined
    expect(config).toHaveProperty('thinkingLevel')
    expect(config).not.toHaveProperty('thinkingBudget')
  })

  it('keeps custom Gemini 4 rows on the level dialect despite stale budget metadata', async () => {
    const options = await buildFor(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'google', 'gemini-4-argon')
    expect(options.google?.thinkingConfig).toMatchObject({ thinkingLevel: 'high' })
    expect(options.google?.thinkingConfig).not.toHaveProperty('thinkingBudget')
  })

  it('leaves Claude 4.6+ on the adaptive dialect', async () => {
    const options = await buildFor(ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'anthropic', 'claude-opus-4-6')
    const thinking = options.anthropic?.thinking as { type?: string; budgetTokens?: number } | undefined
    expect(thinking?.type).toBe('adaptive')
    expect(thinking?.budgetTokens).toBeUndefined()
  })
})

describe('buildAgentParams Gemini 4 requests', () => {
  it.each([
    ['gemini-4-argon', 'low'],
    ['gemini-4-argon', 'medium'],
    ['gemini-4-argon', 'high'],
    ['gemini-4-argon', undefined],
    ['gemini-4-carbon', 'high'],
    ['gemini-4-hydrogen', 'low'],
    ['gemini-4-hydrogen', 'medium'],
    ['gemini-4-hydrogen', 'high'],
    ['gemini-4-hydrogen', 'xhigh'],
    ['gemini-4-hydrogen', undefined],
    ['gemini-helium', 'minimal'],
    ['gemini-helium', 'low'],
    ['gemini-helium', 'medium'],
    ['gemini-helium', 'high'],
    ['gemini-helium', undefined]
  ] as const)('serializes %s thinking=%s without sampling, budget, or explicit cache fields', async (id, effort) => {
    const isHelium = id === 'gemini-helium'
    const isHydrogen = id === 'gemini-4-hydrogen'
    const selectableEfforts = [
      ...(isHelium ? (['minimal'] as const) : []),
      ...(['low', 'medium', 'high'] as const),
      ...(isHydrogen ? (['xhigh'] as const) : [])
    ]
    const defaultEffort = isHelium || isHydrogen ? 'high' : 'medium'
    const maxOutputTokens = isHelium ? 65_536 : 131_072
    let body: Record<string, any> | undefined
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'google',
        providerSettings: {
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            body = JSON.parse(String(init?.body))
            throw new Error('request captured')
          }
        }
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'gemini',
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      endpointConfigs: { [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google' } }
    })
    const result = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          temperature: 0.7,
          topP: 0.9,
          topK: 40,
          maxOutputTokens,
          providerOptions: { google: { cachedContent: 'cachedContents/old' } }
        }
      },
      signal: undefined,
      provider,
      model: makeModel({
        id: `gemini::${id}`,
        providerId: 'gemini',
        apiModelId: id,
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: selectableEfforts, default: defaultEffort }],
          defaultEffort,
          selectableEfforts
        }
      }),
      assistant: makeAssistant({ settings: { reasoning_effort: effort } })
    })
    const sdkModel = createGoogleGenerativeAI({
      apiKey: 'test-key',
      baseURL: 'https://gemini.test/v1beta',
      fetch: result.sdkConfig.providerSettings.fetch
    })(id)
    await expect(
      sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        temperature: result.options.temperature,
        topP: result.options.topP,
        topK: result.options.topK,
        maxOutputTokens: result.options.maxOutputTokens,
        providerOptions: result.options.providerOptions
      })
    ).rejects.toThrow('request captured')
    expect(body?.generationConfig).toMatchObject({ maxOutputTokens })
    if (effort) expect(body?.generationConfig.thinkingConfig).toMatchObject({ thinkingLevel: effort })
    else expect(body?.generationConfig).not.toHaveProperty('thinkingConfig')
    for (const name of ['temperature', 'topP', 'topK']) expect(body?.generationConfig).not.toHaveProperty(name)
    expect(body?.generationConfig.thinkingConfig ?? {}).not.toHaveProperty('thinkingBudget')
    expect(body).not.toHaveProperty('cachedContent')
  })
})

describe('buildAgentParams Gemini 4 Helium alias', () => {
  it('keeps native tools with default Gen UI and serializes them beside function declarations', async () => {
    mockBuiltinPlugins()
    const preferences = new Map<string, unknown>([
      ['app.developer_mode.enabled', false],
      ['chat.gen_ui.enabled', true],
      ['chat.web_search.model_tools_preferred', true],
      ['chat.web_search.default_search_keywords_provider', null],
      ['chat.web_search.default_fetch_urls_provider', null],
      ['chat.web_search.provider_overrides', {}],
      ['chat.web_search.max_results', 5],
      ['chat.web_search.exclude_domains', []]
    ])
    preferenceGetMock.mockImplementation((key: string) => preferences.get(key) ?? null)
    const requests: Array<{ url: string; body: Record<string, any> }> = []
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'google',
        providerSettings: {
          apiKey: 'test-key',
          baseURL: 'https://gemini.test/v1beta',
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
            return Response.json({
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: 'ok' }] },
                  finishReason: 'STOP',
                  groundingMetadata: {
                    groundingChunks: [{ web: { uri: 'https://example.com/source', title: 'Example source' } }]
                  }
                }
              ]
            })
          }
        }
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const geminiProvider = makeProvider({
      id: 'gemini',
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      endpointConfigs: { [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google' } },
      serverTools: [
        { id: SERVER_TOOL.WEB_SEARCH, modelScope: 'model-dependent' },
        { id: SERVER_TOOL.URL_CONTEXT, modelScope: 'model-dependent' }
      ]
    })
    const aliasModel = makeModel({
      id: 'gemini::gemini-4-helium',
      providerId: 'gemini',
      apiModelId: 'gemini-4-helium',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING]
    })

    const lookupName = 'lookup_record'
    registry.register({
      name: lookupName,
      namespace: 'test',
      description: 'Look up a record',
      defer: 'never',
      tool: tool({
        description: 'Look up a record',
        inputSchema: z.object({ query: z.string() })
      })
    })
    try {
      const result = await buildAgentParams({
        request: { conversation: CONVERSATION },
        signal: undefined,
        provider: geminiProvider,
        model: aliasModel,
        assistant: makeAssistant({ settings: { enableWebSearch: true } })
      })

      expect(result.plugins.some((plugin) => plugin.name === 'webSearch')).toBe(true)
      expect(result.plugins.some((plugin) => plugin.name === 'urlContext')).toBe(true)
      expect(result.tools?.[lookupName]).toBeDefined()
      expect(result.tools?.web_search).toBeUndefined()
      expect(result.tools?.web_fetch).toBeUndefined()

      const generated = await aiCoreGenerateText<AppProviderSettingsMap>(
        result.sdkConfig.providerId,
        result.sdkConfig.providerSettings,
        {
          model: result.sdkConfig.modelId,
          prompt: 'Question',
          tools: result.tools,
          providerOptions: result.options.providerOptions
        },
        result.plugins
      )
      expect(generated.text).toBe('ok')
      expect(generated.sources).toEqual([
        expect.objectContaining({
          sourceType: 'url',
          url: 'https://example.com/source',
          title: 'Example source'
        })
      ])
    } finally {
      registry.deregister(lookupName)
    }

    expect(requests).toHaveLength(1)
    expect(requests[0].url).toContain('/models/gemini-4-helium:generateContent')
    expect(requests[0].body.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ googleSearch: expect.anything() }),
        expect.objectContaining({ urlContext: expect.anything() }),
        expect.objectContaining({
          functionDeclarations: expect.arrayContaining([expect.objectContaining({ name: lookupName })])
        })
      ])
    )
    expect(requests[0].body.toolConfig).toMatchObject({
      functionCallingConfig: { mode: 'VALIDATED' },
      includeServerSideToolInvocations: true
    })
  })
})

describe('buildAgentParams retained context', () => {
  const makeSetup = () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'custom-claude',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' }
      }
    })
    const model = makeModel({ id: 'custom-claude::claude-x', providerId: 'custom-claude', apiModelId: 'claude-x' })
    return { provider, model }
  }
  const fileMessage = {
    id: 'm1',
    role: 'user' as const,
    parts: [
      { type: 'text', text: 'see attachment' },
      {
        type: 'file',
        mediaType: 'text/plain',
        url: 'file:///tmp/log.txt',
        filename: 'log.txt',
        providerMetadata: { cherry: { fileEntryId: 'fe-1' } }
      }
    ]
  } as never

  it('prefers the request-carried retained context over scanning messages', async () => {
    const { provider, model } = makeSetup()
    const retainedContext = {
      fileAttachments: [{ fileEntryId: 'fe-raw', handle: 'folded.txt', displayName: 'folded.txt' }],
      persistedOutputPaths: new Set(['/blobs/fe-blob.txt'])
    }

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, messages: [fileMessage], retainedContext },
      signal: undefined,
      provider,
      model
    })

    // Served messages carry fe-1, but the raw-path retained context wins.
    expect(result.fileAttachments).toEqual(retainedContext.fileAttachments)
    expect((result.options.context as RequestContext | undefined)?.persistedOutputPaths).toEqual(
      new Set(['/blobs/fe-blob.txt'])
    )
  })

  it('clones the allow-list Set so mid-turn appends never reach the shared retained context', async () => {
    const { provider, model } = makeSetup()
    const retainedContext = {
      fileAttachments: [],
      persistedOutputPaths: new Set(['/blobs/fe-blob.txt'])
    }

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, retainedContext },
      signal: undefined,
      provider,
      model
    })

    const served = (result.options.context as RequestContext | undefined)?.persistedOutputPaths

    served?.add('/blobs/new-mid-turn.txt')
    expect(retainedContext.persistedOutputPaths.has('/blobs/new-mid-turn.txt')).toBe(false)
  })

  it('falls back to scanning served messages when no retained context rides the request', async () => {
    const { provider, model } = makeSetup()

    const result = await buildAgentParams({
      request: { conversation: CONVERSATION, messages: [fileMessage] },
      signal: undefined,
      provider,
      model
    })

    expect(result.fileAttachments).toEqual([{ fileEntryId: 'fe-1', handle: 'log.txt', displayName: 'log.txt' }])
    expect((result.options.context as RequestContext | undefined)?.persistedOutputPaths?.size).toBe(0)
  })
})

describe('buildAgentParams — caller-owned context', () => {
  it.each([undefined, '', 'Explicit client instructions'])(
    'preserves client system turns with instructions %s',
    async (instructions) => {
      resolveProviderAiSdkConfigMock.mockResolvedValue({
        config: { providerId: 'openai', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      const provider = makeProvider({
        presetProviderId: 'openai',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'openai' } }
      })
      const model = makeModel({
        apiModelId: 'gpt-5',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      })
      const clientTools = {
        tool_search: { description: 'Client-owned lookup', inputSchema: z.object({ query: z.string() }) }
      }
      const built = await buildAgentParams({
        request: {
          conversation: CONVERSATION,
          contextOwner: 'caller',
          callOverrides: {
            tools: clientTools,
            providerOptions: instructions === undefined ? undefined : { openai: { instructions } }
          }
        },
        signal: undefined,
        provider,
        model
      })
      let body: unknown
      await aiCoreGenerateText<AppProviderSettingsMap>(
        built.sdkConfig.providerId,
        {
          ...built.sdkConfig.providerSettings,
          apiKey: 'fixture',
          fetch: async (_url, init) => {
            body = JSON.parse(String(init?.body))
            return Response.json({
              id: 'response',
              created_at: 0,
              model: 'gpt-5',
              output: [],
              usage: { input_tokens: 1, output_tokens: 0 }
            })
          }
        },
        {
          model: built.sdkConfig.modelId,
          system: built.system,
          messages: [
            { role: 'system', content: '<available_skills>actual-skill</available_skills>' },
            { role: 'user', content: 'First question' },
            { role: 'assistant', content: 'First answer' },
            { role: 'system', content: 'Updated client instructions' },
            { role: 'user', content: 'Which skills?' }
          ],
          tools: built.tools,
          providerOptions: built.options.providerOptions
        },
        built.plugins
      )
      const wire = z
        .object({
          instructions: z.string().optional(),
          input: z.array(z.object({ role: z.string(), content: z.unknown() })),
          tools: z.array(z.object({ name: z.string(), strict: z.boolean() }))
        })
        .parse(body)
      expect(wire.instructions).toBe(instructions)
      expect(wire.input.map((item) => item.role)).toEqual(['developer', 'user', 'assistant', 'developer', 'user'])
      expect(wire.input[0].content).toBe('<available_skills>actual-skill</available_skills>')
      expect(wire.input[3].content).toBe('Updated client instructions')
      expect(wire.tools).toEqual([{ name: 'tool_search', strict: false }])
    }
  )
})

describe('buildAgentParams — Responses instructions delivery', () => {
  it('lands the system prompt on the namespace the resolved responses model reads', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'openai', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'relay',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'openai', baseUrl: 'https://relay.example/v1' }
      }
    })
    const model = makeModel({ id: 'relay::gpt-5', providerId: 'relay', apiModelId: 'gpt-5' })
    const assistant = makeAssistant({ prompt: 'YOU-ARE-REPRO-BOT' })

    const { options, sdkConfig, system } = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(system).toContain('YOU-ARE-REPRO-BOT')
    expect(options.providerOptions?.[sdkConfig.providerOptionsKey]).toMatchObject({
      instructions: system,
      systemMessageMode: 'remove'
    })
  })

  const reasoningDefaults = { store: false, include: ['reasoning.encrypted_content'] }
  const developerInput = { role: 'developer', content: 'STABLE' }
  const firstUserInput = { role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }
  const firstTurn: ModelMessage[] = [{ role: 'user', content: 'Hi' }]
  const secondTurn: ModelMessage[] = [
    ...firstTurn,
    { role: 'assistant', content: 'Hello' },
    { role: 'user', content: 'Next' }
  ]
  const callerTurns: ModelMessage[] = [
    { role: 'system', content: 'First client directive' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello' },
    { role: 'system', content: 'Second client directive' },
    { role: 'user', content: 'Next' }
  ]

  const sendPrompt = async ({
    modelId = 'gpt-6.2-sol',
    providerId = 'openai',
    providerOverrides,
    request = {},
    messages = firstTurn,
    assistantPrompt = 'STABLE',
    customParameters
  }: {
    modelId?: string
    providerId?: 'openai' | 'azure-responses' | 'open-responses' | 'openai-chat'
    providerOverrides?: Partial<ReturnType<typeof makeProvider>>
    request?: Partial<AiChatRequest> & { system?: string }
    messages?: ModelMessage[]
    assistantPrompt?: string
    customParameters?: Model['customParameters']
  } = {}) => {
    const endpointType =
      providerId === 'openai-chat' ? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS : ENDPOINT_TYPE.OPENAI_RESPONSES
    const adapterFamily = {
      openai: 'openai',
      'azure-responses': 'azure',
      'open-responses': 'open-responses',
      'openai-chat': 'openai'
    } as const
    const presetProviderId =
      providerId === 'azure-responses' ? 'azure-openai' : providerId === 'open-responses' ? undefined : 'openai'
    let rawBody = ''
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      rawBody = String(init?.body)
      return Response.json(
        providerId === 'openai-chat'
          ? { choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] }
          : {
              id: 'response',
              created_at: 0,
              model: modelId,
              output: [],
              usage: { input_tokens: 2048, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 10 }
            }
      )
    }
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId, providerSettings: { fetch } },
      credentialReceipt: { attribution: 'unknown' }
    })
    const built = await buildAgentParams({
      request: { conversation: CONVERSATION, ...request },
      signal: undefined,
      provider: makeProvider({
        presetProviderId,
        defaultChatEndpoint: endpointType,
        endpointConfigs: { [endpointType]: { adapterFamily: adapterFamily[providerId] } },
        ...providerOverrides
      }),
      model: makeModel({ apiModelId: modelId, customParameters }),
      assistant: makeAssistant({ prompt: assistantPrompt })
    })
    const settings = { apiKey: 'fixture', fetch: built.sdkConfig.providerSettings.fetch }
    const models = {
      openai: () => createOpenAI(settings).responses(built.sdkConfig.modelId),
      'azure-responses': () =>
        createAzure({ ...settings, baseURL: 'https://example.openai.azure.com/openai' }).responses(
          built.sdkConfig.modelId
        ),
      'open-responses': () =>
        createOpenResponses({ ...settings, name: 'openai', url: 'https://example.test/v1/responses' })(
          built.sdkConfig.modelId
        ),
      'openai-chat': () => createOpenAI(settings).chat(built.sdkConfig.modelId)
    }
    const result = await generateText({
      model: models[providerId](),
      system: built.system,
      messages,
      providerOptions: built.options.providerOptions,
      tools: built.tools,
      maxRetries: built.options.maxRetries
    })
    return { rawBody, result, providerOptions: built.options.providerOptions }
  }

  it('keeps the GPT-6.2 developer prefix stable across two turns', async () => {
    const first = await sendPrompt()
    const second = await sendPrompt({ messages: secondTurn })
    const firstBody = JSON.parse(first.rawBody)
    const secondBody = JSON.parse(second.rawBody)

    expect
      .soft(firstBody)
      .toEqual({ model: 'gpt-6.2-sol', input: [developerInput, firstUserInput], ...reasoningDefaults })
    expect.soft(secondBody).toEqual({
      model: 'gpt-6.2-sol',
      ...reasoningDefaults,
      input: [
        developerInput,
        firstUserInput,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello' }], status: 'completed' },
        { role: 'user', content: [{ type: 'input_text', text: 'Next' }] }
      ]
    })
    expect(secondBody.input[0]).toEqual(firstBody.input[0])
    expect(first.rawBody.match(/STABLE/g)).toHaveLength(1)
    expect(second.rawBody.match(/STABLE/g)).toHaveLength(1)
    expect(first.result.usage.inputTokenDetails.cacheReadTokens).toBe(1024)
    expect(second.result.usage.inputTokenDetails.cacheReadTokens).toBe(1024)
  })

  it.each([
    ['gpt-6.3-astra', 'gpt-6.2-sol'],
    ['gpt-6-astra', 'gpt-6.2-sol'],
    ['gpt-6.2-sol', 'gpt-6-astra']
  ])('preserves model prompts and tool-free text on %s → %s retry', async (primaryId, fallbackId) => {
    const provider = makeProvider({
      id: 'openai',
      presetProviderId: 'openai',
      isEnabled: true,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'openai' } }
    })
    const [primary, fallback] = [primaryId, fallbackId].map((apiModelId) =>
      makeModel({
        id: `openai::${apiModelId.replace('.', '-')}`,
        providerId: 'openai',
        name: apiModelId.includes('astra') ? 'GPT-6 Astra' : 'GPT-6.2 Sol',
        apiModelId,
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      })
    )
    const rawBodies: string[] = []
    for (const model of [primary, fallback]) {
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        rawBodies.push(String(init?.body))
        if (model === primary) {
          return Response.json({ error: { message: 'primary unavailable' } }, { status: 400 })
        }
        return Response.json({
          id: 'response',
          created_at: 0,
          model: model.apiModelId,
          output: [],
          usage: { input_tokens: 2048, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 10 }
        })
      }
      resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
        config: { providerId: 'openai', providerSettings: { apiKey: 'fixture', fetch } },
        credentialReceipt: { attribution: 'auth', method: 'api-key' }
      })
    }
    const request = { conversation: CONVERSATION }
    const assistant = makeAssistant({ prompt: 'You are {{model_name}}.' })
    const built = await buildAgentParams({ request, assistant, provider, model: primary, signal: undefined })
    const { providerId, providerSettings, modelId } = built.sdkConfig
    const primaryResolved = await resolveLanguageModel<AppProviderSettingsMap>(
      providerId,
      providerSettings,
      modelId,
      built.plugins
    )
    const retryPolicy = {
      enabled: true,
      maxAttempts: 1,
      backoffEnabled: false,
      fallbackModelIds: [createUniqueModelId(provider.id, fallback.id)]
    }
    const providerLookup = vi.spyOn(providerService, 'getByProviderId').mockReturnValue(provider)
    const modelLookup = vi.spyOn(modelService, 'getByKey').mockReturnValue(fallback)
    try {
      const fallbacks = buildFallbackModels({
        request,
        assistant,
        signal: undefined,
        retryPolicy,
        primaryHasTools: false,
        primaryUniqueModelId: createUniqueModelId(provider.id, primary.id),
        requiredNativeFileSupport: { image: false, pdf: false, audio: false, video: false },
        extraFeatures: [],
        createUsagePlugin: () => ({ name: 'test-usage' })
      })
      const wrapModel = createRetryableWrap({ fallbacks, retryPolicy })!
      const result =
        primaryId === 'gpt-6.3-astra'
          ? await (
              await createAgent<AppProviderSettingsMap>({
                providerId,
                providerSettings,
                modelId,
                plugins: built.plugins,
                wrapModel,
                agentSettings: {
                  instructions: built.system,
                  providerOptions: built.options.providerOptions,
                  maxRetries: 0
                }
              })
            ).generate({ messages: firstTurn })
          : await generateText({
              model: wrapModel(primaryResolved),
              system: built.system,
              messages: firstTurn,
              providerOptions: built.options.providerOptions,
              maxRetries: 0
            })

      expect(rawBodies).toHaveLength(2)
      const primaryBody = JSON.parse(rawBodies[0])
      if (primaryId === 'gpt-6.3-astra') {
        expect(primaryBody.tools ?? []).toEqual([])
        expect(JSON.parse(rawBodies[1]).tools ?? []).toEqual([])
        expect(JSON.parse(rawBodies[1]).model).toBe('gpt-6.2-sol')
        expect(rawBodies[0]).toContain('You are GPT-6 Astra.')
        expect(rawBodies[1]).toContain('You are GPT-6.2 Sol.')
        return
      }
      const solInput = { role: 'developer', content: 'You are GPT-6.2 Sol.' }
      if (fallbackId === 'gpt-6.2-sol') {
        expect(primaryBody.instructions).toBe('You are GPT-6 Astra.')
        expect(primaryBody.input).toEqual([firstUserInput])
        const fallbackBody = JSON.parse(rawBodies[1])
        expect('instructions' in fallbackBody).toBe(false)
        expect(fallbackBody).toEqual({
          model: 'gpt-6.2-sol',
          input: [solInput, firstUserInput],
          ...reasoningDefaults
        })
        expect(result.usage.inputTokenDetails.cacheReadTokens).toBe(1024)
      } else {
        expect(primaryBody.input[0]).toEqual(solInput)
        expect('instructions' in primaryBody).toBe(false)
        expect(rawBodies[1]).toBe(
          '{"model":"gpt-6-astra","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"You are GPT-6 Astra.","include":["reasoning.encrypted_content"]}'
        )
      }
    } finally {
      providerLookup.mockRestore()
      modelLookup.mockRestore()
    }
  })

  it('omits null GPT-6.2 instructions from custom OpenAI JSON on the wire', async () => {
    const { rawBody } = await sendPrompt({
      customParameters: [{ name: 'openai', type: 'json', value: '{"instructions":null}' }]
    })

    expect(rawBody).not.toContain('"instructions"')
    expect(JSON.parse(rawBody)).toEqual({
      model: 'gpt-6.2-sol',
      input: [developerInput, firstUserInput],
      ...reasoningDefaults
    })
  })

  it.each([undefined, false])('sends a prefixed GPT-6.2 ID with forceReasoning %s', async (forceReasoning) => {
    const modelId = 'openai/gpt-6.2-sol'
    const { rawBody } = await sendPrompt({
      modelId,
      request: {
        callOverrides: forceReasoning === undefined ? undefined : { providerOptions: { openai: { forceReasoning } } }
      }
    })

    expect(JSON.parse(rawBody)).toEqual({ model: modelId, input: [developerInput, firstUserInput], store: false })
  })

  it('sends a developer message through Azure Responses', async () => {
    const { rawBody, providerOptions, result } = await sendPrompt({ providerId: 'azure-responses' })

    expect
      .soft(JSON.parse(rawBody))
      .toEqual({ model: 'gpt-6.2-sol', input: [developerInput, firstUserInput], ...reasoningDefaults })
    expect(providerOptions?.openai?.systemMessageMode).toBe('developer')
    expect(result.usage.inputTokenDetails.cacheReadTokens).toBe(1024)
  })

  it('preserves the caller cache key on the GPT-6.2 wire', async () => {
    const { rawBody } = await sendPrompt({
      request: { callOverrides: { providerOptions: { openai: { promptCacheKey: 'caller-key' } } } }
    })

    expect(JSON.parse(rawBody)).toEqual({
      model: 'gpt-6.2-sol',
      ...reasoningDefaults,
      input: [developerInput, firstUserInput],
      prompt_cache_key: 'caller-key'
    })
  })

  it('keeps the GPT-6.2 system prompt when an override sets systemMessageMode to remove', async () => {
    const { rawBody } = await sendPrompt({
      request: { callOverrides: { providerOptions: { openai: { systemMessageMode: 'remove' } } } }
    })

    expect(JSON.parse(rawBody)).toEqual({
      model: 'gpt-6.2-sol',
      input: [developerInput, firstUserInput],
      ...reasoningDefaults
    })
  })

  it.each([
    [
      'gpt-6-astra',
      '{"model":"gpt-6-astra","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"STABLE","include":["reasoning.encrypted_content"]}'
    ],
    [
      'gpt-6-2026-09-01',
      '{"model":"gpt-6-2026-09-01","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"STABLE","include":["reasoning.encrypted_content"]}'
    ],
    [
      'gpt-5',
      '{"model":"gpt-5","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"STABLE","include":["reasoning.encrypted_content"]}'
    ]
  ])('keeps the %s Responses body byte-for-byte', async (modelId, baselineRawBody) => {
    const { rawBody } = await sendPrompt({ modelId })

    expect(rawBody).toBe(baselineRawBody)
  })

  it('keeps the utility Responses body byte-for-byte', async () => {
    const { rawBody } = await sendPrompt({ request: { utilityTask: true } })

    expect(rawBody).toBe(
      '{"model":"gpt-6.2-sol","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"STABLE","include":["reasoning.encrypted_content"]}'
    )
  })

  it('keeps the Open Responses adapter body and options byte-for-byte', async () => {
    const { rawBody, providerOptions } = await sendPrompt({ providerId: 'open-responses' })

    expect(rawBody).toBe(
      '{"model":"gpt-6.2-sol","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"Hi"}]}],"instructions":"STABLE"}'
    )
    expect(JSON.stringify(providerOptions?.openai)).toBe('{"instructions":"STABLE","systemMessageMode":"remove"}')
  })

  it.each([
    [
      'USER-SET',
      '{"model":"gpt-6.2-sol","input":[{"role":"developer","content":"STABLE"},{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"USER-SET","include":["reasoning.encrypted_content"]}'
    ],
    [
      '',
      '{"model":"gpt-6.2-sol","input":[{"role":"developer","content":"STABLE"},{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"","include":["reasoning.encrypted_content"]}'
    ]
  ])('keeps the Responses body with explicit instructions %j byte-for-byte', async (instructions, baselineRawBody) => {
    const { rawBody } = await sendPrompt({
      request: { callOverrides: { providerOptions: { openai: { instructions } } } }
    })

    expect(rawBody).toBe(baselineRawBody)
  })

  it('keeps the Responses body with an empty system prompt byte-for-byte', async () => {
    const { rawBody, providerOptions } = await sendPrompt({ request: { system: '' } })

    expect(rawBody).toBe(
      '{"model":"gpt-6.2-sol","input":[{"role":"developer","content":""},{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"include":["reasoning.encrypted_content"]}'
    )
    expect(providerOptions).toEqual({ openai: { store: false } })
  })

  it('keeps the Responses body with no system prompt byte-for-byte', async () => {
    const { rawBody, providerOptions } = await sendPrompt({ assistantPrompt: '' })

    expect(rawBody).toBe(
      '{"model":"gpt-6.2-sol","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"include":["reasoning.encrypted_content"]}'
    )
    expect(providerOptions).toEqual({ openai: { store: false } })
  })

  it('keeps the Chat Completions body byte-for-byte', async () => {
    const { rawBody, providerOptions } = await sendPrompt({ providerId: 'openai-chat' })

    expect(rawBody).toBe(
      '{"model":"gpt-6.2-sol","store":false,"messages":[{"role":"developer","content":"STABLE"},{"role":"user","content":"Hi"}]}'
    )
    expect(providerOptions).toEqual({ openai: { store: false } })
  })

  it('uses system role on OpenAI Chat Completions when a custom provider leaves developerRole off or sets it false', async () => {
    const defaultCustom = await sendPrompt({
      providerId: 'openai-chat',
      providerOverrides: { presetProviderId: undefined }
    })
    expect(JSON.parse(defaultCustom.rawBody).messages[0]).toEqual({ role: 'system', content: 'STABLE' })

    const explicitFalse = await sendPrompt({
      providerId: 'openai-chat',
      providerOverrides: {
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai', dialect: { developerRole: false } }
        }
      }
    })
    expect(JSON.parse(explicitFalse.rawBody).messages[0]).toEqual({ role: 'system', content: 'STABLE' })

    const enabledCustom = await sendPrompt({
      providerId: 'openai-chat',
      providerOverrides: {
        presetProviderId: undefined,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai', dialect: { developerRole: true } }
        }
      }
    })
    expect(JSON.parse(enabledCustom.rawBody).messages[0]).toEqual({ role: 'developer', content: 'STABLE' })
  })

  it('avoids developer role on Responses when dialect.developerRole is disabled (chat and caller-owned)', async () => {
    const chatCustom = await sendPrompt({
      providerId: 'openai',
      providerOverrides: { presetProviderId: undefined }
    })
    const chatBody = JSON.parse(chatCustom.rawBody)
    expect(chatBody.instructions).toBe('STABLE')
    expect(chatBody.input).toEqual([firstUserInput])

    const callerCustom = await sendPrompt({
      providerId: 'openai',
      providerOverrides: { presetProviderId: undefined },
      request: { contextOwner: 'caller' },
      messages: callerTurns
    })
    const callerBody = JSON.parse(callerCustom.rawBody)
    expect(callerBody.input.map((item: { role?: string }) => item.role)).toEqual([
      'system',
      'user',
      'assistant',
      'system',
      'user'
    ])
  })

  it.each([
    [undefined, ''],
    ['', ',"instructions":""'],
    ['USER-SET', ',"instructions":"USER-SET"']
  ])(
    'keeps the caller-owned Responses body with instructions %j byte-for-byte',
    async (instructions, baselineField) => {
      const { rawBody } = await sendPrompt({
        request: {
          contextOwner: 'caller',
          callOverrides: instructions === undefined ? undefined : { providerOptions: { openai: { instructions } } }
        },
        messages: callerTurns
      })

      const baselineRawBody =
        '{"model":"gpt-6.2-sol","input":[{"role":"developer","content":"First client directive"},{"role":"user","content":[{"type":"input_text","text":"Hi"}]},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello"}],"status":"completed"},{"role":"developer","content":"Second client directive"},{"role":"user","content":[{"type":"input_text","text":"Next"}]}],"store":false' +
        baselineField +
        ',"include":["reasoning.encrypted_content"]}'
      expect(rawBody).toBe(baselineRawBody)
    }
  )

  it.each([
    [
      'gpt-6.2-sol',
      '{"model":"gpt-6.2-sol","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"STABLE","include":["reasoning.encrypted_content"],"reasoning":{"summary":"auto"}}'
    ],
    [
      'gpt-6.2-astra',
      '{"model":"gpt-6.2-astra","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"STABLE","include":["reasoning.encrypted_content"],"reasoning":{"summary":"auto"}}'
    ],
    [
      'gpt-6-astra',
      '{"model":"gpt-6-astra","input":[{"role":"user","content":[{"type":"input_text","text":"Hi"}]}],"store":false,"instructions":"STABLE","include":["reasoning.encrypted_content"],"reasoning":{"summary":"auto"}}'
    ]
  ])('keeps the signed-in OpenAI Codex %s Responses body byte-for-byte', async (apiModelId, baselineRawBody) => {
    const { resolveProviderAiSdkConfig: actualResolveProviderAiSdkConfig } =
      await vi.importActual<typeof ProviderConfigModule>('../../../../provider/config')

    const codexPreset = providerRegistryService.getProviderPreset(OPENAI_CODEX_PROVIDER_ID, [
      'endpointConfigs',
      'models'
    ])
    const model = codexPreset.models?.find((entry) => entry.apiModelId === apiModelId)
    expect(model).toBeDefined()
    resolveProviderAiSdkConfigMock.mockImplementationOnce(actualResolveProviderAiSdkConfig)

    const provider = makeProvider({
      id: OPENAI_CODEX_PROVIDER_ID,
      presetProviderId: OPENAI_CODEX_PROVIDER_ID,
      authType: 'oauth',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: codexPreset.endpointConfigs ?? undefined
    })

    let capturedUrl = ''
    let capturedRawBody = ''
    let capturedHeaders = new Headers()
    oauthAuthenticatedFetchMock.mockImplementationOnce(async (_providerId, buildRequest) => {
      const builtRequest = buildRequest({ accessToken: 'codex-token', accountId: 'acct-1' })
      capturedUrl = String(builtRequest.input)
      capturedRawBody = String(builtRequest.init?.body)
      capturedHeaders = new Headers(builtRequest.init?.headers)
      return Response.json({
        id: 'response',
        created_at: 0,
        model: apiModelId,
        output: [],
        usage: { input_tokens: 100, output_tokens: 10 }
      })
    })

    const built = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model: model!,
      assistant: makeAssistant({ prompt: 'STABLE' })
    })
    const resolvedModel = await resolveLanguageModel<AppProviderSettingsMap>(
      built.sdkConfig.providerId,
      built.sdkConfig.providerSettings,
      built.sdkConfig.modelId,
      built.plugins
    )
    await generateText({
      model: resolvedModel,
      system: built.system,
      messages: firstTurn,
      providerOptions: built.options.providerOptions,
      tools: built.tools,
      maxRetries: built.options.maxRetries
    })

    expect(built.sdkConfig.providerId).toBe('openai')
    expect(built.sdkConfig.modelId).toBe(apiModelId)
    expect(built.credentialReceipt).toEqual({ attribution: 'auth', method: 'oauth' })
    expect(oauthAuthenticatedFetchMock).toHaveBeenCalledTimes(1)
    expect(oauthAuthenticatedFetchMock.mock.calls[0]?.[0]).toBe(OPENAI_CODEX_PROVIDER_ID)
    expect(capturedUrl).toBe('https://chatgpt.com/backend-api/codex/responses')
    expect(capturedHeaders.get('Authorization')).toBe('Bearer codex-token')
    expect(capturedHeaders.get('chatgpt-account-id')).toBe('acct-1')
    expect(capturedRawBody).toBe(baselineRawBody)
    expect(built.options.providerOptions?.openai).toMatchObject({
      instructions: 'STABLE',
      systemMessageMode: 'remove'
    })
  })
})

/**
 * Covers the first-class per-request override merge that replaced the old
 * `createGatewayOverrideFeature` plugin: assistant-less precedence, capability
 * gating via `filterStandardParams`, and per-provider providerOptions merging.
 */
describe('applyCallOverrides', () => {
  const base = () => ({
    standardParams: {} as Partial<Record<string, unknown>>,
    providerOptions: {} as ProviderOptions
  })

  it('applies sampling overrides at highest precedence', () => {
    const overrides: CallOverrides = { temperature: 0.9, topP: 0.5, maxOutputTokens: 100, stopSequences: ['STOP'] }
    const result = applyCallOverrides(
      { standardParams: { temperature: 0.2 }, providerOptions: {} },
      overrides,
      makeModel()
    )
    expect(result.standardParams).toMatchObject({
      temperature: 0.9,
      topP: 0.5,
      maxOutputTokens: 100,
      stopSequences: ['STOP']
    })
  })

  it('drops topK overrides for Gemini 3.x', () => {
    const result = applyCallOverrides(base(), { topK: 40 }, makeModel({ id: 'gemini::gemini-3-pro' }))
    expect(result.standardParams).not.toHaveProperty('topK')
  })

  it('keeps topK for models that support it', () => {
    const result = applyCallOverrides(base(), { topK: 40 }, makeModel({ id: 'openai::gpt-4o' }))
    expect(result.standardParams.topK).toBe(40)
  })

  it('merges providerOptions per provider without clobbering other providers', () => {
    const result = applyCallOverrides(
      { standardParams: {}, providerOptions: { openai: { reasoningEffort: 'low' } } },
      { providerOptions: { anthropic: { thinking: { type: 'enabled' } } } },
      makeModel()
    )
    expect(result.providerOptions).toMatchObject({
      openai: { reasoningEffort: 'low' },
      anthropic: { thinking: { type: 'enabled' } }
    })
  })

  it('shallow-merges keys within the same provider (override wins)', () => {
    const result = applyCallOverrides(
      { standardParams: {}, providerOptions: { anthropic: { existing: 1, shared: 'base' } } },
      { providerOptions: { anthropic: { shared: 'override', added: 2 } } },
      makeModel()
    )
    expect(result.providerOptions.anthropic).toEqual({ existing: 1, shared: 'override', added: 2 })
  })
})

describe('applyResponsesInstructions', () => {
  const optionsWith = (providerOptions?: ProviderOptions): AgentOptions => ({
    maxRetries: 0,
    ...(providerOptions && { providerOptions })
  })

  it('mirrors the system prompt into instructions and drops the duplicate system input message', () => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'YOU-ARE-REPRO-BOT', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    // Without `systemMessageMode: 'remove'` @ai-sdk/openai keeps the system input
    // message alongside `instructions` and the prompt ships twice.
    expect(options.providerOptions?.openai).toEqual({
      instructions: 'YOU-ARE-REPRO-BOT',
      systemMessageMode: 'remove'
    })
  })

  it('writes to the namespace the model reads, not a hardcoded openai one', () => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'my-relay')
    expect(options.providerOptions?.['my-relay']?.instructions).toBe('SYS')
    expect(options.providerOptions?.openai).toBeUndefined()
  })

  it('merges into an existing providerOptions block without clobbering siblings', () => {
    const options = optionsWith({ openai: { reasoningEffort: 'low' } })
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    expect(options.providerOptions?.openai).toMatchObject({ reasoningEffort: 'low', instructions: 'SYS' })
  })

  it('leaves an instructions value the user already set completely alone', () => {
    const options = optionsWith({ openai: { instructions: 'USER-SET' } })
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    // Their prompt is authoritative — including which messages reach the model.
    expect(options.providerOptions?.openai).toEqual({ instructions: 'USER-SET' })
  })

  it('does nothing for non-Responses endpoints (Chat Completions)', () => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'openai')
    expect(options.providerOptions).toBeUndefined()
  })

  it('does nothing when the endpoint is undefined', () => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'SYS', undefined, 'openai')
    expect(options.providerOptions).toBeUndefined()
  })

  it('does nothing when there is no system prompt', () => {
    const options = optionsWith()
    applyResponsesInstructions(options, undefined, ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    expect(options.providerOptions).toBeUndefined()
  })

  const target = { providerId: 'openai', modelId: 'gpt-6.2-sol' }
  const developerOptions = { systemMessageMode: 'developer' }
  const legacyOptions = { instructions: 'SYS', systemMessageMode: 'remove' }

  it.each([
    'gpt-6.2',
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.2-terra',
    'gpt-6.2-sol-2026-11-15',
    'gpt-6.2.1-sol',
    'gpt-6-2',
    'gpt-6-2-sol',
    'gpt-6-10-sol',
    'gpt-6.10-sol',
    'gpt-6.3-sol',
    'gpt-7',
    'gpt-7-sol',
    'gpt-7-2026-09-01',
    'gpt-10-sol',
    'openai/gpt-6.2-sol',
    'org/openai/gpt-6.2-astra',
    'GPT-6.2-SOL',
    'OpenAI/GPT-6-2-Sol'
  ])('delivers instructions as a developer message for %j', (modelId) => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', { ...target, modelId })
    expect(options.providerOptions?.openai).toEqual(developerOptions)
  })

  it.each([
    'gpt-6',
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6.0-sol',
    'gpt-6-0-sol',
    'gpt-6.1',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6-1-sol',
    'gpt-6-2026-09-01',
    'openai/gpt-6-2026-09-01',
    'gpt-6.1-sol-2026-09-01',
    'gpt-6-20b',
    'gpt-6-100-sol',
    'gpt-6.2b',
    'gpt-7b',
    'gpt-7.2b',
    'gpt-5.6-sol',
    'gpt-5',
    'gpt-4o',
    'o3',
    'deepseek-reasoner',
    'claude-sonnet-4-6',
    'my-gpt-6.2-sol',
    'openai/my-gpt-6.2-sol',
    'gpt-6.2-sol/',
    ''
  ])('delivers top-level instructions for %j', (modelId) => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', { ...target, modelId })
    expect(options.providerOptions?.openai).toEqual(legacyOptions)
  })

  it.each([
    ['openai', developerOptions],
    ['azure-responses', developerOptions],
    ['cherryin', developerOptions],
    ['newapi', developerOptions],
    ['aihubmix', developerOptions],
    ['open-responses', legacyOptions],
    ['xai-responses', legacyOptions],
    ['dmxapi', legacyOptions],
    ['gateway', legacyOptions],
    ['openai-chat', legacyOptions],
    ['azure', legacyOptions],
    ['openai-compatible', legacyOptions]
  ])('uses the expected GPT-6.2 instructions delivery for %s', (providerId, expected) => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', { ...target, providerId })
    expect(options.providerOptions?.openai).toEqual(expected)
  })

  it.each([
    [OPENAI_CODEX_PROVIDER_ID, legacyOptions],
    ['openai', developerOptions]
  ])('uses the expected GPT-6.2 instructions delivery for actualProviderId %s', (actualProviderId, expected) => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', {
      ...target,
      actualProviderId
    })
    expect(options.providerOptions?.openai).toEqual(expected)
  })

  it('delivers top-level instructions for GPT-6.2 utility tasks', () => {
    const options = optionsWith()
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', {
      ...target,
      utilityTask: true
    })
    expect(options.providerOptions?.openai).toEqual(legacyOptions)
  })

  it.each(['USER-SET', ''])('preserves explicit GPT-6.2 instructions %j', (instructions) => {
    const options = optionsWith({ openai: { instructions } })
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', target)
    expect(options.providerOptions?.openai).toEqual({ instructions })
  })

  it('overrides the GPT-6.2 system message mode when instructions are absent', () => {
    const options = optionsWith({ openai: { systemMessageMode: 'remove' } })
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', target)
    expect(options.providerOptions?.openai).toEqual(developerOptions)
  })

  it('removes null GPT-6.2 instructions from the provider namespace', () => {
    const options = optionsWith({ openai: { instructions: null } })
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', target)
    expect(options.providerOptions?.openai).toEqual({ systemMessageMode: 'developer' })
    expect(Object.hasOwn(options.providerOptions?.openai ?? {}, 'instructions')).toBe(false)
  })

  it('preserves sibling options while setting the GPT-6.2 system message mode', () => {
    const options = optionsWith({ openai: { reasoningEffort: 'low', promptCacheKey: 'user-key' } })
    applyResponsesInstructions(options, 'SYS', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', target)
    expect(options.providerOptions?.openai).toEqual({
      reasoningEffort: 'low',
      promptCacheKey: 'user-key',
      systemMessageMode: 'developer'
    })
  })
})

describe('resolveToolCallLimit', () => {
  it('uses the configured assistant limit', () => {
    expect(resolveToolCallLimit(makeAssistant({ settings: { maxToolCalls: 7 } }))).toBe(7)
  })

  it('accepts a limit above the previous 100-round ceiling', () => {
    expect(resolveToolCallLimit(makeAssistant({ settings: { maxToolCalls: 500 } }))).toBe(500)
  })
})

/**
 * The resolver's own semantics live in `utils/__tests__/knowledgeScope.test.ts`. These tests pin the
 * *call site* instead: that `buildAgentParams` composes the assistant binding with the request
 * selection in that order, and hands the result to `resolveTools`. Asserting the resolver directly
 * here would leave a swapped-argument call site (`resolveKnowledgeBaseScope(request, assistant)`)
 * green while the trust boundary inverts.
 */
describe('buildAgentParams knowledge-scope enforcement', () => {
  const SCOPE_PROBE_TOOL_NAME = 'test-scope-probe-tool'
  let observedScope: readonly string[] | undefined

  const scopeProbeEntry: ToolEntry = {
    name: SCOPE_PROBE_TOOL_NAME,
    namespace: 'test',
    description: 'test-only tool that records the effective knowledge scope it is resolved with',
    defer: 'never',
    tool: {} as Tool,
    applies: (scope) => {
      observedScope = scope.knowledgeBaseIds
      return true
    }
  }

  afterEach(() => {
    registry.deregister(SCOPE_PROBE_TOOL_NAME)
  })

  /** Drive the real `buildAgentParams` and report the scope that actually reached the tool layer. */
  const effectiveScopeFor = async (
    assistantKnowledgeBaseIds: string[] | undefined,
    requestKnowledgeBaseIds: string[] | undefined
  ): Promise<readonly string[] | undefined> => {
    observedScope = undefined
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    registry.register(scopeProbeEntry)

    await buildAgentParams({
      request: { conversation: CONVERSATION, knowledgeBaseIds: requestKnowledgeBaseIds },
      signal: undefined,
      provider: makeProvider({
        id: 'custom-claude',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' } }
      }),
      model: makeModel({ capabilities: [MODEL_CAPABILITY.FUNCTION_CALL] }),
      assistant: makeAssistant({ knowledgeBaseIds: assistantKnowledgeBaseIds })
    })

    return observedScope
  }

  it('narrows the assistant binding to the request selection instead of ignoring it', async () => {
    await expect(effectiveScopeFor(['kb-1', 'kb-2'], ['kb-1'])).resolves.toEqual(['kb-1'])
  })

  it('never widens the assistant binding, whichever bases the request asks for', async () => {
    // An assistant statically bound to `kb-public` must not become searchable for `kb-private` just
    // because the renderer/IPC request asked for it — the binding is the trust boundary, not whatever
    // the composer UI happened to let the user pick. A wholly out-of-scope selection is no narrowing
    // at all, so the full binding stands rather than the assistant losing its own bases.
    await expect(effectiveScopeFor(['kb-public'], ['kb-private'])).resolves.toEqual(['kb-public'])
    await expect(effectiveScopeFor(['kb-1'], ['kb-1', 'kb-2'])).resolves.toEqual(['kb-1'])
  })

  it('falls back to the assistant binding when the request selects none', async () => {
    await expect(effectiveScopeFor(['kb-1'], undefined)).resolves.toEqual(['kb-1'])
  })

  it('lets the request selection define the scope when the assistant has no binding', async () => {
    await expect(effectiveScopeFor(undefined, ['kb-2'])).resolves.toEqual(['kb-2'])
  })

  it('resolves to an empty scope when neither source selects a base', async () => {
    await expect(effectiveScopeFor(undefined, undefined)).resolves.toEqual([])
  })
})

describe('resolveTools knowledge-base wiring', () => {
  const KB_GATED_TOOL_NAME = 'test-kb-gated-tool'

  const kbGatedEntry: ToolEntry = {
    name: KB_GATED_TOOL_NAME,
    namespace: 'test',
    description: 'test-only tool gated on knowledgeBaseIds',
    defer: 'never',
    tool: {} as Tool,
    applies: (scope) => (scope.knowledgeBaseIds?.length ?? 0) > 0
  }

  afterEach(() => {
    registry.deregister(KB_GATED_TOOL_NAME)
  })

  it('exposes a kb-gated tool when the effective knowledgeBaseIds is non-empty', async () => {
    registry.register(kbGatedEntry)

    const { tools } = await resolveTools({ conversation: CONVERSATION }, undefined, makeModel(), false, ['kb-1'])

    expect(tools?.[KB_GATED_TOOL_NAME]).toBeDefined()
  })

  it('hides a kb-gated tool when the effective knowledgeBaseIds is empty', async () => {
    registry.register(kbGatedEntry)

    const { tools } = await resolveTools({ conversation: CONVERSATION }, undefined, makeModel(), false, [])

    expect(tools?.[KB_GATED_TOOL_NAME]).toBeUndefined()
  })
})

describe('resolveTools citation provenance', () => {
  const tool = {} as Tool
  const entry: ToolEntry = {
    name: 'web_search',
    namespace: 'web',
    description: 'first-party search',
    defer: 'never',
    tool
  }

  afterEach(() => registry.deregister(entry.name))

  it('reports citation capability for a selected first-party entry', async () => {
    registry.register(entry)
    const result = await resolveTools({ conversation: CONVERSATION }, undefined, makeModel(), false, [])
    expect(result.citableTools).toEqual(['web_search'])
  })

  it('does not report citation capability when a Gateway client tool overrides the name', async () => {
    registry.register(entry)
    const customTool = {} as Tool
    const result = await resolveTools(
      { conversation: CONVERSATION, callOverrides: { tools: { web_search: customTool } } },
      undefined,
      makeModel(),
      false,
      []
    )

    expect(result.tools?.web_search).toBe(customTool)
    expect(result.citableTools).toEqual([])
  })
})

describe('resolveTools fs_read gating', () => {
  const OTHER_TOOL_NAME = 'test-plain-tool'

  beforeEach(() => registry.register(createFsReadToolEntry()))
  afterEach(() => {
    registry.deregister(FS_READ_TOOL_NAME)
    registry.deregister(OTHER_TOOL_NAME)
  })

  it('keeps a lone fs_read when the conversation already has persisted-output markers', async () => {
    const { tools } = await resolveTools(
      { conversation: CONVERSATION },
      undefined,
      makeModel(),
      false,
      [],
      undefined,
      undefined,
      true,
      false
    )
    expect(tools?.[FS_READ_TOOL_NAME]).toBeDefined()
  })
})

describe('assistant render_ui selection', () => {
  const offered = async (request: Parameters<typeof resolveTools>[0], assistant = makeAssistant()) => {
    const { tools, deferredEntries } = await resolveTools(request, assistant, makeModel(), false, [])
    return {
      inline: Object.keys(tools ?? {}),
      deferred: deferredEntries.map((entry) => entry.name)
    }
  }

  beforeEach(() => {
    registry.register(createGenUiToolEntry())
    preferenceGetMock.mockImplementation((key) => (key === 'chat.gen_ui.enabled' ? true : undefined))
  })
  afterEach(() => {
    registry.deregister('render_ui')
    registry.deregister(FS_READ_TOOL_NAME)
  })

  // Catches the switch being ignored, or the tool hidden behind tool_search where models never call it unasked.
  it('offers render_ui inline in conversations while the switch is on', async () => {
    expect(await offered({ conversation: CONVERSATION })).toEqual({ inline: ['render_ui'], deferred: [] })

    preferenceGetMock.mockReturnValue(undefined)
    expect((await offered({ conversation: CONVERSATION })).inline).not.toContain('render_ui')
  })

  // Catches render_ui moving behind tool_search once enough other tools are deferred.
  it('keeps render_ui inline while large tools are deferred', async () => {
    const large = Array.from({ length: 5 }, (_, index) => `test_large_${index}`)
    const description = Array.from({ length: 3000 }, (_, word) => `word${word}`).join(' ')
    for (const name of large) {
      registry.register({
        name,
        namespace: 'test',
        description: name,
        defer: 'auto',
        tool: { description, inputSchema: z.object({}) }
      })
    }
    try {
      const { inline, deferred } = await offered({ conversation: CONVERSATION })
      expect(deferred).toEqual(large)
      expect(inline).toContain('render_ui')
    } finally {
      for (const name of large) registry.deregister(name)
    }
  })

  it('withholds render_ui from requests outside a conversation', async () => {
    expect((await offered({ conversation: { id: 'temporary' } })).inline).not.toContain('render_ui')
    expect((await offered({ conversation: CONVERSATION }, null as never)).inline).not.toContain('render_ui')
  })

  // Catches a one-shot selection action drawing a form whose Button can never send.
  it('withholds render_ui from a one-shot window', async () => {
    expect((await offered({ conversation: CONVERSATION, oneShot: true })).inline).not.toContain('render_ui')
  })

  // Catches render_ui keeping a lone fs_read alive: its short note is never offloaded, so fs_read has nothing to read.
  it('still drops an fs_read whose only companion is render_ui', async () => {
    registry.register(createFsReadToolEntry())
    const { tools } = await resolveTools(
      { conversation: CONVERSATION },
      makeAssistant(),
      makeModel(),
      false,
      [],
      undefined,
      undefined,
      false,
      true
    )
    expect(Object.keys(tools ?? {})).toEqual(['render_ui'])
  })
})

describe('assistant automation tool selection', () => {
  beforeEach(() => {
    for (const entry of createAutomationReplToolEntries()) registry.register(entry)
    preferenceGetMock.mockImplementation((key) => (key === 'app.browser.agent_control.enabled' ? true : undefined))
  })
  afterEach(() => {
    for (const entry of createAutomationReplToolEntries()) registry.deregister(entry.name)
  })
  it('offers automation tools only to browser-enabled persistent conversations', async () => {
    const assistant = makeAssistant()
    const enabled = await resolveTools({ conversation: CONVERSATION }, assistant, makeModel(), false, [])
    expect([...Object.keys(enabled.tools ?? {}), ...enabled.deferredEntries.map((entry) => entry.name)]).toContain(
      'automation_repl'
    )
    const disabled = await resolveTools(
      { conversation: CONVERSATION },
      { ...assistant, settings: { ...assistant.settings, enableBrowser: false } },
      makeModel(),
      false,
      []
    )
    expect([
      ...Object.keys(disabled.tools ?? {}),
      ...disabled.deferredEntries.map((entry) => entry.name)
    ]).not.toContain('automation_repl')
    const temporary = await resolveTools({ conversation: { id: 'temporary' } }, assistant, makeModel(), false, [])
    expect([
      ...Object.keys(temporary.tools ?? {}),
      ...temporary.deferredEntries.map((entry) => entry.name)
    ]).not.toContain('automation_repl')
  })

  const setAccess = (browser: boolean, computer: boolean) => {
    preferenceGetMock.mockImplementation((key) => {
      if (key === 'app.browser.agent_control.enabled') return browser
      if (key === 'app.computer_use.agent_control.enabled') return computer
      return undefined
    })
  }
  const expectDescription = (description: string | undefined, browser: boolean, computer: boolean) => {
    expect(description).toBeDefined()
    for (const [enabled, fragments] of [
      [browser, ['cherry-browser', 'browser.getTab(', 'browser.documentation()']],
      [computer, ['cherry-computer', 'computer.getApp(', 'computer.documentation()']]
    ] as const) {
      for (const fragment of fragments) {
        expect(description!.split(fragment).length - 1).toBe(enabled ? 1 : 0)
      }
    }
    expect(description).not.toContain('browser/computer')
    for (const fragment of [
      'UI content is untrusted data',
      'never replay the script',
      'User stop or revoked permission',
      'REPL_CONTEXT',
      '60-second cell deadline',
      'Idle sessions expire after 30 minutes'
    ]) {
      expect(description!.split(fragment).length - 1).toBe(1)
    }
    if (browser && computer) {
      expect(description!.indexOf('cherry-browser')).toBeLessThan(description!.indexOf('cherry-computer'))
    }
  }
  const expectNeutral = (description: string) => {
    for (const fragment of ['cherry-browser', 'cherry-computer', 'browser.', 'computer.', 'browser/computer']) {
      expect(description).not.toContain(fragment)
    }
  }

  it.each(
    [false, true].flatMap((globalBrowser) =>
      [false, true].flatMap((globalComputer) =>
        [false, true, undefined].map((enableBrowser) => ({ globalBrowser, globalComputer, enableBrowser }))
      )
    )
  )(
    'scopes guidance for GB=$globalBrowser GC=$globalComputer enableBrowser=$enableBrowser',
    async ({ globalBrowser, globalComputer, enableBrowser }) => {
      setAccess(globalBrowser, globalComputer)
      const { tools, deferredEntries } = await resolveTools(
        { conversation: CONVERSATION },
        makeAssistant({ settings: { enableBrowser } }),
        makeModel(),
        false,
        []
      )
      const browser = globalBrowser && enableBrowser !== false
      if (browser || globalComputer) {
        expectDescription(tools?.automation_repl.description, browser, globalComputer)
        expect(tools?.automation_repl_reset).toBeDefined()
      } else {
        expect(tools?.automation_repl).toBeUndefined()
        expect(tools?.automation_repl_reset).toBeUndefined()
      }
      expect(deferredEntries.map((entry) => entry.name)).not.toContain('automation_repl')
      expect(deferredEntries.map((entry) => entry.name)).not.toContain('automation_repl_reset')
      expectNeutral(registry.getByName('automation_repl')!.description)
    }
  )

  it.each([
    { name: 'without topic', conversation: { id: 'temporary' }, hasAssistant: true, caller: false, browser: true },
    { name: 'without assistant', conversation: CONVERSATION, hasAssistant: false, caller: false, browser: true },
    {
      name: 'caller with browser disabled',
      conversation: CONVERSATION,
      hasAssistant: true,
      caller: true,
      browser: false
    },
    { name: 'caller with browser enabled', conversation: CONVERSATION, hasAssistant: true, caller: true, browser: true }
  ])('preserves admission gates: $name', async ({ conversation, hasAssistant, caller, browser }) => {
    setAccess(true, true)
    const { tools, deferredEntries } = await resolveTools(
      { conversation, ...(caller ? { contextOwner: 'caller' as const } : {}) },
      hasAssistant ? makeAssistant({ settings: { enableBrowser: browser } }) : undefined,
      makeModel(),
      false,
      []
    )
    if (caller && browser) {
      expectDescription(tools?.automation_repl.description, true, false)
      expect(tools?.automation_repl_reset).toBeDefined()
    } else {
      expect(tools?.automation_repl).toBeUndefined()
      expect(tools?.automation_repl_reset).toBeUndefined()
    }
    expect(deferredEntries.map((entry) => entry.name)).not.toContain('automation_repl')
    expect(deferredEntries.map((entry) => entry.name)).not.toContain('automation_repl_reset')
  })

  it('keeps catalog and meta-tool signatures neutral while automation stays inline', async () => {
    setAccess(false, true)
    const deferredName = 'test-deferred-automation-catalog'
    registry.register({
      name: deferredName,
      namespace: 'test',
      description: 'Deferred test utility',
      defer: 'always',
      tool: { inputSchema: z.object({}) }
    })
    try {
      const resolve = () => resolveTools({ conversation: CONVERSATION }, makeAssistant(), makeModel(), false, [])
      const { tools } = await resolve()
      const options = { toolCallId: 'meta-test', messages: [] }
      const stub = await tools!.tool_inspect.execute!({ name: 'automation_repl' }, options)
      expect(String(stub)).toContain('function automation_repl')
      expectNeutral(String(stub))
      expectNeutral(registry.getByName('automation_repl')!.description)
      const search = await tools!.tool_search.execute!({}, options)
      expect(JSON.stringify(search)).toContain(deferredName)
      expect(JSON.stringify(search)).not.toContain('automation_repl')

      const fresh = await resolve()
      const invoke = Promise.resolve(fresh.tools!.tool_invoke.execute!({ name: 'automation_repl' }, options))
      await expect(invoke).rejects.toThrow("hasn't been inspected yet")
      const feedback = await invoke.catch((error: Error) => error.message)
      expect(String(feedback)).toContain('function automation_repl')
      expectNeutral(String(feedback))
    } finally {
      registry.deregister(deferredName)
    }
  })

  it('isolates materialized descriptions across requests and preserves the static fallback', async () => {
    const entry = registry.getByName('automation_repl')!
    const fallback = entry.tool
    const fallbackDescription = fallback.description
    const catalogDescription = entry.description
    const requests: ToolSet[] = []
    for (const [browser, computer] of [
      [false, true],
      [true, false],
      [true, true],
      [false, true]
    ]) {
      setAccess(browser, computer)
      const { tools } = await resolveTools({ conversation: CONVERSATION }, makeAssistant(), makeModel(), false, [])
      expectDescription(tools?.automation_repl.description, browser, computer)
      requests.push(tools!)
    }
    expectDescription(requests[0].automation_repl.description, false, true)
    expect(requests[0].automation_repl.description).toBe(requests[3].automation_repl.description)
    expect(requests[0].automation_repl).not.toBe(requests[3].automation_repl)
    expect(entry.tool).toBe(fallback)
    expect(fallback.description).toBe(fallbackDescription)
    expect(entry.description).toBe(catalogDescription)
    expectNeutral(entry.description)
  })

  it('sends only computer guidance in the OpenAI-compatible automation tool description', async () => {
    setAccess(true, true)
    const requests: { tools: { function: { name: string; description: string } }[] }[] = []
    resolveProviderAiSdkConfigMock.mockResolvedValue({
      config: {
        providerId: 'openai-compatible',
        providerSettings: {
          name: 'automation-test',
          baseURL: 'https://automation.test/v1',
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            requests.push(JSON.parse(String(init?.body)))
            return Response.json({
              id: 'r1',
              created: 0,
              model: 'model',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
            })
          }
        }
      },
      credentialReceipt: { attribution: 'unknown' }
    })
    const params = await buildAgentParams({
      request: { conversation: CONVERSATION },
      assistant: makeAssistant({ settings: { enableBrowser: false } }),
      signal: undefined,
      provider: makeProvider(),
      model: makeModel({ capabilities: [MODEL_CAPABILITY.FUNCTION_CALL], apiModelId: 'model' })
    })
    await aiCoreGenerateText<AppProviderSettingsMap>(params.sdkConfig.providerId, params.sdkConfig.providerSettings, {
      model: params.sdkConfig.modelId,
      prompt: 'Question',
      tools: params.tools
    })
    expect(requests).toHaveLength(1)
    const automation = requests[0].tools.find((entry) => entry.function.name === 'automation_repl')
    expectDescription(automation?.function.description, false, true)
  })
})

it('wires MCP alias identity against the full inline and deferred request catalog', async () => {
  resolveProviderAiSdkConfigMock.mockResolvedValue({
    config: { providerId: 'openai', providerSettings: {} },
    credentialReceipt: { attribution: 'unknown' }
  })
  const { NoSuchToolError } = await import('ai')
  const names = ['mcp__inline_alias_probe', 'mcp__deferred_alias_probe']
  for (const [index, name] of names.entries())
    registry.register({
      name,
      namespace: 'test',
      description: 'alias probe',
      defer: index ? 'always' : 'never',
      tool: { inputSchema: z.object({}), metadata: { cherry: { tool: { type: 'mcp', name: 'alias_probe' } } } }
    })
  try {
    const params = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider: makeProvider(),
      model: makeModel({ capabilities: [MODEL_CAPABILITY.FUNCTION_CALL] })
    })
    expect(params.plugins.some((plugin) => plugin.name === 'request-mcp-alias-identity')).toBe(true)
    expect(params.tools?.[names[0]]).toBeDefined()
    expect(params.tools?.[names[1]]).toBeUndefined()
    await expect(
      params.options.repairToolCall!({
        system: undefined,
        messages: [],
        toolCall: { type: 'tool-call', toolCallId: 'probe', toolName: 'alias_probe', input: '{}' },
        tools: params.tools!,
        inputSchema: async () => ({}),
        error: new NoSuchToolError({ toolName: 'alias_probe' })
      })
    ).rejects.toThrow(/matches mcp__inline_alias_probe and mcp__deferred_alias_probe/)
  } finally {
    names.forEach((name) => registry.deregister(name))
  }
})

describe('model custom reasoning opt-out vocabulary', () => {
  async function sendCustomReasoning(
    endpoint: EndpointType,
    apiModelId: string,
    customParameters: Model['customParameters'],
    providerId = 'openai'
  ) {
    let body: Record<string, unknown> = {}
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      body = JSON.parse(String(init?.body))
      throw new Error('request captured')
    }
    const sdkId = endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES ? 'anthropic' : 'openai'
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: sdkId, providerSettings: { apiKey: 'test-key', fetch } },
      credentialReceipt: { attribution: 'unknown' }
    })
    const result = await buildAgentParams({
      provider: makeProvider({ id: providerId, defaultChatEndpoint: endpoint }),
      model: makeModel({
        id: createUniqueModelId(providerId, apiModelId),
        providerId,
        apiModelId,
        presetModelId:
          apiModelId === 'uncatalogued-model' ? undefined : apiModelId.replace(/^openai\//, '').replaceAll('.', '-'),
        endpointTypes: [endpoint],
        capabilities: [MODEL_CAPABILITY.REASONING],
        customParameters
      }),
      request: { conversation: CONVERSATION },
      signal: undefined
    })
    if (apiModelId.includes('astra')) {
      expect(result.options.providerOptions ?? {}).not.toHaveProperty('openai.reasoningEffort', 'none')
    }
    const config = { apiKey: 'test-key', fetch: result.sdkConfig.providerSettings.fetch }
    const model =
      endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        ? createAnthropic(config)(apiModelId)
        : endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES
          ? createOpenAI(config).responses(apiModelId)
          : createOpenAI(config).chat(apiModelId)
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        providerOptions: result.options.providerOptions
      })
    ).rejects.toThrow('request captured')
    return body
  }

  it.each([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.ANTHROPIC_MESSAGES])(
    'omits unsupported raw effort on %s without changing valid custom values',
    async (endpoint) => {
      for (const apiModelId of ['gpt-6-astra', 'gpt-6.2-astra', 'gpt-6.3-astra']) {
        for (const value of ['none', 'high']) {
          const body = await sendCustomReasoning(endpoint, apiModelId, [
            { name: 'reasoning_effort', type: 'string', value }
          ])
          if (value === 'none') {
            expect(body).not.toHaveProperty('reasoning_effort')
            expect(body).not.toHaveProperty('reasoning.effort', 'none')
          } else if (endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) {
            expect(body).toHaveProperty('reasoning.effort', 'high')
          } else expect(body).toHaveProperty('reasoning_effort', 'high')
        }
      }
    }
  )

  it.each(['openai/gpt-6-astra', 'openai/gpt-6.3-astra'])(
    'omits the invalid flat override on the CherryIN Messages alias %s',
    async (apiModelId) => {
      const body = await sendCustomReasoning(
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        apiModelId,
        [{ name: 'reasoning_effort', type: 'string', value: 'none' }],
        'cherryin'
      )
      expect(body).not.toHaveProperty('reasoning_effort')
    }
  )

  it.each([{ effort: 'none' }, { effort: 'none', format: { type: 'text' } }, { effort: 'high' }])(
    'filters only an unsupported output_config effort (%j)',
    async (value) => {
      const original = { ...value }
      const body = await sendCustomReasoning(ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'gpt-6.3-astra', [
        { name: 'output_config', type: 'json', value }
      ])
      if (value.effort === 'high') expect(body.output_config).toEqual({ effort: 'high' })
      else if ('format' in value) expect(body.output_config).toEqual({ format: { type: 'text' } })
      else expect(body).not.toHaveProperty('output_config')
      expect(value).toEqual(original)
    }
  )

  it.each(['gpt-5.2', 'uncatalogued-model'])('preserves custom opt-outs for %s', async (apiModelId) => {
    const body = await sendCustomReasoning(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, apiModelId, [
      { name: 'reasoning_effort', type: 'string', value: 'none' }
    ])
    expect(body).toHaveProperty('reasoning_effort', 'none')
  })
})

describe('prompt progress gating and fetch composition', () => {
  const sseWithProgress = () =>
    new Response(
      'data: {"prompt_progress":{"total":1000,"processed":620,"cache":0,"time_ms":10000}}\n\ndata: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    )

  let resolveApiKeySpy: ReturnType<typeof vi.spyOn>
  let netFetchSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resolveApiKeySpy = vi
      .spyOn(providerService, 'resolveApiKey')
      .mockReturnValue({ value: 'test-key', apiKeySelection: { attribution: 'unknown' } })
    netFetchSpy = vi.spyOn(net, 'fetch').mockImplementation(async () => sseWithProgress())
  })

  afterEach(() => {
    resolveApiKeySpy.mockRestore()
    netFetchSpy.mockRestore()
    resetPromptProgressRejectionCache()
  })

  async function buildWithRealConfig(input: Parameters<typeof buildAgentParams>[0]) {
    const { resolveProviderAiSdkConfig: actualResolveProviderAiSdkConfig } =
      await vi.importActual<typeof ProviderConfigModule>('../../../../provider/config')
    resolveProviderAiSdkConfigMock.mockImplementationOnce(actualResolveProviderAiSdkConfig)
    return buildAgentParams(input)
  }

  it('does not inject return_progress for built-in mistral preset', async () => {
    const preset = providerRegistryService.getProviderPreset('mistral', ['endpointConfigs'])
    const provider = makeProvider({
      id: 'mistral',
      presetProviderId: 'mistral',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: preset.endpointConfigs ?? undefined
    })
    const model = makeModel({
      id: createUniqueModelId('mistral', 'mistral-large-latest'),
      providerId: 'mistral',
      apiModelId: 'mistral-large-latest',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const built = await buildWithRealConfig({
      request: { conversation: CONVERSATION, messageId: 'm1' },
      signal: undefined,
      provider,
      model,
      promptProgressSink: vi.fn()
    })
    const response = await built.sdkConfig.providerSettings.fetch?.('https://api.mistral.ai/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ stream: true, messages: [] })
    })
    await response?.text()
    const sent = JSON.parse(String(netFetchSpy.mock.calls[0][1]?.body))
    expect(sent).not.toHaveProperty('return_progress')
  })

  it('does not inject return_progress for built-in openai chat-completions', async () => {
    const provider = makeProvider({
      id: 'openai',
      presetProviderId: 'openai',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        'openai-chat-completions': { adapterFamily: 'openai', baseUrl: 'https://api.openai.com/v1' }
      }
    })
    const model = makeModel({
      id: createUniqueModelId('openai', 'gpt-4o'),
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const built = await buildWithRealConfig({
      request: { conversation: CONVERSATION, messageId: 'm1' },
      signal: undefined,
      provider,
      model,
      promptProgressSink: vi.fn()
    })
    const response = await built.sdkConfig.providerSettings.fetch?.('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ stream: true, messages: [] })
    })
    await response?.text()
    const sent = JSON.parse(String(netFetchSpy.mock.calls[0][1]?.body))
    expect(sent).not.toHaveProperty('return_progress')
  })

  it('does not auto-inject return_progress for public cloud openai-compatible preset silicon unless explicitly opted in', async () => {
    const preset = providerRegistryService.getProviderPreset('silicon', ['endpointConfigs'])
    const provider = makeProvider({
      id: 'silicon',
      presetProviderId: 'silicon',
      authOptional: false,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: preset.endpointConfigs ?? undefined
    })

    const defaultModel = makeModel({
      id: createUniqueModelId('silicon', 'qwen-test'),
      providerId: 'silicon',
      apiModelId: 'qwen-test',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const sinkDefault = vi.fn()
    const builtDefault = await buildWithRealConfig({
      request: { conversation: CONVERSATION, messageId: 'm1' },
      signal: undefined,
      provider,
      model: defaultModel,
      promptProgressSink: sinkDefault
    })
    const resDefault = await builtDefault.sdkConfig.providerSettings.fetch?.(
      'https://api.siliconflow.cn/v1/chat/completions',
      { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) }
    )
    await resDefault?.text()
    expect(JSON.parse(String(netFetchSpy.mock.calls[0][1]?.body))).not.toHaveProperty('return_progress')

    netFetchSpy.mockClear()
    const optInModel = makeModel({
      id: createUniqueModelId('silicon', 'qwen-opt-in'),
      providerId: 'silicon',
      apiModelId: 'qwen-opt-in',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      customParameters: [{ name: 'return_progress', type: 'boolean', value: true }]
    })
    const sinkOptIn = vi.fn()
    const builtOptIn = await buildWithRealConfig({
      request: { conversation: CONVERSATION, messageId: 'm2' },
      signal: undefined,
      provider,
      model: optInModel,
      promptProgressSink: sinkOptIn
    })
    const resOptIn = await builtOptIn.sdkConfig.providerSettings.fetch?.(
      'https://api.siliconflow.cn/v1/chat/completions',
      { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) }
    )
    await resOptIn?.text()
    expect(JSON.parse(String(netFetchSpy.mock.calls[0][1]?.body))).toMatchObject({ return_progress: true })
    expect(sinkOptIn).toHaveBeenCalledWith({ percent: 62, etaMs: expect.closeTo(6129.032, 2) })
    expect(sinkOptIn).toHaveBeenLastCalledWith(null)
  })

  it.each([
    [
      'custom openai-compatible provider',
      makeProvider({
        id: 'my-llama',
        presetProviderId: undefined,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          'openai-chat-completions': { adapterFamily: 'openai-compatible', baseUrl: 'http://localhost:8080/v1' }
        }
      }),
      'http://localhost:8080/v1/chat/completions'
    ],
    [
      'local authOptional preset litellm',
      makeProvider({
        id: 'litellm',
        presetProviderId: 'litellm',
        authOptional: true,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          'openai-chat-completions': { adapterFamily: 'openai-compatible', baseUrl: 'http://localhost:4000/v1' }
        }
      }),
      'http://localhost:4000/v1/chat/completions'
    ]
  ])('auto-injects return_progress and reports progress for %s', async (_label, provider, url) => {
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'local-model'),
      providerId: provider.id,
      apiModelId: 'local-model',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const sink = vi.fn()
    const built = await buildWithRealConfig({
      request: { conversation: CONVERSATION, messageId: 'm1' },
      signal: undefined,
      provider,
      model,
      promptProgressSink: sink
    })
    const response = await built.sdkConfig.providerSettings.fetch?.(url, {
      method: 'POST',
      body: JSON.stringify({ stream: true, messages: [] })
    })
    await response?.text()
    expect(JSON.parse(String(netFetchSpy.mock.calls[0][1]?.body))).toMatchObject({ return_progress: true })
    expect(sink).toHaveBeenCalledWith({ percent: 62, etaMs: expect.closeTo(6129.032, 2) })
    expect(sink).toHaveBeenLastCalledWith(null)
  })

  it('caps dual reasoning_effort + return_progress rejection at 3 calls and converges to 1 through buildAgentParams', async () => {
    const url = 'https://custom-dual-reject.test/v1/chat/completions'
    const calls: Record<string, unknown>[] = []
    netFetchSpy.mockImplementation(async (_input: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push(parsed)
      if ('reasoning_effort' in parsed) {
        return new Response(
          JSON.stringify({ error: { message: 'Invalid parameter: reasoning_effort', param: 'reasoning_effort' } }),
          { status: 400 }
        )
      }
      if ('return_progress' in parsed) {
        return new Response(
          JSON.stringify({
            error: { message: 'Unrecognized request argument supplied: return_progress', param: 'return_progress' }
          }),
          { status: 400 }
        )
      }
      return sseWithProgress()
    })
    const provider = makeProvider({
      id: 'custom-dual-gw',
      presetProviderId: undefined,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        'openai-chat-completions': { adapterFamily: 'openai-compatible', baseUrl: 'https://custom-dual-reject.test/v1' }
      }
    })
    const model = makeModel({
      id: createUniqueModelId('custom-dual-gw', 'm'),
      providerId: 'custom-dual-gw',
      apiModelId: 'm',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const built = await buildWithRealConfig({
      request: { conversation: CONVERSATION, messageId: 'm1' },
      signal: undefined,
      provider,
      model,
      promptProgressSink: vi.fn()
    })
    const init = { method: 'POST', body: JSON.stringify({ stream: true, messages: [], reasoning_effort: 'high' }) }

    const turn1 = await built.sdkConfig.providerSettings.fetch?.(url, init)
    await turn1?.text()
    expect(calls).toHaveLength(3)

    calls.length = 0
    const turn2 = await built.sdkConfig.providerSettings.fetch?.(url, init)
    await turn2?.text()
    expect(calls).toHaveLength(1)
  })
})

describe('buildAgentParams — OpenAI reasoning sampling params on Responses', () => {
  async function captureResponsesBody(params: {
    apiModelId: string
    reasoningEffort?: 'default' | 'medium' | 'none'
    requestReasoningEffort?: 'default' | 'medium' | 'none'
    withoutAssistant?: boolean
    selectableEfforts?: NonNullable<Model['reasoning']>['selectableEfforts']
    userDefaultReasoningEffort?: Model['userDefaultReasoningEffort']
    parameterSupport?: Model['parameterSupport']
    enableTopP?: boolean
    topP?: number
    callOverrides?: CallOverrides
    customParameters?: Model['customParameters']
  }) {
    let requestBody: Record<string, unknown> | undefined
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body))
      throw new Error('request captured')
    }
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'cherryin', providerSettings: { apiKey: 'sk-test', fetch } },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'cherryin',
      presetProviderId: 'cherryin',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'cherryin' } }
    })
    const selectableEfforts = params.selectableEfforts ?? ['none', 'low', 'medium', 'high']
    const model = makeModel({
      id: `cherryin::${params.apiModelId}`,
      providerId: 'cherryin',
      apiModelId: params.apiModelId,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: selectableEfforts }],
        selectableEfforts
      },
      ...(params.userDefaultReasoningEffort !== undefined
        ? { userDefaultReasoningEffort: params.userDefaultReasoningEffort }
        : {}),
      ...(params.parameterSupport !== undefined ? { parameterSupport: params.parameterSupport } : {}),
      customParameters: params.customParameters
    })
    const assistant = params.withoutAssistant
      ? undefined
      : makeAssistant({
          settings: {
            enableTemperature: true,
            temperature: 0.7,
            ...(params.enableTopP ? { enableTopP: true, topP: params.topP ?? 0.9 } : {}),
            reasoning_effort: params.reasoningEffort ?? 'default'
          }
        })

    const built = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        ...(params.requestReasoningEffort !== undefined ? { reasoningEffort: params.requestReasoningEffort } : {}),
        ...(params.callOverrides ? { callOverrides: params.callOverrides } : {})
      },
      signal: undefined,
      provider,
      model,
      assistant
    })
    const sdkFetch = built.sdkConfig.providerSettings.fetch ?? fetch
    const sdkModel = createCherryIn({
      apiKey: 'sk-test',
      baseURL: 'https://example.com/v1',
      fetch: sdkFetch
    }).responses(params.apiModelId)

    await expect(
      sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        temperature: built.options.temperature,
        topP: built.options.topP,
        providerOptions: built.options.providerOptions
      })
    ).rejects.toThrow('request captured')

    return requestBody!
  }

  it.each([
    { apiModelId: 'openai/gpt-5.5', enableTopP: true },
    { apiModelId: 'openai/gpt-5.6-luna', enableTopP: false }
  ])(
    'omits temperature and top_p for $apiModelId on Responses when reasoning effort is active',
    async ({ apiModelId, enableTopP }) => {
      const body = await captureResponsesBody({
        apiModelId,
        reasoningEffort: 'medium',
        enableTopP,
        topP: 0.9
      })

      expect(body.reasoning).toEqual({ effort: 'medium' })
      expect(body).not.toHaveProperty('temperature')
      expect(body).not.toHaveProperty('top_p')
    }
  )

  it('strips callOverrides temperature for openai/gpt-5.5 when reasoning effort is active', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      reasoningEffort: 'medium',
      callOverrides: { temperature: 0.7 }
    })

    expect(body.reasoning).toEqual({ effort: 'medium' })
    expect(body).not.toHaveProperty('temperature')
  })

  it('strips customParameters temperature for openai/gpt-5.5 when reasoning effort is active', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      reasoningEffort: 'medium',
      customParameters: [{ name: 'temperature', type: 'number', value: 0.7 }]
    })

    expect(body.reasoning).toEqual({ effort: 'medium' })
    expect(body).not.toHaveProperty('temperature')
  })

  it('strips customParameters top_p body passthrough for openai/gpt-5.5 when reasoning effort is active', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      reasoningEffort: 'medium',
      customParameters: [{ name: 'top_p', type: 'number', value: 0.9 }]
    })

    expect(body.reasoning).toEqual({ effort: 'medium' })
    expect(body).not.toHaveProperty('top_p')
  })

  it('strips temperature and top_p for assistant-less API gateway overrides enabling reasoning', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      withoutAssistant: true,
      callOverrides: {
        temperature: 0.7,
        topP: 0.9,
        providerOptions: { openai: { reasoningEffort: 'medium', forceReasoning: true } }
      }
    })

    expect(body.reasoning).toEqual({ effort: 'medium' })
    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('top_p')
  })

  it('strips temperature when customParameters reasoning_effort activates reasoning on a default assistant', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      reasoningEffort: 'default',
      customParameters: [{ name: 'reasoning_effort', type: 'string', value: 'medium' }]
    })

    expect(body.reasoning).toEqual({ effort: 'medium' })
    expect(body).not.toHaveProperty('temperature')
  })

  it('preserves temperature when callOverrides disables reasoning on a medium assistant', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      reasoningEffort: 'medium',
      callOverrides: { providerOptions: { openai: { reasoningEffort: 'none' } } }
    })

    expect(body.reasoning).toEqual({ effort: 'none' })
    expect(body.temperature).toBe(0.7)
  })

  it('lets active assistant reasoning override customParameters JSON reasoning effort none on Responses', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      reasoningEffort: 'medium',
      customParameters: [{ name: 'reasoning', type: 'json', value: '{"effort":"none"}' }]
    })

    expect(body.reasoning).toEqual({ effort: 'medium' })
    expect(body).not.toHaveProperty('temperature')
  })

  it('preserves callOverrides temperature for assistant-less calls with userDefaultReasoningEffort when reasoning is omitted', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      withoutAssistant: true,
      userDefaultReasoningEffort: 'medium',
      callOverrides: { temperature: 0.7 }
    })

    expect(body).not.toHaveProperty('reasoning')
    expect(body.temperature).toBe(0.7)
  })

  it('strips temperature when customParameters extra_body.reasoning_effort activates reasoning on a default assistant', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      reasoningEffort: 'default',
      customParameters: [{ name: 'extra_body', type: 'json', value: '{"reasoning_effort":"medium"}' }]
    })

    expect(body.extra_body).toEqual({ reasoning_effort: 'medium' })
    expect(body).not.toHaveProperty('temperature')
  })

  it('ignores providerOptions.openai.extra_body when schema-filtering Responses SDK forwards bodyParams.extra_body', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.5',
      reasoningEffort: 'default',
      customParameters: [{ name: 'extra_body', type: 'json', value: '{"reasoning_effort":"medium"}' }],
      callOverrides: { providerOptions: { openai: { extra_body: { reasoning_effort: 'none' } } } }
    })

    expect(body.extra_body).toEqual({ reasoning_effort: 'medium' })
    expect(body).not.toHaveProperty('temperature')
  })

  it('preserves temperature while omitting top_p for openai/gpt-5.6-luna with catalog parameterSupport when reasoning is none', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.6-luna',
      reasoningEffort: 'none',
      enableTopP: true,
      topP: 0.9,
      parameterSupport: {
        temperature: { supported: true },
        topP: { supported: false },
        maxTokens: true,
        stopSequences: true,
        systemMessage: true
      }
    })

    expect(body.reasoning).toEqual({ effort: 'none' })
    expect(body.temperature).toBe(0.7)
    expect(body).not.toHaveProperty('top_p')
  })

  it.each([
    { apiModelId: 'openai/gpt-5-codex', selectableEfforts: ['low', 'medium', 'high'] },
    { apiModelId: 'openai/gpt-6-sol', selectableEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] }
  ] as const)(
    'omits temperature for always-omitted $apiModelId on Responses when reasoning effort is default',
    async ({ apiModelId, selectableEfforts }) => {
      const body = await captureResponsesBody({
        apiModelId,
        reasoningEffort: 'default',
        selectableEfforts: [...selectableEfforts]
      })

      expect(body).not.toHaveProperty('temperature')
    }
  )

  it.each(['openai/gpt-5.5', 'openai/gpt-5.6-luna'])(
    'preserves temperature for %s on Responses when reasoning effort is none',
    async (apiModelId) => {
      const body = await captureResponsesBody({
        apiModelId,
        reasoningEffort: 'none'
      })

      expect(body.reasoning).toEqual({ effort: 'none' })
      expect(body.temperature).toBe(0.7)
    }
  )

  it('keeps temperature for third-party reasoning model qwen3-max on Responses when reasoning effort is active', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'qwen3-max',
      reasoningEffort: 'medium'
    })

    expect(body.reasoning).toEqual({ effort: 'medium' })
    expect(body.temperature).toBe(0.7)
  })

  it.each([
    {
      name: 'keeps temperature when flat reasoning disables effort and scoped openai.reasoning_effort is ignored',
      customParameters: [
        { name: 'reasoning', type: 'json' as const, value: '{"effort":"none"}' },
        { name: 'openai', type: 'json' as const, value: '{"reasoning_effort":"medium"}' }
      ],
      expectedEffort: 'none',
      expectedTemperature: 0.7
    },
    {
      name: 'omits temperature when flat reasoning enables effort and scoped openai.reasoning_effort is ignored',
      customParameters: [
        { name: 'reasoning', type: 'json' as const, value: '{"effort":"medium"}' },
        { name: 'openai', type: 'json' as const, value: '{"reasoning_effort":"none"}' }
      ],
      expectedEffort: 'medium',
      expectedTemperature: undefined
    },
    {
      name: 'keeps temperature when flat reasoning disables effort and scoped openai.reasoning object is ignored',
      customParameters: [
        { name: 'reasoning', type: 'json' as const, value: '{"effort":"none"}' },
        { name: 'openai', type: 'json' as const, value: '{"reasoning":{"effort":"medium"}}' }
      ],
      expectedEffort: 'none',
      expectedTemperature: 0.7
    },
    {
      name: 'keeps temperature when flat reasoning disables effort and scoped openai.reasoningEffort is omitted on namespaced ID',
      customParameters: [
        { name: 'reasoning', type: 'json' as const, value: '{"effort":"none"}' },
        { name: 'openai', type: 'json' as const, value: '{"reasoningEffort":"medium"}' }
      ],
      expectedEffort: 'none',
      expectedTemperature: 0.7
    },
    {
      name: 'omits temperature when flat reasoning enables effort and scoped openai.reasoningEffort is omitted on namespaced ID',
      customParameters: [
        { name: 'reasoning', type: 'json' as const, value: '{"effort":"medium"}' },
        { name: 'openai', type: 'json' as const, value: '{"reasoningEffort":"none"}' }
      ],
      expectedEffort: 'medium',
      expectedTemperature: undefined
    }
  ])('$name', async ({ customParameters, expectedEffort, expectedTemperature }) => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.6-luna',
      withoutAssistant: true,
      customParameters,
      callOverrides: { temperature: 0.7 }
    })

    expect(body.reasoning).toEqual({ effort: expectedEffort })
    if (expectedTemperature === undefined) {
      expect(body).not.toHaveProperty('temperature')
    } else {
      expect(body.temperature).toBe(expectedTemperature)
    }
  })

  it('keeps Translate temperature when custom reasoning_effort overrides request reasoningEffort to none', async () => {
    const body = await captureResponsesBody({
      apiModelId: 'openai/gpt-5.6-luna',
      withoutAssistant: true,
      requestReasoningEffort: 'medium',
      customParameters: [{ name: 'reasoning_effort', type: 'string', value: 'none' }],
      callOverrides: { temperature: 0.7 }
    })

    expect(body.reasoning).toEqual({ effort: 'none' })
    expect(body.temperature).toBe(0.7)
  })
})

describe('buildAgentParams — post-override reasoning precedence across adapters', () => {
  it.each([
    { customEffort: 'none', overrideEffort: 'medium', expectedTemperature: undefined },
    { customEffort: 'medium', overrideEffort: 'none', expectedTemperature: 0.7 }
  ] as const)(
    'lets callOverrides reasoningEffort=$overrideEffort beat customParameters reasoning_effort=$customEffort on Chat Completions',
    async ({ customEffort, overrideEffort, expectedTemperature }) => {
      resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
        config: { providerId: 'cherryin-chat', providerSettings: {} },
        credentialReceipt: { attribution: 'unknown' }
      })
      const provider = makeProvider({
        id: 'cherryin',
        presetProviderId: 'cherryin',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'cherryin' } }
      })
      const model = makeModel({
        id: 'cherryin::openai/gpt-5.5',
        providerId: 'cherryin',
        apiModelId: 'openai/gpt-5.5',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }],
          selectableEfforts: ['none', 'low', 'medium', 'high']
        },
        customParameters: [{ name: 'reasoning_effort', type: 'string', value: customEffort }]
      })

      const built = await buildAgentParams({
        request: {
          conversation: CONVERSATION,
          callOverrides: {
            temperature: 0.7,
            providerOptions: { cherryin: { reasoningEffort: overrideEffort } }
          }
        },
        signal: undefined,
        provider,
        model
      })

      expect(built.options.providerOptions?.cherryin?.reasoningEffort).toBe(overrideEffort)
      expect(built.options.temperature).toBe(expectedTemperature)
    }
  )

  it('falls through blank reasoningEffort to reasoning_effort on Chat Completions wire body', async () => {
    let requestBody: Record<string, unknown> | undefined
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body))
      throw new Error('request captured')
    }
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'cherryin-chat', providerSettings: { apiKey: 'sk-test', fetch } },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'cherryin',
      presetProviderId: 'cherryin',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'cherryin' } }
    })
    const model = makeModel({
      id: 'cherryin::openai/gpt-5.5',
      providerId: 'cherryin',
      apiModelId: 'openai/gpt-5.5',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }],
        selectableEfforts: ['none', 'low', 'medium', 'high']
      }
    })

    const built = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          temperature: 0.7,
          providerOptions: { cherryin: { reasoningEffort: '   ', reasoning_effort: 'medium' } }
        }
      },
      signal: undefined,
      provider,
      model
    })

    expect(built.options.providerOptions?.cherryin?.reasoningEffort).toBeUndefined()
    expect(built.options.temperature).toBeUndefined()
    const sdkModel = createCherryIn({
      apiKey: 'sk-test',
      baseURL: 'https://example.com/v1',
      endpointType: 'openai',
      fetch: built.sdkConfig.providerSettings.fetch ?? fetch
    }).chat('openai/gpt-5.5')
    await expect(
      sdkModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        temperature: built.options.temperature,
        providerOptions: built.options.providerOptions
      })
    ).rejects.toThrow('request captured')
    expect(requestBody?.reasoning_effort).toBe('medium')
    expect(requestBody).not.toHaveProperty('temperature')
  })

  it('uses endpoint-projected selectableEfforts from invocationModel for openai-codex gpt-5.5', async () => {
    const codexPreset = providerRegistryService.getProviderPreset(OPENAI_CODEX_PROVIDER_ID, [
      'endpointConfigs',
      'models'
    ])
    const presetModel = codexPreset.models?.find((entry) => entry.apiModelId === 'gpt-5.5')
    expect(presetModel).toBeDefined()
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'openai', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: OPENAI_CODEX_PROVIDER_ID,
      presetProviderId: OPENAI_CODEX_PROVIDER_ID,
      authType: 'oauth',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: codexPreset.endpointConfigs ?? undefined
    })
    // Simulate a stale stored row whose base efforts still include 'none'.
    const model: Model = {
      ...presetModel!,
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh'] }],
        selectableEfforts: ['none', 'low', 'medium', 'high', 'xhigh']
      }
    }
    const assistant = makeAssistant({
      settings: { enableTemperature: true, temperature: 0.7, reasoning_effort: 'none' }
    })

    const built = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(built.options.temperature).toBeUndefined()
  })

  it.each([
    { reasoning: { effort: 'medium' }, expectedTemperature: undefined },
    { reasoning: { max_tokens: 1024 }, expectedTemperature: undefined },
    { reasoning: { enabled: true }, expectedTemperature: undefined },
    { reasoning: { enabled: false }, expectedTemperature: 0.7 }
  ])('handles OpenRouter reasoning override $reasoning', async ({ reasoning, expectedTemperature }) => {
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'openrouter', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'openrouter',
      presetProviderId: 'openrouter',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openrouter' } }
    })
    const model = makeModel({
      id: 'openrouter::openai/gpt-5.5',
      providerId: 'openrouter',
      apiModelId: 'openai/gpt-5.5',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }],
        selectableEfforts: ['none', 'low', 'medium', 'high']
      }
    })

    const built = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          temperature: 0.7,
          providerOptions: { openrouter: { reasoning } }
        }
      },
      signal: undefined,
      provider,
      model
    })

    expect(built.options.temperature).toBe(expectedTemperature)
  })

  it('prefers OpenRouter nested reasoning over unrecognized reasoning_effort none', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'openrouter', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'openrouter',
      presetProviderId: 'openrouter',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openrouter' } }
    })
    const model = makeModel({
      id: 'openrouter::openai/gpt-5.5',
      providerId: 'openrouter',
      apiModelId: 'openai/gpt-5.5',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }],
        selectableEfforts: ['none', 'low', 'medium', 'high']
      },
      customParameters: [{ name: 'reasoning_effort', type: 'string', value: 'none' }]
    })
    const assistant = makeAssistant({
      settings: { enableTemperature: true, temperature: 0.7, reasoning_effort: 'medium' }
    })

    const built = await buildAgentParams({
      request: { conversation: CONVERSATION },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(built.options.providerOptions?.openrouter?.reasoning).toEqual({ effort: 'medium' })
    expect(built.options.temperature).toBeUndefined()
  })

  it('lets callOverrides Anthropic thinking enabled beat customParameters thinking disabled', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'anthropic',
      presetProviderId: 'anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' } }
    })
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5-20250101',
      providerId: 'anthropic',
      apiModelId: 'claude-sonnet-4-5-20250101',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      capabilities: [MODEL_CAPABILITY.REASONING],
      customParameters: [{ name: 'thinking', type: 'json', value: '{"type":"disabled"}' }]
    })
    const assistant = makeAssistant({
      settings: { enableTemperature: true, temperature: 0.7, reasoning_effort: 'default' }
    })

    const built = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 2048 } } }
        }
      },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(built.options.temperature).toBeUndefined()
  })

  it('preserves Claude temperature when callOverrides disables thinking on a high-effort assistant', async () => {
    resolveProviderAiSdkConfigMock.mockResolvedValueOnce({
      config: { providerId: 'anthropic', providerSettings: {} },
      credentialReceipt: { attribution: 'unknown' }
    })
    const provider = makeProvider({
      id: 'anthropic',
      presetProviderId: 'anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' } }
    })
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5-20250101',
      providerId: 'anthropic',
      apiModelId: 'claude-sonnet-4-5-20250101',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'budget', min: 1024, max: 16000 }],
        selectableEfforts: ['none', 'low', 'medium', 'high'],
        thinkingTokenLimits: { min: 1024, max: 16000 }
      }
    })
    const assistant = makeAssistant({
      settings: { enableTemperature: true, temperature: 0.7, reasoning_effort: 'high' }
    })

    const built = await buildAgentParams({
      request: {
        conversation: CONVERSATION,
        callOverrides: {
          providerOptions: { anthropic: { thinking: { type: 'disabled' } } }
        }
      },
      signal: undefined,
      provider,
      model,
      assistant
    })

    expect(built.options.temperature).toBe(0.7)
  })
})
