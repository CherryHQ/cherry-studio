import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { StreamListener } from '@main/ai/streamManager/types'
import { createUniqueModelId, ENDPOINT_TYPE } from '@shared/data/types/model'

/**
 * Pins the gateway boundary contract for issue #18255: authenticated internal
 * Agent requests targeting an OpenAI Responses model must carry a stable,
 * session-derived `promptCacheKey` in the stream call's providerOptions —
 * external requests must not.
 */

const { mockStreamPrompt, mockGetProvider, mockListModels, mockGetAgentSessionId, mockGetInteractionState, captured } =
  vi.hoisted(() => ({
    mockStreamPrompt: vi.fn(),
    mockGetProvider: vi.fn(),
    mockListModels: vi.fn(),
    mockGetAgentSessionId: vi.fn(),
    mockGetInteractionState: vi.fn(),
    captured: {
      opts: undefined as
        | { listener?: StreamListener; callOverrides?: { providerOptions?: Record<string, Record<string, unknown>> } }
        | undefined
    }
  }))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) => {
      if (name === 'AiStreamManager') return { streamPrompt: mockStreamPrompt, abort: vi.fn() }
      if (name === 'ApiGatewayService')
        return {
          isInternalRequest: vi.fn(() => mockGetAgentSessionId() !== undefined),
          resolveAgentSessionUsage: vi.fn(() => undefined),
          getAgentSessionId: mockGetAgentSessionId,
          getCredentialScope: () => undefined
        }
      if (name === 'AgentSessionRuntimeService') return { getInteractionState: mockGetInteractionState }
      return undefined
    })
  }
}))
vi.mock('@main/utils/appEdition', () => ({ getAppEdition: () => 'global' }))
vi.mock('@data/services/ProviderService', () => ({
  providerService: { getByProviderId: mockGetProvider }
}))
vi.mock('@data/services/ModelService', () => ({
  modelService: { list: mockListModels }
}))
vi.mock('@logger', () => ({
  loggerService: { withContext: vi.fn(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })) }
}))
vi.mock('../adapters', () => ({
  MessageConverterFactory: {
    create: () => ({
      toUIMessages: () => [],
      toAiSdkTools: () => undefined,
      extractStreamOptions: () => ({}),
      extractProviderOptions: () => undefined
    })
  },
  StreamAdapterFactory: {
    createAdapter: () => ({
      getMessageId: () => 'test-response',
      transformChunk: () => [],
      transformChunkWithOpening: () => ({ opening: [], events: [] }),
      finalizeEvents: () => [],
      buildNonStreamingResponse: () => ({ ok: true })
    }),
    getFormatter: () => ({ formatEvent: () => '', formatDone: () => '' })
  }
}))

import { prepareGatewayMessage, gatewayPromptOptions } from '../prepareGatewayMessage'
import { processMessage } from '../proxyStream'

const PROVIDER_ID = 'my-openai'
const MODEL_ID = 'gpt-5.6'

beforeEach(() => {
  vi.clearAllMocks()
  captured.opts = undefined
  mockGetAgentSessionId.mockReturnValue(undefined)
  mockGetInteractionState.mockReturnValue({ currentTurn: 'none', userResponse: 'unavailable' })
  mockGetProvider.mockReturnValue({
    id: PROVIDER_ID,
    name: PROVIDER_ID,
    isEnabled: true,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://example.invalid/v1', adapterFamily: 'openai' }
    }
  })
  mockListModels.mockReturnValue([
    {
      id: createUniqueModelId(PROVIDER_ID, MODEL_ID),
      providerId: PROVIDER_ID,
      apiModelId: MODEL_ID,
      capabilities: [],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
    }
  ])
  mockStreamPrompt.mockImplementation((opts) => {
    captured.opts = opts
  })
})

async function resolveRequest(): Promise<Record<string, Record<string, unknown>> | undefined> {
  captured.opts = undefined
  const promise = processMessage({
    params: { model: `${PROVIDER_ID}:${MODEL_ID}`, messages: [] },
    inputFormat: 'openai',
    outputFormat: 'openai',
    requestHeaders: new Headers()
  })
  await vi.waitFor(() => expect(captured.opts).toBeDefined())
  const providerOptions = captured.opts!.callOverrides?.providerOptions
  void captured.opts!.listener!.onDone({} as any)
  await promise
  return providerOptions
}

