import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readProviderRegistry } from '@cherrystudio/provider-registry/node'
import type * as CustomFetchModule from '@main/ai/utils/customFetch'
import type * as ProviderRegistryModule from '@main/data/services/ProviderRegistryService'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { AuthConfig, Provider } from '@shared/data/types/provider'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'

vi.mock('@main/data/services/utils/registryDataPaths', () => ({
  resolveRegistryPaths: () => ({
    models: `${process.cwd()}/packages/provider-registry/data/models.json`,
    providers: `${process.cwd()}/packages/provider-registry/data/providers.json`,
    providerModels: `${process.cwd()}/packages/provider-registry/data/provider-models.json`
  })
}))

const { resolveApiKeyMock, getRotatedApiKeyMock, getAuthConfigMock, getByProviderIdMock } = vi.hoisted(() => ({
  resolveApiKeyMock: vi.fn(),
  getRotatedApiKeyMock: vi.fn<(providerId: string) => string>(),
  getAuthConfigMock: vi.fn<(providerId: string) => AuthConfig | null>(),
  getByProviderIdMock: vi.fn()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: resolveApiKeyMock,
    getRotatedApiKey: getRotatedApiKeyMock,
    getAuthConfig: getAuthConfigMock,
    getByProviderId: getByProviderIdMock
  }
}))

vi.mock('@main/data/services/ProviderRegistryService', async (importOriginal) => {
  const actual = await importOriginal<typeof ProviderRegistryModule>()
  return {
    providerRegistryService: {
      resolveModel: actual.providerRegistryService.resolveModel.bind(actual.providerRegistryService),
      isRegistryProvider: () => true,
      getProviderPreset: actual.providerRegistryService.getProviderPreset.bind(actual.providerRegistryService)
    }
  }
})

vi.mock('@main/ai/utils/customFetch', async () => {
  const actual = await vi.importActual<typeof CustomFetchModule>('@main/ai/utils/customFetch')
  return {
    ...actual,
    customFetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init)
  }
})

const { listModels } = await import('../listModels')
const { providerToAiSdkConfig } = await import('../config')

function buildRegistryProvider(presetId: string, overrides: Partial<Provider> = {}): Provider {
  const registry = readProviderRegistry(`${process.cwd()}/packages/provider-registry/data/providers.json`)
  const preset = registry.providers.find((entry) => entry.id === presetId)
  if (!preset) {
    throw new Error(`Expected ${presetId} preset in provider registry`)
  }
  return makeProvider({
    id: presetId,
    presetProviderId: presetId,
    name: preset.name,
    defaultChatEndpoint: preset.defaultChatEndpoint ?? undefined,
    endpointConfigs: preset.endpointConfigs,
    ...overrides
  })
}

function toPersistedModel(discovered: Partial<Model>, overrides: Partial<Model> = {}): Model {
  const apiModelId = discovered.apiModelId ?? 'unknown'
  return makeModel({
    ...discovered,
    id: discovered.id ?? `ainestra::${apiModelId}`,
    providerId: discovered.providerId ?? 'ainestra',
    name: discovered.name ?? apiModelId,
    ...overrides
  })
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}

