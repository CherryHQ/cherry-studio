import type * as AiSdkProviderUtils from '@ai-sdk/provider-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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

const { resolveApiKeyMock, getRotatedApiKeyMock, getAuthConfigMock, getByProviderIdMock, aiSdkGetFromApiMock } =
  vi.hoisted(() => ({
    resolveApiKeyMock: vi.fn(),
    getRotatedApiKeyMock: vi.fn<(providerId: string) => string>(),
    getAuthConfigMock: vi.fn<(providerId: string) => AuthConfig | null>(),
    getByProviderIdMock: vi.fn(),
    aiSdkGetFromApiMock: vi.fn()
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

vi.mock('@ai-sdk/provider-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof AiSdkProviderUtils>()
  return {
    ...actual,
    getFromApi: aiSdkGetFromApiMock
  }
})

const { listModels } = await import('../listModels')
const { providerToAiSdkConfig } = await import('../config')

function buildAinestraProvider(overrides: Partial<Provider> = {}): Provider {
  const registry = readProviderRegistry(`${process.cwd()}/packages/provider-registry/data/providers.json`)
  const preset = registry.providers.find((entry) => entry.id === 'ainestra')
  if (!preset) {
    throw new Error('Expected ainestra preset in provider registry')
  }
  return makeProvider({
    id: 'ainestra',
    presetProviderId: 'ainestra',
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

describe('Ainestra Cloud multi-protocol discovery and endpoint routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getRotatedApiKeyMock.mockReturnValue('sk-ainestra-test')
    resolveApiKeyMock.mockReturnValue({
      value: 'sk-ainestra-test',
      apiKeySelection: { attribution: 'unknown' }
    })
    getAuthConfigMock.mockReturnValue(null)
  })

  it('discovers mixed-platform models via /v1/models and preserves /v1/messages when default switches to Gemini', async () => {
    const mixedCatalog = {
      value: {
        data: [
          { id: 'claude-kiro/claude-sonnet-4-6', platform: 'anthropic', owned_by: 'anthropic' },
          { id: 'gemini-3.8-flash', platform: 'gemini', owned_by: 'google' },
          { id: 'gpt-6.2-sol', platform: 'openai', owned_by: 'openai' }
        ]
      }
    }
    aiSdkGetFromApiMock.mockResolvedValue(mixedCatalog)

    // 1. Discover under the stock configuration (openai-chat-completions default)
    const stockProvider = buildAinestraProvider()
    const initialListing = await listModels(stockProvider)
    expect(aiSdkGetFromApiMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://api.ainestracloud.com/v1/models' })
    )

    const claudeModel = initialListing.models.find((m) => m.apiModelId === 'claude-kiro/claude-sonnet-4-6')
    const geminiModel = initialListing.models.find((m) => m.apiModelId === 'gemini-3.8-flash')
    const openaiModel = initialListing.models.find((m) => m.apiModelId === 'gpt-6.2-sol')

    expect(claudeModel?.endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
    expect(geminiModel?.endpointTypes).toEqual([ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT])
    expect(openaiModel?.endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES])

    // 2. Switch defaultChatEndpoint to Google Generate Content and refresh discovery:
    // ainestraFetcher must still win ahead of geminiFetcher and call /v1/models (not /v1beta/models).
    aiSdkGetFromApiMock.mockClear()
    const geminiDefaultProvider = buildAinestraProvider({
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })
    const refreshedListing = await listModels(geminiDefaultProvider)
    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(1)
    expect(aiSdkGetFromApiMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://api.ainestracloud.com/v1/models' })
    )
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

    const responsesDefaultProvider = buildAinestraProvider({
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES
    })
    const responsesConfig = await providerToAiSdkConfig(
      responsesDefaultProvider,
      toPersistedModel(openaiModel!, { endpointTypes: undefined })
    )
    expect(responsesConfig.providerId).toBe('open-responses')
    expect(responsesConfig.providerSettings).toMatchObject({ url: 'https://api.ainestracloud.com/v1/responses' })
  })
})