describe('processMessage internal Agent prompt cache key', () => {
  it.each(['local-llm', PROVIDER_ID])(
    'passes the Agent session and branch only to the local provider (%s)',
    async (id) => {
      mockGetProvider.mockReturnValue({ ...mockGetProvider(), id })
      mockListModels.mockReturnValue([
        { ...mockListModels()[0], id: createUniqueModelId(id, MODEL_ID), providerId: id }
      ])
      const common = {
        params: { model: id + ':' + MODEL_ID, messages: [] },
        inputFormat: 'openai' as const,
        outputFormat: 'openai' as const,
        requestHeaders: new Headers()
      }
      mockGetInteractionState.mockReturnValue({
        currentTurn: 'interactive',
        userResponse: 'stream',
        localToolRefusal: 'text-only'
      })
      const request = await prepareGatewayMessage({
        ...common,
        agentContext: {
          agentSessionId: 'active',
          agentContextId: 'recovered',
          cacheSessionId: 'thread',
          reasoningEffort: 'default',
          fastMode: false,
          resolveUsage: () => undefined
        }
      })
      expect(request.callOverrides.providerOptions?.['local-llm']?.agentSessionId).toBe(
        id === 'local-llm' ? 'active' : undefined
      )
      expect(request.callOverrides.providerOptions?.['local-llm']?.localToolRefusal).toBe(
        id === 'local-llm' ? 'text-only' : undefined
      )
      expect(request.callOverrides.providerOptions?.['local-llm']?.agentContextId).toBeUndefined()
      const external = await prepareGatewayMessage(common)
      expect(external.callOverrides.providerOptions?.['local-llm']?.agentSessionId).toBeUndefined()
    }
  )

  it.each(['openai-codex', PROVIDER_ID])('isolates native threads only for Codex (%s)', async (id) => {
    const provider = { ...mockGetProvider(), id }
    mockGetProvider.mockReturnValue(provider)
    mockListModels.mockReturnValue([{ ...mockListModels()[0], id: createUniqueModelId(id, MODEL_ID), providerId: id }])
    const keys: unknown[] = []
    for (const cacheSessionId of ['parent', 'child', 'cleared', 'parent']) {
      const request = await prepareGatewayMessage({
        params: { model: id + ':' + MODEL_ID, messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai',
        requestHeaders: new Headers(),
        agentContext: {
          agentSessionId: 'billing',
          cacheSessionId,
          reasoningEffort: 'default',
          fastMode: false,
          resolveUsage: () => undefined
        }
      })
      const prompt = gatewayPromptOptions(request, undefined)
      expect(prompt.verifiedAgentSessionId).toBe('billing')
      expect(prompt.usageContext).toBeUndefined()
      expect(prompt.conversationId).toBe(id === 'openai-codex' ? cacheSessionId : 'billing')
      keys.push(request.callOverrides.providerOptions?.openai?.promptCacheKey)
    }
    expect(keys[0]).toBeTruthy()
    expect(keys[0]).toBe(keys[3])
    expect(new Set(keys).size).toBe(id === 'openai-codex' ? 3 : 1)
  })

  it('sends a stable session-derived promptCacheKey for internal Agent requests', async () => {
    mockGetAgentSessionId.mockReturnValue('agent-session-1')

    const first = await resolveRequest()
    const second = await resolveRequest()

    const key = first?.openai?.promptCacheKey

    expect(key).not.toContain('agent-session-1')
    expect(second?.openai?.promptCacheKey).toBe(key)
  })

  it('sends distinct keys for distinct Agent sessions', async () => {
    mockGetAgentSessionId.mockReturnValue('agent-session-1')
    const first = await resolveRequest()

    mockGetAgentSessionId.mockReturnValue('agent-session-2')
    const second = await resolveRequest()

    expect(second?.openai?.promptCacheKey).not.toBe(first?.openai?.promptCacheKey)
  })

  it('adds no promptCacheKey for external gateway requests', async () => {
    const providerOptions = await resolveRequest()

    expect(providerOptions?.openai?.promptCacheKey).toBeUndefined()
  })
})