describe('Ainestra Cloud multi-protocol discovery and endpoint routing', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof globalThis.fetch>>

  beforeEach(() => {
    vi.clearAllMocks()
    getRotatedApiKeyMock.mockReturnValue('sk-ainestra-test')
    resolveApiKeyMock.mockReturnValue({
      value: 'sk-ainestra-test',
      apiKeySelection: { attribution: 'unknown' }
    })
    getAuthConfigMock.mockReturnValue(null)
    fetchMock = vi.fn<typeof globalThis.fetch>()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('discovers mixed-platform models via real schema parsing and preserves /v1 endpoints when default switches to Gemini', async () => {
    const mixedCatalog = {
      data: [
        { id: 'claude-kiro/claude-sonnet-4-6', platform: 'anthropic', owned_by: 'anthropic' },
        { id: 'gemini-3.8-flash', platform: 'gemini', owned_by: 'google' },
        { id: 'gpt-6.2-sol', platform: 'openai', owned_by: 'openai' }
      ]
    }
    fetchMock.mockImplementation(async () => jsonResponse(mixedCatalog))

    // 1. Discover under the stock configuration through real getFromApi + AinestraModelsResponseSchema
    const stockProvider = buildRegistryProvider('ainestra')
    const initialListing = await listModels(stockProvider)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://api.ainestracloud.com/v1/models')

    const claudeModel = initialListing.models.find((m) => m.apiModelId === 'claude-kiro/claude-sonnet-4-6')
    const geminiModel = initialListing.models.find((m) => m.apiModelId === 'gemini-3.8-flash')
    const openaiModel = initialListing.models.find((m) => m.apiModelId === 'gpt-6.2-sol')

    expect(claudeModel?.endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
    expect(geminiModel?.endpointTypes).toEqual([ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT])
    expect(openaiModel?.endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES])

    // 2. Switch defaultChatEndpoint to Google Generate Content and refresh discovery:
    // ainestraFetcher must still win ahead of geminiFetcher and request /v1/models (not /v1beta/models).
    fetchMock.mockClear()
    const geminiDefaultProvider = buildRegistryProvider('ainestra', {
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })
    const refreshedListing = await listModels(geminiDefaultProvider)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://api.ainestracloud.com/v1/models')
    expect(refreshedListing.models.map((m) => m.apiModelId)).toEqual([
      'claude-kiro/claude-sonnet-4-6',
      'gemini-3.8-flash',
      'gpt-6.2-sol'
    ])

    // 3. Sending to persisted non-Gemini models while defaultChatEndpoint is Gemini must still
    // format bare origins as /v1 (never /v1beta).
    const claudeConfig = await providerToAiSdkConfig(geminiDefaultProvider, toPersistedModel(claudeModel!))
    expect(claudeConfig.providerId).toBe('anthropic')
    expect(claudeConfig.providerSettings).toMatchObject({ baseURL: 'https://api.ainestracloud.com/v1' })

    const openaiChatConfig = await providerToAiSdkConfig(
      geminiDefaultProvider,
      toPersistedModel(openaiModel!, { endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })
    )
    expect(openaiChatConfig.providerId).toBe('openai-compatible')
    expect(openaiChatConfig.providerSettings).toMatchObject({ baseURL: 'https://api.ainestracloud.com/v1' })

    const openaiResponsesUnderGeminiConfig = await providerToAiSdkConfig(
      geminiDefaultProvider,
      toPersistedModel(openaiModel!, { endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] })
    )
    expect(openaiResponsesUnderGeminiConfig.providerId).toBe('open-responses')
    expect(openaiResponsesUnderGeminiConfig.providerSettings).toMatchObject({
      url: 'https://api.ainestracloud.com/v1/responses'
    })

    // 4. Gemini models continue formatting to /v1beta, and default OpenAI Responses resolves open-responses at /v1/responses.
    const geminiConfig = await providerToAiSdkConfig(geminiDefaultProvider, toPersistedModel(geminiModel!))
    expect(geminiConfig.providerId).toBe('google')
    expect(geminiConfig.providerSettings).toMatchObject({ baseURL: 'https://api.ainestracloud.com/v1beta' })

    const responsesDefaultProvider = buildRegistryProvider('ainestra', {
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES
    })
    const responsesConfig = await providerToAiSdkConfig(
      responsesDefaultProvider,
      toPersistedModel(openaiModel!, { endpointTypes: undefined })
    )
    expect(responsesConfig.providerId).toBe('open-responses')
    expect(responsesConfig.providerSettings).toMatchObject({ url: 'https://api.ainestracloud.com/v1/responses' })
  })

  it('preserves an explicitly configured API version segment during discovery', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        data: [{ id: 'gpt-6.2-sol', platform: 'openai', owned_by: 'openai' }]
      })
    )

    const baseProvider = buildRegistryProvider('ainestra')
    const versionedRelayProvider = buildRegistryProvider('ainestra', {
      endpointConfigs: {
        ...baseProvider.endpointConfigs,
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          ...baseProvider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
          baseUrl: 'https://relay.example/tenant/v2'
        }
      }
    })

    await listModels(versionedRelayProvider)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://relay.example/tenant/v2/models')
  })

  it('keeps native Ollama formatting intact when Ollama uses Anthropic Messages as its default endpoint', async () => {
    const ollamaAnthropicProvider = buildRegistryProvider('ollama', {
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    })
    const inheritedModel = makeModel({
      id: 'ollama::qwen3:8b',
      providerId: 'ollama',
      apiModelId: 'qwen3:8b',
      name: 'qwen3:8b',
      endpointTypes: undefined
    })

    const config = await providerToAiSdkConfig(ollamaAnthropicProvider, inheritedModel)
    expect(config.providerId).toBe('ollama')
    expect(config.providerSettings).toMatchObject({ baseURL: 'http://localhost:11434/api' })
  })
})
