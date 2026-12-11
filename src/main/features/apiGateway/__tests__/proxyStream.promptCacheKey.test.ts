import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createUniqueModelId, ENDPOINT_TYPE } from '@shared/data/types/model'

/**
 * Pins the gateway boundary contract for issue #18255: authenticated internal
 * Agent requests targeting an OpenAI Responses model must carry a stable,
 * session-derived `promptCacheKey` in the stream call's providerOptions —
 * external requests must not.
 */

const { mockStreamText, mockGetProvider, mockListModels, mockGetAgentSessionId, captured } = vi.hoisted(() => ({
  mockStreamText: vi.fn(),
  mockGetProvider: vi.fn(),
  mockListModels: vi.fn(),
  mockGetAgentSessionId: vi.fn(),
  captured: {
    opts: undefined as { callOverrides?: { providerOptions?: Record<string, Record<string, unknown>> } } | undefined
  }
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) => {
      if (name === 'AiService') return { streamText: mockStreamText }
      if (name === 'ApiGatewayService')
        return {
          isInternalRequest: vi.fn(() => mockGetAgentSessionId() !== undefined),
          resolveAgentSessionUsage: vi.fn(() => undefined),
          getAgentSessionId: mockGetAgentSessionId
        }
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

import { processMessage } from '../proxyStream'

const PROVIDER_ID = 'my-openai'
const MODEL_ID = 'gpt-5.6'

beforeEach(() => {
  vi.clearAllMocks()
  captured.opts = undefined
  mockGetAgentSessionId.mockReturnValue(undefined)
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
  mockStreamText.mockImplementation(async (opts) => {
    captured.opts = opts
    return {
      kind: 'chunks' as const,
      stream: new ReadableStream({
        start(controller) {
          controller.close()
        }
      })
    }
  })
})

const getCapturedOpts = () => captured.opts

async function resolveRequest(): Promise<Record<string, Record<string, unknown>> | undefined> {
  captured.opts = undefined
  await processMessage({
    params: { model: `${PROVIDER_ID}:${MODEL_ID}`, messages: [] },
    inputFormat: 'openai',
    outputFormat: 'openai',
    requestHeaders: new Headers()
  })
  return getCapturedOpts()?.callOverrides?.providerOptions
}

describe('processMessage internal Agent prompt cache key', () => {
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
