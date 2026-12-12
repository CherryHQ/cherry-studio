import type * as AiSdkProviderUtils from '@ai-sdk/provider-utils'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Use bundled registry data rather than the application mock's /mock paths.
vi.mock('@main/data/services/utils/registryDataPaths', () => ({
  resolveRegistryPaths: () => ({
    models: `${process.cwd()}/packages/provider-registry/data/models.json`,
    providers: `${process.cwd()}/packages/provider-registry/data/providers.json`,
    providerModels: `${process.cwd()}/packages/provider-registry/data/provider-models.json`
  })
}))

import type * as CustomFetchModule from '@main/ai/utils/customFetch'
import type * as ProviderRegistryModule from '@main/data/services/ProviderRegistryService'
import { ENDPOINT_TYPE, type EndpointType, MODALITY, MODEL_CAPABILITY } from '@shared/data/types/model'

import lmStudioModels from '../../__tests__/fixtures/lmstudio-models.json'
import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { resolveEffectiveEndpoint } from '../endpoint'
import { DEFAULT_VERTEX_MODEL_PUBLISHERS } from '../listModels/vertex'
import { AIHubMixModelsResponseSchema } from '../listModelsSchemas'

// The fetchers resolve the rotated API key (and, for Vertex, the iam-gcp auth
// config + signed auth headers) off main-process singletons, then perform the
// HTTP call through @ai-sdk/provider-utils' getFromApi. Mock all of them at the
// module boundary: ProviderService / VertexAiService to avoid the DB and signing,
// and provider-utils' getFromApi to capture the exact { url, headers } passed.
const {
  getRotatedApiKeyMock,
  getAuthConfigMock,
  getAuthHeadersMock,
  getCopilotTokenMock,
  aiSdkGetFromApiMock,
  aiSdkPostJsonToApiMock,
  isRegistryProviderMock
} = vi.hoisted(() => ({
  getRotatedApiKeyMock: vi.fn<(providerId: string) => string>(),
  getAuthConfigMock: vi.fn(),
  getAuthHeadersMock: vi.fn(),
  getCopilotTokenMock: vi.fn(),
  aiSdkGetFromApiMock: vi.fn(),
  aiSdkPostJsonToApiMock: vi.fn(),
  isRegistryProviderMock: vi.fn<(providerId: string) => boolean>()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    getRotatedApiKey: getRotatedApiKeyMock,
    getAuthConfig: getAuthConfigMock
  }
}))

vi.mock('@main/data/services/ProviderRegistryService', async (importOriginal) => {
  const actual = await importOriginal<typeof ProviderRegistryModule>()
  return {
    providerRegistryService: {
      resolveModel: actual.providerRegistryService.resolveModel.bind(actual.providerRegistryService),
      isRegistryProvider: isRegistryProviderMock,
      getProviderPreset: () => ({
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://router.huggingface.co/v1' }
        }
      })
    }
  }
})

vi.mock('@main/services/VertexAiService', () => ({
  vertexAiService: {
    getAuthHeaders: getAuthHeadersMock
  }
}))

vi.mock('@main/services/CopilotService', () => ({
  copilotService: {
    getToken: getCopilotTokenMock
  }
}))

// Listing issues its HTTP through `customFetch` (Electron `net.fetch`, the Chromium stack),
// which has no Chromium behind it under Vitest: delegate to Node's fetch so a test that
// stubs the fetch global still sees the request.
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
    getFromApi: aiSdkGetFromApiMock,
    postJsonToApi: aiSdkPostJsonToApiMock
  }
})

// Import the SUT after the mocks are declared.
const { listModels } = await import('../listModels')

beforeEach(() => {
  vi.clearAllMocks()
  getRotatedApiKeyMock.mockReturnValue('AIza-secret-key')
  isRegistryProviderMock.mockImplementation((providerId) => providerId === 'openai')
  getCopilotTokenMock.mockResolvedValue({ token: 'copilot-token' })
  aiSdkPostJsonToApiMock.mockResolvedValue({ value: {} })
  // listModels' getFromApi wrapper reads `value` off the provider-utils result.
  aiSdkGetFromApiMock.mockResolvedValue({
    value: {
      models: [{ name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash', description: 'fast' }]
    }
  })
})

function makeGeminiProvider() {
  return makeProvider({
    id: 'gemini',
    defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
    endpointConfigs: {
      [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta'
      }
    }
  })
}

describe('listModels — default grouping', () => {
  it('surfaces strict listing errors without writing provider error details to logs', async () => {
    const apiKey = 'sk-should-not-reach-logs'
    const provider = makeProvider({
      id: 'openai',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://models.example.com/v1' }
      }
    })
    aiSdkGetFromApiMock.mockRejectedValueOnce(new Error(`Unauthorized for ${apiKey}`))

    await expect(listModels(provider, undefined, { throwOnError: true })).rejects.toThrow(`Unauthorized for ${apiKey}`)
    expect(JSON.stringify(mockMainLoggerService.error.mock.calls)).not.toContain(apiKey)
  })

  it.each(['7f8b0f84-36d1-45ec-9f49-0bfb535ab38d', 'opencode'])(
    'derives model-family groups instead of using provider id %s',
    async (providerId) => {
      aiSdkGetFromApiMock.mockResolvedValue({
        value: {
          data: [
            { id: 'deepseek-v4-pro', owned_by: providerId },
            { id: 'glm-5.2', owned_by: providerId },
            { id: 'grok-4.5', owned_by: providerId }
          ]
        }
      })
      const provider = makeProvider({
        id: providerId,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://models.example.com/v1' }
        }
      })

      const { models } = await listModels(provider)

      expect(models.map((model) => model.group)).toEqual(['deepseek', 'glm', 'grok'])
      expect(models.map((model) => model.group)).not.toContain(providerId)
    }
  )
})

describe('AIHubMix model list response', () => {
  it('accepts null pricing without dropping the model', () => {
    const response = AIHubMixModelsResponseSchema.parse({
      data: [{ model_id: 'media-model', pricing: null }]
    })

    expect(response.data).toHaveLength(1)
    expect(response.data[0]).toMatchObject({ model_id: 'media-model', pricing: null })
  })
})

describe('listModels — malformed OpenAI-compatible rows', () => {
  it.each([
    {
      name: 'OpenRouter',
      providerId: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      responses: [
        { data: [{ id: 'openrouter-chat' }], skippedModelCount: 1 },
        { data: [{ id: 'openrouter-embedding' }], skippedModelCount: 2 },
        { data: [{ id: 'openrouter-image' }], skippedModelCount: 3 },
        { data: [{ id: 'openrouter-reranker' }], skippedModelCount: 4 }
      ],
      expectedModelIds: ['openrouter-chat', 'openrouter-embedding', 'openrouter-image', 'openrouter-reranker'],
      expectedSkippedModelCount: 10
    },
    {
      name: 'PPIO',
      providerId: 'ppio',
      baseUrl: 'https://api.ppio.com/v1',
      responses: [
        { data: [{ id: 'ppio-chat' }], skippedModelCount: 1 },
        { data: [{ id: 'ppio-embedding' }], skippedModelCount: 2 },
        { data: [{ id: 'ppio-reranker' }], skippedModelCount: 3 }
      ],
      expectedModelIds: ['ppio-chat', 'ppio-embedding', 'ppio-reranker'],
      expectedSkippedModelCount: 6
    },
    {
      name: 'Jina',
      providerId: 'jina',
      baseUrl: 'https://api.jina.ai',
      responses: [{ data: [{ id: 'jina-ai/jina-valid' }], skippedModelCount: 2 }],
      expectedModelIds: ['jina-valid'],
      expectedSkippedModelCount: 2
    },
    {
      name: 'OpenAI',
      providerId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      responses: [{ data: [{ id: 'gpt-4o' }], skippedModelCount: 2 }],
      expectedModelIds: ['gpt-4o'],
      expectedSkippedModelCount: 2
    },
    {
      name: 'generic fallback',
      providerId: 'custom-openai-compatible',
      baseUrl: 'https://models.example.com/v1',
      responses: [{ data: [{ id: 'fallback-valid' }], skippedModelCount: 2 }],
      expectedModelIds: ['fallback-valid'],
      expectedSkippedModelCount: 2
    }
  ])(
    'keeps valid $name models and emits one aggregate warning',
    async ({ providerId, baseUrl, responses, expectedModelIds, expectedSkippedModelCount }) => {
      const provider = makeProvider({
        id: providerId,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl }
        }
      })
      let responseIndex = 0
      aiSdkGetFromApiMock.mockImplementation(() => Promise.resolve({ value: responses[responseIndex++] }))

      const { models } = await listModels(provider)

      expect(models.map((model) => model.apiModelId)).toEqual(expectedModelIds)
      expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(responses.length)
      expect(
        mockMainLoggerService.warn.mock.calls.filter(
          ([message]) => message === 'Skipped malformed OpenAI-compatible model entries'
        )
      ).toEqual([
        [
          'Skipped malformed OpenAI-compatible model entries',
          { providerId: provider.id, skippedModelCount: expectedSkippedModelCount }
        ]
      ])
    }
  )
})

describe('listModels — TokenDance protocol routing', () => {
  function makeTokenDanceProvider(id = 'tokendance') {
    return makeProvider({
      id,
      ...(id === 'tokendance' ? {} : { presetProviderId: 'tokendance' }),
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://tokendance.space/gateway',
          modelsApiUrls: { default: 'https://tokendance.space/gateway/v1/models' }
        }
      }
    })
  }

  it('maps supported_protocols to the endpoints each model can actually use', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          {
            id: 'gpt-5.2',
            name: 'GPT 5.2',
            description: 'Multi-protocol model',
            context_length: 400000,
            supported_protocols: ['openai:chat-completions', 'anthropic:messages', 'openai:responses']
          },
          { id: 'text-embedding-3-small', supported_protocols: ['openai:embeddings'] },
          { id: 'gpt-image-1', supported_protocols: ['openai:image-generations'] },
          { id: 'gemini-3-pro', supported_protocols: ['gemini:generate-content'] },
          { id: 'seedance-1-5-pro', supported_protocols: ['ark:video-generation'] }
        ]
      }
    })

    const { models } = await listModels(makeTokenDanceProvider())

    expect(models).toHaveLength(4)
    expect(models[0]).toMatchObject({
      apiModelId: 'gpt-5.2',
      name: 'GPT 5.2',
      description: 'Multi-protocol model',
      contextWindow: 400000,
      endpointTypes: [
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        ENDPOINT_TYPE.OPENAI_RESPONSES
      ],
      capabilities: []
    })
    expect(models[1]).toMatchObject({
      endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS],
      capabilities: [MODEL_CAPABILITY.EMBEDDING]
    })
    expect(models[2]).toMatchObject({
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
    })
    expect(models[3]).toMatchObject({ endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT] })
    expect(models.some((model) => model.apiModelId === 'seedance-1-5-pro')).toBe(false)

    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string; headers: Record<string, string> }
    expect(call.url).toBe('https://tokendance.space/gateway/v1/models')
    expect(new Headers(call.headers).get('x-app-url')).toBe('app://cherryai.com.cn')
  })

  it('uses the TokenDance fetcher for copied providers', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [{ id: 'claude-opus-4-1', supported_protocols: ['anthropic:messages'] }]
      }
    })

    const { models } = await listModels(makeTokenDanceProvider('97bd7816-e47f-47ba-b20f-6cbf6de38960'))

    expect(models[0].endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
  })
})

describe('listModels — LM Studio', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(async () => {
    const actual = await vi.importActual<typeof AiSdkProviderUtils>('@ai-sdk/provider-utils')
    fetchMock.mockReset()
    aiSdkGetFromApiMock.mockImplementation((options) => actual.getFromApi({ ...options, fetch: fetchMock }))
  })

  function makeLmStudioProvider(baseUrl = 'http://lmstudio.test:1234') {
    return makeProvider({
      id: 'lmstudio',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl }
      }
    })
  }

  it('imports unloaded chat and embedding models from the native v1 response', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(lmStudioModels))

    const { models } = await listModels(makeLmStudioProvider(), undefined, { throwOnError: true })

    expect(models).toHaveLength(2)
    expect(models[0]).toMatchObject({
      apiModelId: 'qwen2.5-0.5b-instruct',
      name: 'Qwen2.5 0.5B Instruct',
      ownedBy: 'lmstudio-community',
      contextWindow: 32768,
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    })
    expect(models[1]).toMatchObject({
      apiModelId: 'text-embedding-nomic-embed-text-v1.5',
      name: 'Nomic Embed Text v1.5',
      contextWindow: 2048,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS],
      capabilities: [MODEL_CAPABILITY.EMBEDDING]
    })
    expect(fetchMock.mock.calls[0][0]).toBe('http://lmstudio.test:1234/api/v1/models')
  })

  it('keeps native vision capability and tolerates absent optional metadata', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        models: [
          { key: 'qwen2-vl-7b-instruct', type: 'llm', capabilities: { vision: true } },
          {
            key: 'custom-model',
            display_name: null,
            type: null,
            publisher: null,
            max_context_length: null,
            capabilities: null
          }
        ]
      })
    )

    const { models } = await listModels(makeLmStudioProvider(), undefined, { throwOnError: true })

    expect(models).toHaveLength(2)
    expect(models[0]).toMatchObject({ capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] })
    expect(models[0].endpointTypes).toBeUndefined()
    expect(models[1]).toMatchObject({ apiModelId: 'custom-model', name: 'custom-model', capabilities: [] })
  })

  it('maps trained_for_tool_use to the function-call capability, keeping embeddings excluded', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        models: [
          { key: 'tool-model', type: 'llm', capabilities: { trained_for_tool_use: true } },
          {
            key: 'vision-tool-model',
            type: 'llm',
            capabilities: { vision: true, trained_for_tool_use: true }
          },
          { key: 'plain-model', type: 'llm', capabilities: { trained_for_tool_use: false } },
          { key: 'embed-model', type: 'embedding' }
        ]
      })
    )

    const { models } = await listModels(makeLmStudioProvider(), undefined, { throwOnError: true })

    expect(models).toHaveLength(4)
    expect(models[0]).toMatchObject({ capabilities: [MODEL_CAPABILITY.FUNCTION_CALL] })
    expect(models[1]).toMatchObject({
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    expect(models[2]).toMatchObject({ capabilities: [] })
    expect(models[3].capabilities).not.toContain(MODEL_CAPABILITY.FUNCTION_CALL)
  })

  it.each([
    'http://lmstudio.test:1234',
    'http://lmstudio.test:1234/api/v0',
    'http://lmstudio.test:1234/api/v1/',
    'http://lmstudio.test:1234/v1/',
    'http://lmstudio.test:1234#'
  ])('imports from the legacy endpoint when native v1 is unavailable at %s', async (baseUrl) => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'Not Found' } }, { status: 404 }))
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'granite-3.0-2b-instruct' }] }))

    const { models } = await listModels(makeLmStudioProvider(baseUrl), undefined, { throwOnError: true })

    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ apiModelId: 'granite-3.0-2b-instruct' })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'http://lmstudio.test:1234/api/v1/models',
      'http://lmstudio.test:1234/v1/models'
    ])
  })
})

describe('listModels — Ollama capabilities', () => {
  function makeOllamaProvider() {
    return makeProvider({
      id: 'ollama',
      defaultChatEndpoint: ENDPOINT_TYPE.OLLAMA_CHAT,
      endpointConfigs: {
        [ENDPOINT_TYPE.OLLAMA_CHAT]: { baseUrl: 'http://ollama.test:11434' }
      }
    })
  }

  it('maps native thinking support to the reasoning capability without declaring controls', async () => {
    aiSdkGetFromApiMock.mockResolvedValueOnce({
      value: {
        models: [
          {
            name: 'qwen3:32b-q4_K_M',
            capabilities: ['completion', 'tools', 'thinking'],
            details: { family: 'qwen3' }
          },
          {
            name: 'qwen3-embedding:4b',
            capabilities: ['embedding'],
            details: { family: 'qwen3' }
          }
        ]
      }
    })

    const { models } = await listModels(makeOllamaProvider())

    expect(models[0]).toMatchObject({
      apiModelId: 'qwen3:32b-q4_K_M',
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL]
    })
    expect(models[0].reasoning).toBeUndefined()
    expect(models[1]).toMatchObject({
      apiModelId: 'qwen3-embedding:4b',
      capabilities: [MODEL_CAPABILITY.EMBEDDING]
    })
    expect(models[1].reasoning).toBeUndefined()
    expect(aiSdkGetFromApiMock.mock.calls[0][0]).toMatchObject({
      url: 'http://ollama.test:11434/api/tags'
    })
  })

  it.each([
    {
      label: 'embedding support for a non-catalog name',
      nativeModel: { name: 'acme-retriever:latest', capabilities: ['embedding'] },
      expected: [MODEL_CAPABILITY.EMBEDDING]
    },
    {
      label: 'chat-only support without embedding',
      nativeModel: { name: 'llama3', capabilities: ['completion'] },
      expected: []
    },
    {
      label: 'omitted capabilities without inventing flags',
      nativeModel: { name: 'unclassified:latest' },
      expected: []
    },
    {
      label: 'unknown flags without inventing capabilities',
      nativeModel: { name: 'future:latest', capabilities: ['future-capability'] },
      expected: []
    },
    {
      label: 'additive capabilities in deterministic order',
      nativeModel: {
        name: 'multitask:latest',
        capabilities: ['embedding', 'tools', 'thinking', 'completion', 'future-capability']
      },
      expected: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.EMBEDDING]
    }
  ])('lists a model with $label', async ({ nativeModel, expected }) => {
    aiSdkGetFromApiMock.mockResolvedValueOnce({ value: { models: [nativeModel] } })

    const { models } = await listModels(makeOllamaProvider())

    expect(models).toHaveLength(1)
    expect(models[0].apiModelId).toBe(nativeModel.name)
    expect(models[0].capabilities).toEqual(expected)
  })

  it('maps the tools flag to the function-call capability without thinking', async () => {
    aiSdkGetFromApiMock.mockResolvedValueOnce({
      value: {
        models: [
          { name: 'llama3.1:8b', capabilities: ['completion', 'tools'] },
          { name: 'mistral:7b', capabilities: ['completion'] }
        ]
      }
    })

    const { models } = await listModels(makeOllamaProvider())

    expect(models[0]).toMatchObject({ capabilities: [MODEL_CAPABILITY.FUNCTION_CALL] })
    expect(models[1]).toMatchObject({ capabilities: [] })
  })

  it('reads the trained context window from /api/show so num_ctx is not left at Ollama default', async () => {
    // /api/tags carries no context length; without this the model has no contextWindow and no
    // num_ctx is sent, leaving Ollama to size by VRAM — 4k below 24 GiB, which an agent's tool
    // preamble overruns on its own (#18643).
    aiSdkGetFromApiMock.mockResolvedValueOnce({
      value: { models: [{ name: 'qwen3:32b', capabilities: ['completion', 'tools'] }] }
    })
    aiSdkPostJsonToApiMock.mockResolvedValueOnce({
      value: { model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 } }
    })

    const { models } = await listModels(makeOllamaProvider())

    expect(models[0]).toMatchObject({ apiModelId: 'qwen3:32b', contextWindow: 40960 })
    expect(aiSdkPostJsonToApiMock.mock.calls[0][0]).toMatchObject({
      url: 'http://ollama.test:11434/api/show',
      body: { model: 'qwen3:32b' }
    })
  })

  it('still lists a model whose /api/show call fails', async () => {
    aiSdkGetFromApiMock.mockResolvedValueOnce({
      value: { models: [{ name: 'qwen3:32b', capabilities: ['completion'] }] }
    })
    aiSdkPostJsonToApiMock.mockRejectedValueOnce(new Error('connection refused'))

    const { models } = await listModels(makeOllamaProvider())

    expect(models).toHaveLength(1)
    expect(models[0].contextWindow).toBeUndefined()
  })

  it('ignores a context length that does not match the reported architecture', async () => {
    aiSdkGetFromApiMock.mockResolvedValueOnce({
      value: { models: [{ name: 'qwen3:32b', capabilities: ['completion'] }] }
    })
    aiSdkPostJsonToApiMock.mockResolvedValueOnce({
      value: { model_info: { 'general.architecture': 'qwen3', 'llama.context_length': 8192 } }
    })

    const { models } = await listModels(makeOllamaProvider())

    expect(models[0].contextWindow).toBeUndefined()
  })
})

describe('listModels — geminiFetcher API key transport', () => {
  it('rejects a repeated page token instead of treating a partial catalog as complete', async () => {
    const page = { value: { models: [], nextPageToken: 'same-page' } }
    aiSdkGetFromApiMock.mockResolvedValueOnce(page).mockResolvedValueOnce(page)
    await expect(listModels(makeGeminiProvider(), undefined, { throwOnError: true })).rejects.toThrow(
      'repeated page token'
    )
  })

  it('passes the API key via the x-goog-api-key header, never the ?key= query (REGRESSION)', async () => {
    const provider = makeGeminiProvider()

    await listModels(provider)

    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(1)
    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string; headers: Record<string, string> }

    // The key must NOT leak into the URL (it would be logged via APICallError.url).
    expect(call.url).not.toContain('AIza-secret-key')
    expect(call.url).not.toContain('key=')
    expect(call.url).toBe('https://generativelanguage.googleapis.com/v1beta/models')

    // The key travels in the header instead.
    expect(call.headers['x-goog-api-key']).toBe('AIza-secret-key')
  })

  it('merges provider extraHeaders over application defaults case-insensitively', async () => {
    const provider = makeProvider({
      id: 'gemini',
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      endpointConfigs: {
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta'
        }
      },
      settings: {
        extraHeaders: { 'http-referer': 'https://provider.example', 'X-Custom': 'on' }
      }
    })

    await listModels(provider)

    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { headers: Record<string, string> }
    const headers = new Headers(call.headers)
    expect(headers.get('x-goog-api-key')).toBe('AIza-secret-key')
    expect(headers.get('x-custom')).toBe('on')
    expect(headers.get('http-referer')).toBe('https://provider.example')
    expect(Object.keys(call.headers).filter((name) => name.toLowerCase() === 'http-referer')).toHaveLength(1)
  })

  it('maps the listed models, stripping the models/ prefix from the id', async () => {
    const provider = makeGeminiProvider()

    const { models } = await listModels(provider)

    expect(models).toHaveLength(1)
    expect(models[0].apiModelId).toBe('gemini-2.0-flash')
    expect(models[0].name).toBe('Gemini 2.0 Flash')
  })

  it.each(['embedContent', 'batchEmbedContents', 'asyncBatchEmbedContent'])(
    'identifies unregistered embedding models from %s support',
    async (method) => {
      aiSdkGetFromApiMock.mockResolvedValue({
        value: {
          models: [
            { name: 'models/gemini-embedding-2-preview', supportedGenerationMethods: [method, 'countTokens'] },
            { name: 'models/new-vector-model', supportedGenerationMethods: [method] }
          ]
        }
      })

      const { models } = await listModels(makeGeminiProvider())

      expect(models).toHaveLength(2)
      for (const model of models) {
        expect(model.capabilities).toEqual([MODEL_CAPABILITY.EMBEDDING])
        expect(model.outputModalities).toEqual([MODALITY.VECTOR])
        expect(model.supportsStreaming).toBe(false)
      }
    }
  )

  it('classifies image prediction and content generation', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        models: [
          { name: 'models/new-image-model', supportedGenerationMethods: ['predict'] },
          { name: 'models/new-chat-model', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/batch-chat-model', supportedGenerationMethods: ['batchGenerateContent'] }
        ]
      }
    })

    const { models } = await listModels(makeGeminiProvider())

    expect(models).toHaveLength(3)
    expect(models[0]).toMatchObject({
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      outputModalities: [MODALITY.IMAGE],
      supportsStreaming: false
    })
    for (const model of models.slice(1)) {
      expect(model.capabilities).toEqual([])
      expect(model.supportsStreaming).toBe(true)
    }
  })

  it('omits models whose advertised methods have no supported generation path', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        models: [
          { name: 'models/answer-only', supportedGenerationMethods: ['generateAnswer'] },
          { name: 'models/tokens-only', supportedGenerationMethods: ['countTokens'] },
          { name: 'models/music', supportedGenerationMethods: ['bidiGenerateMusic'] },
          { name: 'models/live', supportedGenerationMethods: ['generateContent', 'bidiGenerateContent'] }
        ]
      }
    })

    expect((await listModels(makeGeminiProvider())).models).toEqual([])
  })

  it.each([
    { supportedGenerationMethods: undefined },
    { supportedGenerationMethods: [] },
    { supportedGenerationMethods: ['generateContent', 'countTokens'] }
  ])(
    'does not infer embedding without an embedding method: $supportedGenerationMethods',
    async ({ supportedGenerationMethods }) => {
      aiSdkGetFromApiMock.mockResolvedValue({
        value: { models: [{ name: 'models/embedding-in-name-only', supportedGenerationMethods }] }
      })

      const { models } = await listModels(makeGeminiProvider())

      expect(models).toHaveLength(1)
      expect(models[0].capabilities).not.toContain(MODEL_CAPABILITY.EMBEDDING)
      expect(models[0].outputModalities).toBeUndefined()
    }
  )

  it('drops audio and video generation models, keeping chat, image, and embedding models', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        models: [
          {
            name: 'models/gemini-2.0-flash',
            displayName: 'Gemini 2.0 Flash',
            supportedGenerationMethods: ['generateContent', 'countTokens']
          },
          {
            name: 'models/gemini-2.5-flash-image',
            displayName: 'Gemini 2.5 Flash Image',
            supportedGenerationMethods: ['generateContent', 'countTokens']
          },
          {
            name: 'models/imagen-4.0-generate-001',
            displayName: 'Imagen 4',
            supportedGenerationMethods: ['predict']
          },
          {
            name: 'models/gemini-embedding-001',
            displayName: 'Gemini Embedding 001',
            supportedGenerationMethods: ['embedContent', 'countTokens']
          },
          {
            name: 'models/veo-3.1-generate-preview',
            displayName: 'Veo 3.1',
            supportedGenerationMethods: ['predictLongRunning']
          },
          {
            name: 'models/gemini-2.5-flash-preview-tts',
            displayName: 'Gemini 2.5 Flash TTS',
            supportedGenerationMethods: ['countTokens', 'generateContent']
          },
          {
            name: 'models/gemini-2.5-flash-native-audio-dialog',
            displayName: 'Gemini Native Audio',
            supportedGenerationMethods: ['countTokens', 'bidiGenerateContent']
          }
        ]
      }
    })

    const { models } = await listModels(makeGeminiProvider())

    expect(models.map((m) => m.apiModelId)).toEqual([
      'gemini-2.0-flash',
      'gemini-2.5-flash-image',
      'imagen-4.0-generate-001',
      'gemini-embedding-001'
    ])
  })
})

describe('listModels — openAIFetcher (official OpenAI provider, audio/video filtering)', () => {
  function makeOpenAIProvider() {
    return makeProvider({
      id: 'openai',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com/v1' }
      }
    })
  }

  it('drops audio/video models (tts/whisper/transcribe/audio/realtime/sora), keeping chat, image, embedding, and moderation', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          { id: 'gpt-4o' },
          { id: 'o3' },
          { id: 'gpt-image-1' },
          { id: 'dall-e-3' },
          { id: 'text-embedding-3-large' },
          { id: 'omni-moderation-latest' },
          { id: 'tts-1' },
          { id: 'gpt-4o-mini-tts' },
          { id: 'whisper-1' },
          { id: 'gpt-4o-transcribe' },
          { id: 'gpt-4o-realtime-preview' },
          { id: 'gpt-4o-audio-preview' },
          { id: 'sora-2' }
        ]
      }
    })

    const { models } = await listModels(makeOpenAIProvider())

    expect(models.map((m) => m.apiModelId)).toEqual([
      'gpt-4o',
      'o3',
      'gpt-image-1',
      'dall-e-3',
      'text-embedding-3-large',
      'omni-moderation-latest'
    ])
  })

  it('applies the audio/video filter to copied OpenAI providers that keep presetProviderId but get a uuid id (REGRESSION)', async () => {
    const copiedOpenAIProvider = makeProvider({
      id: '550e8400-e29b-41d4-a716-446655440000',
      presetProviderId: 'openai',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com/v1' }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [{ id: 'gpt-4o' }, { id: 'tts-1' }, { id: 'whisper-1' }, { id: 'sora-2' }]
      }
    })

    const { models } = await listModels(copiedOpenAIProvider)

    expect(models.map((m) => m.apiModelId)).toEqual(['gpt-4o'])
  })
})

describe('listModels — anthropicFetcher (x-api-key + anthropic-version transport)', () => {
  function makeAnthropicProvider() {
    return makeProvider({
      id: 'anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com' }
      }
    })
  }

  it('hits /v1/models with x-api-key + anthropic-version, never Authorization: Bearer', async () => {
    getRotatedApiKeyMock.mockReturnValue('sk-ant-secret')
    aiSdkGetFromApiMock.mockResolvedValue({
      value: { data: [{ id: 'claude-opus-4-8', display_name: 'Claude Opus 4.8' }] }
    })

    const { models } = await listModels(makeAnthropicProvider())

    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(1)
    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string; headers: Record<string, string> }
    expect(new URL(call.url).pathname).toBe('/v1/models')
    expect(call.headers['x-api-key']).toBe('sk-ant-secret')
    expect(call.headers['anthropic-version']).toBe('2023-06-01')
    expect(call.headers.Authorization).toBeUndefined()

    expect(models).toHaveLength(1)
    expect(models[0].apiModelId).toBe('claude-opus-4-8')
    expect(models[0].name).toBe('Claude Opus 4.8')
    expect(models[0].ownedBy).toBe('anthropic')
  })

  it('routes copied Anthropic providers (uuid id + presetProviderId) through the Anthropic fetcher (REGRESSION)', async () => {
    const copied = makeProvider({
      id: 'a1b2c3d4-e5f6-7089-1234-56789abcdef0',
      presetProviderId: 'anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com' }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValue({
      value: { data: [{ id: 'claude-opus-4-8' }, { id: 'claude-opus-4-8' }] }
    })

    const { models } = await listModels(copied)

    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { headers: Record<string, string> }
    expect(call.headers['anthropic-version']).toBe('2023-06-01')
    // dedup keeps a single entry for the repeated id
    expect(models.map((m) => m.apiModelId)).toEqual(['claude-opus-4-8'])
  })
})

describe('listModels — copilotFetcher (preset-aware routing)', () => {
  it('routes copied Copilot providers (uuid id + presetProviderId) through the Copilot fetcher and its audio filter (REGRESSION)', async () => {
    const copiedCopilotProvider = makeProvider({
      id: 'c1a2b3c4-d5e6-7f80-9012-3456789abcde',
      presetProviderId: 'copilot',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.githubcopilot.com' }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [{ id: 'gpt-4o' }, { id: 'tts-1' }, { id: 'whisper-1' }]
      }
    })

    const { models } = await listModels(copiedCopilotProvider)

    expect(getCopilotTokenMock).toHaveBeenCalledTimes(1)
    expect(models.map((m) => m.apiModelId)).toEqual(['gpt-4o'])
  })
})

describe('listModels — ppioFetcher capability mapping', () => {
  it('keeps only RERANK when the same model id appears in chat and reranker endpoints', async () => {
    const provider = makeProvider({
      id: 'ppio',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.ppio.com/v1' }
      }
    })
    aiSdkGetFromApiMock.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/models?model_type=embedding')) {
        return Promise.resolve({ value: { data: [{ id: 'ppio-embedding' }] } })
      }
      if (url.endsWith('/models?model_type=reranker')) {
        return Promise.resolve({
          value: {
            data: [
              {
                id: 'ppio-reranker',
                owned_by: 'ppio-rerank',
                name: 'PPIO Rerank Pro',
                description: 'Reranker endpoint metadata',
                group: 'rerankers'
              }
            ]
          }
        })
      }
      return Promise.resolve({ value: { data: [{ id: 'ppio-chat' }, { id: 'ppio-reranker' }] } })
    })

    const { models } = await listModels(provider)
    const chatModel = models.find((model) => model.apiModelId === 'ppio-chat')
    const rerankerModel = models.find((model) => model.apiModelId === 'ppio-reranker')

    expect(chatModel?.capabilities).not.toContain(MODEL_CAPABILITY.RERANK)
    expect(rerankerModel?.capabilities).toContain(MODEL_CAPABILITY.RERANK)
    expect(rerankerModel?.ownedBy).toBeUndefined()
    expect(rerankerModel?.name).toBe('ppio-reranker')
    expect(rerankerModel?.description).toBeUndefined()
    expect(rerankerModel?.group).toBe('ppio')
  })
})

describe('listModels — openRouterFetcher image models', () => {
  function makeOpenRouterProvider() {
    return makeProvider({
      id: 'openrouter',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          adapterFamily: 'openrouter',
          baseUrl: 'https://openrouter.ai/api/v1/',
          modelsApiUrls: {
            default: 'https://openrouter.example/models',
            embedding: 'https://openrouter.example/embeddings/models',
            image: 'https://openrouter.example/images/models',
            reranker: 'https://openrouter.example/rerank/models'
          }
        },
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: {
          adapterFamily: 'openrouter',
          baseUrl: 'https://openrouter.ai/api/v1/'
        }
      }
    })
  }

  it('unions the dedicated image catalog and marks duplicate image models for image routing', async () => {
    const provider = makeOpenRouterProvider()
    aiSdkGetFromApiMock.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/rerank/models')) {
        return Promise.resolve({ value: { data: [] } })
      }
      if (url.endsWith('/embeddings/models')) {
        return Promise.resolve({ value: { data: [{ id: 'openai/text-embedding-3-small' }] } })
      }
      if (url.endsWith('/images/models')) {
        return Promise.resolve({
          value: {
            data: [
              { id: 'openai/gpt-image-2', name: 'OpenAI: GPT Image 2' },
              { id: 'sourceful/riverflow-v2.5-fast', name: 'Sourceful: Riverflow V2.5 Fast' }
            ]
          }
        })
      }
      return Promise.resolve({ value: { data: [{ id: 'anthropic/claude-sonnet-4' }, { id: 'openai/gpt-image-2' }] } })
    })

    const { models } = await listModels(provider)

    expect(aiSdkGetFromApiMock.mock.calls.map(([call]) => call.url)).toEqual([
      'https://openrouter.example/models',
      'https://openrouter.example/embeddings/models',
      'https://openrouter.example/images/models',
      'https://openrouter.example/rerank/models'
    ])
    expect(models.map((model) => model.apiModelId)).toEqual([
      'anthropic/claude-sonnet-4',
      'openai/gpt-image-2',
      'openai/text-embedding-3-small',
      'sourceful/riverflow-v2.5-fast'
    ])
    expect(models.find((model) => model.apiModelId === 'openai/gpt-image-2')).toMatchObject({
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
    })
    expect(models.find((model) => model.apiModelId === 'sourceful/riverflow-v2.5-fast')).toMatchObject({
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
      name: 'Sourceful: Riverflow V2.5 Fast'
    })
  })

  it('keeps the primary and embedding catalogs when the image catalog fails in strict sync mode', async () => {
    const apiKey = 'sk-should-not-reach-logs'
    const provider = makeOpenRouterProvider()
    aiSdkGetFromApiMock.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/rerank/models')) {
        return Promise.resolve({ value: { data: [] } })
      }
      if (url.endsWith('/images/models')) {
        return Promise.reject(new Error(`image catalog unavailable for ${apiKey}`))
      }
      if (url.endsWith('/embeddings/models')) {
        return Promise.resolve({ value: { data: [{ id: 'openai/text-embedding-3-small' }] } })
      }
      return Promise.resolve({ value: { data: [{ id: 'anthropic/claude-sonnet-4' }] } })
    })

    await expect(listModels(provider, undefined, { throwOnError: true })).resolves.toEqual({
      models: [
        expect.objectContaining({ apiModelId: 'anthropic/claude-sonnet-4' }),
        expect.objectContaining({ apiModelId: 'openai/text-embedding-3-small' })
      ]
    })
    expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toContain(apiKey)
  })

  it('preserves chat-capable Jev Router without filtering unrelated model names', async () => {
    const provider = makeOpenRouterProvider()
    const chatIds = ['typesafe/jev-router', 'other/jev-chat', 'vendor/jevil', 'TYPESAFE/JEV-ROUTER']
    aiSdkGetFromApiMock.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/embeddings/models') || url.endsWith('/images/models')) {
        return Promise.resolve({ value: { data: [] } })
      }
      return Promise.resolve({
        value: {
          data: [
            ...chatIds,
            'typesafe/jev-1.13',
            '~typesafe/jev-latest',
            'TYPESAFE/JEV-1.13',
            '~TYPESAFE/JEV-LATEST'
          ].map((id) => ({ id }))
        }
      })
    })

    const { models } = await listModels(provider)

    expect(models.map((model) => model.apiModelId)).toEqual(chatIds)
  })

  it('excludes Jev decision-only models from the chat listing', async () => {
    const provider = makeOpenRouterProvider()
    aiSdkGetFromApiMock.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/embeddings/models')) {
        return Promise.resolve({ value: { data: [] } })
      }
      if (url.endsWith('/images/models')) {
        return Promise.resolve({ value: { data: [] } })
      }
      return Promise.resolve({
        value: {
          data: [{ id: 'anthropic/claude-sonnet-4' }, { id: 'typesafe/jev-1.13' }, { id: '~typesafe/jev-latest' }]
        }
      })
    })

    const { models } = await listModels(provider)

    expect(models.map((model) => model.apiModelId)).toEqual(['anthropic/claude-sonnet-4'])
  })

  it('unions the rerank catalog and marks rerank-only models', async () => {
    aiSdkGetFromApiMock
      .mockResolvedValueOnce({ value: { data: [] } })
      .mockResolvedValueOnce({ value: { data: [] } })
      .mockResolvedValueOnce({ value: { data: [] } })
      .mockResolvedValueOnce({
        value: { data: [{ id: 'voyageai/rerank-3', name: 'Voyage Rerank 3', owned_by: 'voyageai' }] }
      })

    const { models } = await listModels(makeOpenRouterProvider())

    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      apiModelId: 'voyageai/rerank-3',
      name: 'Voyage Rerank 3',
      ownedBy: 'voyageai',
      capabilities: [MODEL_CAPABILITY.RERANK]
    })
    expect(models[0].endpointTypes).toBeUndefined()
  })

  it('adds rerank to a model that is already in the chat catalog without replacing its fields', async () => {
    aiSdkGetFromApiMock
      .mockResolvedValueOnce({
        value: {
          data: [
            { id: 'anthropic/claude-sonnet-4', name: 'Claude' },
            { id: ' voyageai/rerank-3 ', name: 'Chat Name', owned_by: 'chat-owner' },
            { id: 'openai/gpt-4o', name: 'GPT' }
          ]
        }
      })
      .mockResolvedValueOnce({ value: { data: [] } })
      .mockResolvedValueOnce({ value: { data: [] } })
      .mockResolvedValueOnce({
        value: { data: [{ id: 'voyageai/rerank-3', name: 'Rerank Name', owned_by: 'rerank-owner' }] }
      })

    const { models } = await listModels(makeOpenRouterProvider())

    expect(models.map((model) => model.apiModelId)).toEqual([
      'anthropic/claude-sonnet-4',
      ' voyageai/rerank-3 ',
      'openai/gpt-4o'
    ])
    expect(models[1]).toMatchObject({
      name: 'Chat Name',
      ownedBy: 'chat-owner',
      capabilities: [MODEL_CAPABILITY.RERANK]
    })
    expect(models[1].endpointTypes).toBeUndefined()
  })

  it('preserves image projection when the same model is also a rerank model', async () => {
    aiSdkGetFromApiMock
      .mockResolvedValueOnce({ value: { data: [{ id: 'openai/gpt-image-2', name: 'Chat Name' }] } })
      .mockResolvedValueOnce({ value: { data: [] } })
      .mockResolvedValueOnce({ value: { data: [{ id: 'openai/gpt-image-2', name: 'Image Name' }] } })
      .mockResolvedValueOnce({ value: { data: [{ id: ' openai/gpt-image-2 ', name: 'Rerank Name' }] } })

    const { models } = await listModels(makeOpenRouterProvider())

    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      apiModelId: 'openai/gpt-image-2',
      name: 'Image Name',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION, MODEL_CAPABILITY.RERANK]
    })
  })

  it.each([false, true])(
    'keeps the other catalogs when the rerank catalog fails (strict: %s)',
    async (throwOnError) => {
      const apiKey = 'sk-should-not-reach-logs'
      aiSdkGetFromApiMock
        .mockResolvedValueOnce({ value: { data: [{ id: 'anthropic/claude-sonnet-4' }] } })
        .mockResolvedValueOnce({ value: { data: [{ id: 'openai/text-embedding-3-small' }] } })
        .mockResolvedValueOnce({ value: { data: [{ id: 'openai/gpt-image-2' }] } })
        .mockRejectedValueOnce(new Error(`rerank catalog unavailable for ${apiKey}`))

      const { models } = await listModels(makeOpenRouterProvider(), undefined, { throwOnError })

      expect(models.map((model) => model.apiModelId)).toEqual([
        'anthropic/claude-sonnet-4',
        'openai/text-embedding-3-small',
        'openai/gpt-image-2'
      ])
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Optional model list endpoint failed; continuing with primary models',
        { providerId: 'openrouter', endpoint: 'openrouter-reranker-models', errorType: 'Error' }
      )
      expect(JSON.stringify(mockMainLoggerService.warn.mock.calls).includes(apiKey)).toBe(false)
    }
  )

  it('uses the standard OpenRouter rerank models URL when the provider omits it', async () => {
    const provider = makeOpenRouterProvider()
    delete provider.endpointConfigs![ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]!.modelsApiUrls!.reranker
    aiSdkGetFromApiMock.mockImplementation(({ url }: { url: string }) =>
      Promise.resolve({
        value: {
          data:
            url === 'https://openrouter.ai/api/v1/models?output_modalities=rerank' ? [{ id: 'voyageai/rerank-3' }] : []
        }
      })
    )

    const { models } = await listModels(provider)

    expect(aiSdkGetFromApiMock.mock.calls.map(([call]) => call.url)).toEqual([
      'https://openrouter.example/models',
      'https://openrouter.example/embeddings/models',
      'https://openrouter.example/images/models',
      'https://openrouter.ai/api/v1/models?output_modalities=rerank'
    ])
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ apiModelId: 'voyageai/rerank-3', capabilities: [MODEL_CAPABILITY.RERANK] })
  })

  it('preserves the chat, embedding, and image projections when adding the rerank catalog', async () => {
    aiSdkGetFromApiMock
      .mockResolvedValueOnce({ value: { data: [{ id: 'chat-model', name: 'Chat', owned_by: 'chat-owner' }] } })
      .mockResolvedValueOnce({
        value: { data: [{ id: 'embedding-model', name: 'Embedding', owned_by: 'embed-owner' }] }
      })
      .mockResolvedValueOnce({ value: { data: [{ id: 'image-model', name: 'Image', owned_by: 'image-owner' }] } })
      .mockResolvedValueOnce({ value: { data: [] } })

    const { models } = await listModels(makeOpenRouterProvider())

    expect(models).toStrictEqual([
      {
        id: 'openrouter::chat-model',
        providerId: 'openrouter',
        apiModelId: 'chat-model',
        name: 'Chat',
        group: 'chat',
        ownedBy: 'chat-owner',
        description: undefined,
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      },
      {
        id: 'openrouter::embedding-model',
        providerId: 'openrouter',
        apiModelId: 'embedding-model',
        name: 'Embedding',
        group: 'embedding',
        ownedBy: 'embed-owner',
        description: undefined,
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      },
      {
        id: 'openrouter::image-model',
        providerId: 'openrouter',
        apiModelId: 'image-model',
        name: 'Image',
        group: 'image',
        ownedBy: 'image-owner',
        description: undefined,
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      }
    ])
  })
})

describe('listModels — Radeon Cloud source header', () => {
  it('adds X-Source to Radeon model listing without adding it to other providers', async () => {
    const radeonProvider = makeProvider({
      id: 'radeon-cloud',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://developer.amd.com.cn/radeon/api/v1' }
      }
    })
    const otherProvider = makeProvider({
      id: 'other-openai-compatible',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValue({ value: { data: [] } })

    await listModels(radeonProvider)
    await listModels(otherProvider)

    const radeonCall = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string; headers: Record<string, string> }
    const otherCall = aiSdkGetFromApiMock.mock.calls[1][0] as { url: string; headers: Record<string, string> }
    expect(radeonCall.url).toBe('https://developer.amd.com.cn/radeon/api/v1/models')
    expect(new Headers(radeonCall.headers).get('x-source')).toBe('cherry-studio')
    expect(new Headers(otherCall.headers).has('x-source')).toBe(false)
  })
})

describe('listModels — newApiFetcher endpoint types', () => {
  it('maps supported_endpoint_types from NewAPI model responses', async () => {
    const provider = makeProvider({
      id: 'new-api',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://newapi.example.com/v1' }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          {
            id: 'agent/deepseek-v3.2',
            object: 'model',
            created: 1626777600,
            owned_by: 'custom',
            supported_endpoint_types: [
              'openai',
              'openai-response',
              'openai-response-compact',
              'anthropic',
              'gemini',
              'jina-rerank',
              'image-generation',
              'image-edit'
            ]
          }
        ]
      }
    })

    const { models } = await listModels(provider)

    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      apiModelId: 'agent/deepseek-v3.2',
      ownedBy: 'custom',
      endpointTypes: [
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        ENDPOINT_TYPE.OPENAI_RESPONSES,
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        ENDPOINT_TYPE.JINA_RERANK,
        ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
        ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
      ]
    })
  })

  it('routes aionly through the NewAPI-compatible model parser', async () => {
    const provider = makeProvider({
      id: 'aionly',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.aionly.com/v1' }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          {
            id: 'deepseek-v3.2',
            supported_endpoint_types: ['anthropic']
          }
        ]
      }
    })

    const { models } = await listModels(provider)

    expect(models[0].endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
  })
})

describe('listModels — gatewayFetcher (Vercel AI Gateway /v3/ai/config)', () => {
  function makeGatewayProvider() {
    return makeProvider({
      id: 'gateway',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://ai-gateway.vercel.sh' }
      }
    })
  }

  it('hits /v3/ai/config with the protocol-version header (not the @ai-sdk/gateway path)', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        models: [{ id: 'openai/gpt-4o', name: 'GPT-4o', description: 'omni', specification: { provider: 'openai' } }]
      }
    })

    const { models } = await listModels(makeGatewayProvider())

    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(1)
    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string; headers: Record<string, string> }
    expect(call.url).toBe('https://ai-gateway.vercel.sh/v3/ai/config')
    expect(call.headers['ai-gateway-protocol-version']).toBe('0.0.1')

    expect(models).toHaveLength(1)
    expect(models[0].apiModelId).toBe('openai/gpt-4o')
    expect(models[0].name).toBe('GPT-4o')
    expect(models[0].ownedBy).toBe('openai')
  })

  it('dedups models returned with duplicate ids', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        models: [
          { id: 'openai/gpt-4o', name: 'GPT-4o' },
          { id: 'openai/gpt-4o', name: 'GPT-4o (dup)' }
        ]
      }
    })

    const { models } = await listModels(makeGatewayProvider())
    expect(models).toHaveLength(1)
  })
})

describe('listModels — aiHubMixFetcher (configured base URL)', () => {
  it('builds the models URL from the configured base URL, stripping a trailing /v1', async () => {
    const provider = makeProvider({
      id: 'aihubmix',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://custom.example.com/v1' }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValue({
      value: { data: [{ model_id: 'qwen3.6-plus', model_name: 'Qwen3.6 Plus', desc: 'test' }] }
    })

    const { models } = await listModels(provider)

    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(1)
    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string }
    expect(call.url).toBe('https://custom.example.com/api/v1/models')
    expect(models.map((m) => m.apiModelId)).toEqual(['qwen3.6-plus'])
  })
})

describe('listModels — newApiFetcher endpoint-implied capabilities', () => {
  function makeNewApiProvider() {
    return makeProvider({
      id: 'new-api',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://new-api.example.com/v1' }
      }
    })
  }

  it('marks normalized primary jina-rerank models while ignoring unknown endpoint routing metadata', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          {
            id: 'opaque-model-id',
            owned_by: 'new-api',
            supported_endpoint_types: [' JINA-RERANK ', 'openai', 'unknown-endpoint']
          }
        ]
      }
    })

    const { models } = await listModels(makeNewApiProvider())

    expect(models).toHaveLength(1)
    expect(models[0].capabilities).toContain(MODEL_CAPABILITY.RERANK)
    expect(models[0].endpointTypes).toEqual([ENDPOINT_TYPE.JINA_RERANK, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS])
  })

  it('does not mark jina-rerank when a chat endpoint has higher priority', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          {
            id: 'multi-endpoint-chat-model',
            supported_endpoint_types: ['openai', 'jina-rerank']
          }
        ]
      }
    })

    const { models } = await listModels(makeNewApiProvider())

    expect(models[0].endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.JINA_RERANK])
    expect(models[0].capabilities).not.toContain(MODEL_CAPABILITY.RERANK)
  })

  it('derives the capability for other capability-exclusive primary endpoints (image)', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          {
            id: 'opaque-image-model',
            supported_endpoint_types: ['image-generation', 'openai']
          }
        ]
      }
    })

    const { models } = await listModels(makeNewApiProvider())

    expect(models[0].capabilities).toContain(MODEL_CAPABILITY.IMAGE_GENERATION)
    expect(models[0].endpointTypes).toEqual([
      ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    ])
  })

  it('normalizes NewAPI embedding/video aliases and canonical media endpoints', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          { id: 'embed-model', supported_endpoint_types: ['embeddings'] },
          { id: 'video-model', supported_endpoint_types: ['openai-video'] },
          { id: 'speech-model', supported_endpoint_types: [ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH] }
        ]
      }
    })

    const { models } = await listModels(makeNewApiProvider())

    expect(models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          apiModelId: 'embed-model',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS],
          capabilities: [MODEL_CAPABILITY.EMBEDDING]
        }),
        expect.objectContaining({
          apiModelId: 'video-model',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION],
          capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION]
        }),
        expect.objectContaining({
          apiModelId: 'speech-model',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH],
          capabilities: [MODEL_CAPABILITY.AUDIO_GENERATION]
        })
      ])
    )
  })
})

describe('listModels — vertexFetcher (per-publisher pagination)', () => {
  function makeVertexProvider() {
    return makeProvider({
      id: 'vertex',
      authType: 'iam-gcp',
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      endpointConfigs: { [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {} }
    })
  }

  beforeEach(() => {
    getAuthConfigMock.mockReturnValue({
      type: 'iam-gcp',
      project: 'my-project',
      location: 'us-central1',
      credentials: {
        private_key: '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----\n',
        client_email: 'svc@my-project.iam.gserviceaccount.com'
      }
    })
    getAuthHeadersMock.mockResolvedValue({ Authorization: 'Bearer vertex-token' })
  })

  it('queries every default publisher under the location aiplatform host with the signed headers', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        publisherModels: [
          { name: 'publishers/google/models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash' },
          { name: 'publishers/google/models/imagen-tts', displayName: 'Imagen TTS' }
        ]
      }
    })

    const { models } = await listModels(makeVertexProvider())

    // One request per default publisher (single page each — no nextPageToken).
    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(DEFAULT_VERTEX_MODEL_PUBLISHERS.length)
    const urls = aiSdkGetFromApiMock.mock.calls.map((c) => (c[0] as { url: string }).url)
    for (const publisher of DEFAULT_VERTEX_MODEL_PUBLISHERS) {
      expect(
        urls.some((u) =>
          u.startsWith(`https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/${publisher}/models?`)
        )
      ).toBe(true)
    }
    const firstHeaders = (aiSdkGetFromApiMock.mock.calls[0][0] as { headers: Record<string, string> }).headers
    expect(firstHeaders.Authorization).toBe('Bearer vertex-token')

    // Supported gemini model kept (deduped across publishers); the *-tts model filtered out.
    expect(models).toHaveLength(1)
    expect(models[0].apiModelId).toBe('gemini-2.0-flash')
    expect(models[0].ownedBy).toBe('google')
  })

  it('bakes the publisher prefix into MaaS (non-google) model ids so the OpenAI-compatible endpoint gets the right model', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        publisherModels: [
          { name: 'publishers/meta/models/llama-4-scout-17b-16e-instruct-maas', displayName: 'Llama 4 Scout' }
        ]
      }
    })

    const { models } = await listModels(makeVertexProvider())

    // Same MaaS model deduped across the per-publisher fan-out → a single entry.
    expect(models).toHaveLength(1)
    // Publisher-prefixed id (survives the bare-name support filter) is what the request sends.
    expect(models[0].apiModelId).toBe('meta/llama-4-scout-17b-16e-instruct-maas')
    expect(models[0].ownedBy).toBe('meta')
  })

  it('preserves the publisher prefix for MaaS models published by Google', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        publisherModels: [{ name: 'publishers/google/models/gemma-4-26b-a4b-it-maas', displayName: 'Gemma 4 26B' }]
      }
    })

    const { models } = await listModels(makeVertexProvider())

    expect(models).toHaveLength(1)
    expect(models[0].apiModelId).toBe('google/gemma-4-26b-a4b-it-maas')
    expect(models[0].ownedBy).toBe('google')
  })

  it('filters non-google publisher models that do not use the MaaS id format', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        publisherModels: [
          { name: 'publishers/meta/models/llama-4-scout-17b-16e-instruct-maas' },
          { name: 'publishers/meta/models/llama-3.1-8b-instruct' }
        ]
      }
    })

    const { models } = await listModels(makeVertexProvider())

    expect(models.map((model) => model.apiModelId)).toEqual(['meta/llama-4-scout-17b-16e-instruct-maas'])
  })

  it('paginates a publisher via nextPageToken', async () => {
    // First call returns a page token; every subsequent call returns a final page.
    aiSdkGetFromApiMock
      .mockResolvedValue({
        value: { publisherModels: [{ name: 'publishers/google/models/gemini-2.0-flash' }] }
      })
      .mockResolvedValueOnce({
        value: {
          publisherModels: [{ name: 'publishers/google/models/gemini-1.5-pro' }],
          nextPageToken: 'page-2'
        }
      })

    const { models } = await listModels(makeVertexProvider())

    // 7 publishers, with the first one taking an extra page → 8 requests.
    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(DEFAULT_VERTEX_MODEL_PUBLISHERS.length + 1)
    const ids = models.map((m) => m.apiModelId).sort()
    expect(ids).toEqual(['gemini-1.5-pro', 'gemini-2.0-flash'])
  })

  it('returns [] when the provider is not configured with iam-gcp auth', async () => {
    getAuthConfigMock.mockReturnValue(null)

    const { models } = await listModels(makeVertexProvider())

    expect(models).toEqual([])
    expect(aiSdkGetFromApiMock).not.toHaveBeenCalled()
  })
})

describe('listModels — jinaFetcher (strips jina-ai/ prefix)', () => {
  function makeJinaProvider() {
    return makeProvider({
      id: 'jina',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.jina.ai' }
      }
    })
  }

  // Jina's /v1/models returns `jina-ai/`-prefixed ids, but its inference endpoints and the registry
  // catalog both key on the bare id. Capabilities/metadata come from the registry at enrich time.
  it('strips the `jina-ai/` prefix so apiModelId matches the bare id (REGRESSION)', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          { id: 'jina-ai/jina-embeddings-v2-base-zh', name: 'Jina AI: Embeddings v2 Base ZH' },
          { id: 'jina-ai/jina-reranker-m0' }
        ]
      }
    })

    const { models } = await listModels(makeJinaProvider())

    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string }
    expect(call.url).toBe('https://api.jina.ai/v1/models')
    expect(models.map((m) => m.apiModelId)).toEqual(['jina-embeddings-v2-base-zh', 'jina-reranker-m0'])
    // Forward the upstream display name; fall back to the bare id when absent.
    expect(models.map((m) => m.name)).toEqual(['Jina AI: Embeddings v2 Base ZH', 'jina-reranker-m0'])
  })
})

describe('listModels — ovmsFetcher config endpoint', () => {
  function makeOvmsProvider(baseUrl: string) {
    return makeProvider({
      id: 'ovms',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl }
      }
    })
  }

  // OVMS serves its servable-status document at /v1/config only — the /v3 namespace is the
  // OpenAI-compatible surface and has no GET /config, so asking there 404s and every
  // downloaded model silently disappears from the list.
  it.each([
    ['http://localhost:8000/v3/', 'the shipped default base URL'],
    ['http://localhost:8000/v3', 'a base URL without the trailing slash'],
    ['http://localhost:8000/v1', 'a base URL already pinned to v1'],
    ['http://localhost:8000', 'a bare host']
  ])('asks %s for the status document at /v1/config (%s) (REGRESSION)', async (baseUrl) => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: { 'Qwen3-4B-int4-ov': { model_version_status: [{ state: 'AVAILABLE' }] } }
    })

    const { models } = await listModels(makeOvmsProvider(baseUrl))

    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string }
    expect(call.url).toBe('http://localhost:8000/v1/config')
    expect(models.map((m) => m.apiModelId)).toEqual(['Qwen3-4B-int4-ov'])
  })

  // All models registered in OVMS config are listed regardless of their server-side
  // loading state, so users see every downloaded model in the model manager.
  it('lists all configured servables regardless of loading state', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        'Qwen3-4B-int4-ov': { model_version_status: [{ state: 'AVAILABLE' }] },
        'FLUX.1-schnell-int4-ov': {
          model_version_status: [{ state: 'LOADING', status: { error_code: 'UNKNOWN' } }]
        },
        'bge-base-en-v1.5-fp16-ov': { model_version_status: [] }
      }
    })

    const { models } = await listModels(makeOvmsProvider('http://localhost:8000/v3/'))

    expect(models.map((m) => m.apiModelId)).toEqual([
      'Qwen3-4B-int4-ov',
      'FLUX.1-schnell-int4-ov',
      'bge-base-en-v1.5-fp16-ov'
    ])
  })
})

describe('listModels — openAICompatibleFetcher display names', () => {
  it('forwards the upstream name and falls back to the model id when absent', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [{ id: 'named-model', name: 'Named Model' }, { id: 'unnamed-model' }]
      }
    })

    const { models } = await listModels(
      makeProvider({
        id: 'custom-openai-compatible',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://example.com/v1' }
        }
      })
    )

    expect(models.map((model) => model.name)).toEqual(['Named Model', 'unnamed-model'])
  })

  it('omits automatic attribution for a custom provider while preserving auth and user headers', async () => {
    getRotatedApiKeyMock.mockReturnValue('sk-tokenrhythm')
    aiSdkGetFromApiMock.mockResolvedValue({ value: { data: [{ id: 'deepseek-v4-flash' }] } })

    await listModels(
      makeProvider({
        id: 'custom-tokenrhythm',
        presetProviderId: 'openai',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://tokenrhythm.studio/v1' }
        },
        settings: { extraHeaders: { 'X-Custom': 'keep' } }
      })
    )

    const request = aiSdkGetFromApiMock.mock.calls[0][0] as { headers: HeadersInit }
    const headers = new Headers(request.headers)
    expect(headers.get('authorization')).toBe('Bearer sk-tokenrhythm')
    expect(headers.get('x-api-key')).toBe('sk-tokenrhythm')
    expect(headers.get('x-custom')).toBe('keep')
    expect(headers.has('http-referer')).toBe(false)
    expect(headers.has('x-title')).toBe(false)
  })
})

describe('listModels — Rapid-MLX', () => {
  it.each(['http://localhost:8000', 'http://localhost:8009'])(
    'discovers local models without credentials at %s/v1/models',
    async (baseUrl) => {
      getRotatedApiKeyMock.mockReturnValue('')
      aiSdkGetFromApiMock.mockResolvedValue({
        value: { data: [{ id: 'mlx-community/Qwen3-8B-4bit', object: 'model', owned_by: 'rapid-mlx' }] }
      })
      const provider = makeProvider({
        id: 'rapid-mlx',
        apiKeys: [],
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl, adapterFamily: 'openai-compatible' }
        }
      })

      const { models } = await listModels(provider, undefined, { throwOnError: true })

      expect(models).toHaveLength(1)
      expect(models[0]).toMatchObject({ apiModelId: 'mlx-community/Qwen3-8B-4bit', providerId: 'rapid-mlx' })
      const request = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string; headers: HeadersInit }
      expect(request.url).toBe(`${baseUrl}/v1/models`)
      const headers = new Headers(request.headers)
      expect(headers.has('authorization')).toBe(false)
      expect(headers.has('x-api-key')).toBe(false)
    }
  )
})

describe('listModels — oMLX', () => {
  it('lists only chat models, dropping the diffusion and non-chat families', async () => {
    const provider = makeProvider({
      id: 'omlx',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'http://127.0.0.1:8000' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'http://127.0.0.1:8000' },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'http://127.0.0.1:8000' }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValueOnce({
      value: {
        models: [
          {
            id: 'qwen3-coder',
            model_type: 'llm',
            config_model_type: 'qwen3_5',
            model_alias: 'Coder Pro',
            max_context_window: 262144,
            max_tokens: 32768
          },
          { id: 'vlm-vision', model_type: 'vlm', config_model_type: 'qwen3_5' },
          { id: 'diffusiongemma-26B', model_type: 'vlm', config_model_type: 'diffusion_gemma' },
          // The server reports the exposed MarkItDown model with explicit null
          // limits; they must not reject the whole listing.
          {
            id: 'markitdown',
            model_type: 'markitdown',
            config_model_type: 'markitdown',
            model_alias: null,
            max_context_window: null,
            max_tokens: null
          },
          { id: 'hidden-model', model_type: 'llm', config_model_type: 'qwen3_5', is_hidden: true }
        ]
      }
    })

    const { models } = await listModels(provider, undefined, { throwOnError: true })

    expect(models.map((m) => m.apiModelId)).toEqual(['qwen3-coder', 'vlm-vision', 'markitdown'])
    expect(models[1].capabilities).toEqual([MODEL_CAPABILITY.IMAGE_RECOGNITION])
    // A VLM must also state its input modalities: exported configurations read
    // the capability, but the runtime model-compatibility checks read these.
    expect(models[1].inputModalities).toEqual([MODALITY.TEXT, MODALITY.IMAGE])
    // The declared default (Responses) must lead, or `resolveEffectiveEndpoint` picks the
    // chat-completions dialect over the provider's declared default. The other declared
    // endpoints stay listed: Claude Code resolves Anthropic Messages directly, and the pi
    // runtime keys its Anthropic preference off chat-completions + anthropic both being present.
    expect(models[0].endpointTypes).toEqual([
      ENDPOINT_TYPE.OPENAI_RESPONSES,
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    ])
    // MarkItDown is served only on the chat-completions route, so it must not advertise a
    // dialect the pinned server does not implement for it.
    expect(models[2].endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS])
    // The server's own limits travel with the discovered model instead of being
    // dropped, so the window and output cap match what it enforces.
    expect(models[0].contextWindow).toBe(262144)
    expect(models[0].maxOutputTokens).toBe(32768)
    // A model the server reports no limits for stays unlimited rather than 0.
    expect(models[1].contextWindow).toBeUndefined()
    expect(models[1].maxOutputTokens).toBeUndefined()
    // An alias renames the model in the picker while the server still keys the
    // request on the physical id, so only `name` changes.
    expect(models[0].name).toBe('Coder Pro')
    expect(models[0].apiModelId).toBe('qwen3-coder')
    expect(models[0].id).toContain('qwen3-coder')
    // No alias (absent, or the explicit null the MarkItDown entry carries) keeps
    // the id as the display name.
    expect(models[1].name).toBe('vlm-vision')
    expect(models[2].name).toBe('markitdown')
  })

  // The status document hangs off the server root, but a configured host may already carry
  // any supported API version — not just /v1. Leaving the version on produced paths like
  // /v2beta/v1/models/status, which 404s and silently empties discovery.
  it.each([
    ['http://127.0.0.1:8000', 'a bare host'],
    ['http://127.0.0.1:8000/', 'a bare host with a trailing slash'],
    ['http://127.0.0.1:8000/v1', 'a host pinned to v1'],
    ['http://127.0.0.1:8000/v1/', 'a host pinned to v1 with a trailing slash'],
    ['http://127.0.0.1:8000/v2', 'a host pinned to v2'],
    ['http://127.0.0.1:8000/v2beta', 'a host pinned to a beta version'],
    ['http://127.0.0.1:8000/v3alpha', 'a host pinned to an alpha version']
  ])('asks %s for the status document at the versionless root (%s)', async (baseUrl) => {
    const provider = makeProvider({
      id: 'omlx',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl }
      }
    })
    aiSdkGetFromApiMock.mockResolvedValueOnce({
      value: { models: [{ id: 'qwen3-coder', model_type: 'llm' }] }
    })

    const { models } = await listModels(provider, undefined, { throwOnError: true })

    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string }
    expect(call.url).toBe('http://127.0.0.1:8000/v1/models/status')
    expect(models.map((m) => m.apiModelId)).toEqual(['qwen3-coder'])
  })
})

describe('listModels — ComfyUI credentials', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('lists saved workflows without sending the stored API key to the server', async () => {
    getRotatedApiKeyMock.mockReturnValue('sk-secret-key')
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json([]))
    vi.stubGlobal('fetch', fetchMock)

    const provider = makeProvider({
      id: 'comfyui',
      presetProviderId: 'comfyui',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'http://localhost:8188' }
      },
      settings: { extraHeaders: { 'X-Custom': 'on' } }
    })

    await listModels(provider)

    expect(String(fetchMock.mock.calls[0][0])).toBe('http://localhost:8188/v2/userdata?path=workflows')
    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers)
    // The server takes no credentials, and the saved key belongs to another host.
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('x-api-key')).toBeNull()
    expect(headers.get('x-custom')).toBe('on')
  })

  it('skips saved workflows whose names carry a reserved route character', async () => {
    const entries = [
      { type: 'file', name: 'portrait.json', path: 'workflows/portrait.json' },
      { type: 'file', name: 'a#b.json', path: 'workflows/a#b.json' },
      { type: 'file', name: 'c?d.json', path: 'workflows/c?d.json' },
      { type: 'file', name: 'kept.json', path: 'workflows/sub/kept.json' }
    ]
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(entries))
    vi.stubGlobal('fetch', fetchMock)

    const provider = makeProvider({
      id: 'comfyui',
      presetProviderId: 'comfyui',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'http://localhost:8188' }
      }
    })

    const listing = await listModels(provider, undefined, { throwOnError: true })

    // A handle becomes the model's apiModelId, and `#`/`?` cannot survive in a
    // unique id, so the row would break every consumer that builds one.
    expect(listing.models.map((m) => m.apiModelId)).toEqual(['portrait', 'sub/kept'])
    expect(listing.models.map((m) => m.id)).toEqual(['comfyui::portrait', 'comfyui::sub/kept'])
    // The omission has to be visible: the manager names these instead of showing a
    // shorter list than the server has.
    expect(listing.skippedModels).toEqual(['a#b', 'c?d'])
  })
})

describe('listModels — huggingFaceFetcher (router dialects)', () => {
  // The listing carries no endpoint field, so without this the models fall back to the provider
  // default and a Claude Code Agent can only reach the router through the translating gateway.
  it('declares both router dialects on every model, Chat Completions leading', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({
      value: {
        data: [
          { id: 'deepseek-ai/DeepSeek-V4-Pro-0813', owned_by: 'deepseek-ai' },
          { id: 'zai-org/GLM-5.1', owned_by: 'zai-org' }
        ]
      }
    })

    const provider = makeProvider({
      id: 'huggingface',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://router.huggingface.co/v1/' },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://router.huggingface.co/v1' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://router.huggingface.co/v1/' }
      }
    })
    const { models } = await listModels(provider)

    const call = aiSdkGetFromApiMock.mock.calls[0][0] as { url: string }
    expect(call.url).toBe('https://router.huggingface.co/v1/models')
    expect(models.map((model) => model.apiModelId)).toEqual(['deepseek-ai/DeepSeek-V4-Pro-0813', 'zai-org/GLM-5.1'])
    for (const model of models) {
      expect(model.endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
      expect(resolveEffectiveEndpoint(provider, makeModel(model), ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toMatchObject({
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        baseUrl: 'https://router.huggingface.co/v1/'
      })
    }
  })

  it('routes a copied Hugging Face provider (uuid id + presetProviderId) through the same fetcher', async () => {
    aiSdkGetFromApiMock.mockResolvedValue({ value: { data: [{ id: 'zai-org/GLM-5.1' }] } })

    const { models } = await listModels(
      makeProvider({
        id: 'a4f1e6c0-0d2b-4f0e-9d1a-2b3c4d5e6f70',
        presetProviderId: 'huggingface',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://router.huggingface.co/v1' }
        }
      })
    )

    expect(models[0].endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
  })

  it.each(['huggingface', 'huggingface-copy'])(
    'keeps discovered models on the configured Responses server for %s',
    async (providerId) => {
      const baseUrl = 'https://hf-proxy.example/v1'
      const provider = makeProvider({
        id: providerId,
        presetProviderId: 'huggingface',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl },
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://router.huggingface.co/v1' },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://router.huggingface.co/v1/' }
        }
      })
      aiSdkGetFromApiMock.mockResolvedValue({ value: { data: [{ id: 'custom/model' }] } })

      const { models } = await listModels(provider, undefined, { throwOnError: true })

      expect(aiSdkGetFromApiMock.mock.calls[0][0].url).toBe(`${baseUrl}/models`)
      expect(models[0].endpointTypes).toBeUndefined()
      const model = makeModel({ ...models[0] })
      for (const preferredEndpoint of [undefined, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]) {
        expect(resolveEffectiveEndpoint(provider, model, preferredEndpoint)).toMatchObject({
          endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
          baseUrl
        })
      }
    }
  )
})

describe('listModels — Poe declared chat endpoints', () => {
  const provider = makeProvider({
    id: 'poe',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
    endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://poe-proxy.example/v1' } }
  })
  const claudeEndpoints = [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]

  it.each([
    ['perplexity-adv-deep-research', [], [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]],
    [
      'gpt-5.2',
      ['/v1/chat/completions', '/v1/responses'],
      [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    ],
    ['claude-sonnet-5.5', ['/v1/chat/completions'], [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]],
    ['claude-opus-4.8', ['/v1/responses', '/v1/chat/completions', '/v1/messages'], claudeEndpoints],
    ['nano-banana-2', ['/v1/responses'], [ENDPOINT_TYPE.OPENAI_RESPONSES]],
    ['veo-3.1', ['/v1/videos'], undefined],
    ['unknown-path', ['/future/path'], undefined],
    ['claude-opus-4.8', [], claudeEndpoints],
    ['claude-opus-4.8', undefined, claudeEndpoints],
    ['community-bot', undefined, [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]],
    ['claude-opus-4.8', ['/v1/responses'], [ENDPOINT_TYPE.OPENAI_RESPONSES]],
    [
      'Mixed.Raw-ID',
      ['/v1/chat/completions', '/unknown', '/v1/messages', '/v1/messages', '/v1/responses', '/v1/videos'],
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    ]
  ] satisfies [string, string[] | undefined, EndpointType[] | undefined][])(
    'maps %s declaring %j to %j',
    async (id, supported_endpoints, endpointTypes) => {
      aiSdkGetFromApiMock.mockResolvedValueOnce({
        value: {
          object: 'list',
          data: [{ id, object: 'model', created: 1780000000, owned_by: 'Example owner', supported_endpoints }]
        }
      })
      const { models } = await listModels(provider, undefined, { throwOnError: true })
      expect(models).toHaveLength(1)
      expect(models[0]).toMatchObject({ apiModelId: id, name: id, ownedBy: 'Example owner' })
      expect(models[0].endpointTypes).toEqual(endpointTypes)
      expect(models[0].capabilities).toEqual([])
    }
  )

  it('isolates malformed declarations and items, keeping raw ids, names and first duplicates', async () => {
    const actual = await vi.importActual<typeof AiSdkProviderUtils>('@ai-sdk/provider-utils')
    aiSdkGetFromApiMock.mockImplementationOnce(actual.getFromApi)
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        object: 'list',
        extra: true,
        data: [
          { id: 'null-field', supported_endpoints: null },
          { id: 'string-field', supported_endpoints: '/v1/responses' },
          { id: 'mixed-array', supported_endpoints: ['/v1/responses', 1] },
          { name: 'no-id' },
          null,
          { id: 'Raw.ID-Case', name: 'Friendly bot', owned_by: 'Owner', supported_endpoints: [], extra: true },
          { id: 'Raw.ID-Case', name: 'Duplicate', supported_endpoints: ['/v1/responses'] }
        ]
      })
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const { models } = await listModels(provider, undefined, { throwOnError: true })
      expect(models).toHaveLength(1)
      expect(models[0]).toMatchObject({
        apiModelId: 'Raw.ID-Case',
        name: 'Friendly bot',
        ownedBy: 'Owner',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    ['poe-copy', 'poe', [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]],
    ['custom', undefined, undefined]
  ] as const)('uses configured host, credentials and abort signal for %s', async (id, presetProviderId, expected) => {
    aiSdkGetFromApiMock.mockResolvedValueOnce({ value: { data: [{ id: 'bot', supported_endpoints: [] }] } })
    const signal = new AbortController().signal
    const { models } = await listModels(
      makeProvider({ ...provider, id, presetProviderId, settings: { extraHeaders: { 'X-Custom': 'keep' } } }),
      signal
    )
    expect(models[0].endpointTypes).toEqual(expected)
    const request = aiSdkGetFromApiMock.mock.calls[0][0]
    expect(request.url).toBe('https://poe-proxy.example/v1/models')
    expect(request.abortSignal).toBe(signal)
    expect(new Headers(request.headers).get('authorization')).toBe('Bearer AIza-secret-key')
    expect(new Headers(request.headers).get('x-custom')).toBe('keep')
  })

  it('retains listing-level failure and throwOnError behavior', async () => {
    aiSdkGetFromApiMock.mockRejectedValue(new Error('listing failed'))
    expect(await listModels(provider)).toEqual({ models: [] })
    await expect(listModels(provider, undefined, { throwOnError: true })).rejects.toThrow('listing failed')
  })
})

describe('listModels — Command Code advertised routes', () => {
  const provider = makeProvider({
    id: 'commandcode',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://api.commandcode.ai/provider/v1',
        modelsApiUrls: { default: 'https://api.commandcode.ai/provider/v1/models' }
      },
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://api.commandcode.ai/provider/v1' },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.commandcode.ai/provider/v1' }
    }
  })

  it.each([
    ['claude-sonnet-4-6', ['/messages'], [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]],
    [
      'gpt-5.5',
      ['/chat/completions', '/responses'],
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES]
    ],
    [
      'deepseek/deepseek-v4-flash',
      ['/chat/completions', '/responses', '/messages'],
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    ],
    [
      'z-ai/glm-5.3-flash',
      ['/chat/completions', '/messages'],
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    ],
    ['legacy-bot', ['/v1/messages'], [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]],
    ['empty-bot', [], [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]],
    ['unknown-bot', ['/future/path'], undefined]
  ] satisfies [string, string[] | undefined, EndpointType[] | undefined][])(
    'maps %s declaring %j to %j',
    async (id, supported_endpoints, endpointTypes) => {
      aiSdkGetFromApiMock.mockResolvedValueOnce({
        value: {
          data: [{ id, name: id, owned_by: 'command-code', context_length: 1000000, supported_endpoints }]
        }
      })
      const { models } = await listModels(provider, undefined, { throwOnError: true })
      expect(models).toHaveLength(1)
      expect(models[0]).toMatchObject({ apiModelId: id, ownedBy: 'command-code', contextWindow: 1000000 })
      expect(models[0].endpointTypes).toEqual(endpointTypes)
    }
  )

  it('routes a Messages-only model to the Anthropic endpoint instead of the chat default', async () => {
    aiSdkGetFromApiMock.mockResolvedValueOnce({
      value: {
        data: [
          {
            id: 'claude-sonnet-4-6',
            name: 'Claude Sonnet 4.6',
            owned_by: 'command-code',
            context_length: 1000000,
            supported_endpoints: ['/messages']
          },
          {
            id: 'gpt-5.5',
            name: 'GPT-5.5',
            owned_by: 'command-code',
            context_length: 400000,
            supported_endpoints: ['/chat/completions', '/responses']
          }
        ]
      }
    })
    const { models } = await listModels(provider, undefined, { throwOnError: true })
    expect(models).toHaveLength(2)
    expect(models[0].endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
    expect(resolveEffectiveEndpoint(provider, makeModel({ ...models[0] }))).toMatchObject({
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      baseUrl: 'https://api.commandcode.ai/provider/v1'
    })
    expect(models[1].endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES])
    expect(resolveEffectiveEndpoint(provider, makeModel({ ...models[1] }))).toMatchObject({
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
  })

  it('uses the configured models URL, credentials and abort signal', async () => {
    aiSdkGetFromApiMock.mockResolvedValueOnce({ value: { data: [{ id: 'bot', supported_endpoints: [] }] } })
    const signal = new AbortController().signal
    const { models } = await listModels(
      makeProvider({
        ...provider,
        id: 'commandcode-copy',
        presetProviderId: 'commandcode',
        settings: { extraHeaders: { 'X-Custom': 'keep' } }
      }),
      signal
    )
    expect(models[0].endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS])
    const request = aiSdkGetFromApiMock.mock.calls[0][0]
    expect(request.url).toBe('https://api.commandcode.ai/provider/v1/models')
    expect(request.abortSignal).toBe(signal)
    expect(new Headers(request.headers).get('authorization')).toBe('Bearer AIza-secret-key')
    expect(new Headers(request.headers).get('x-custom')).toBe('keep')
  })
})

describe('listModels: DotHoosh live catalog', () => {
  const openaiListing = {
    data: [
      {
        id: 'gpt-5',
        context_length: 400000,
        max_output_tokens: 50000,
        pricing: { prompt: '0.00000125', completion: '0.00001', input_cache_read: '0.000000125' },
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        supported_parameters: ['tools'],
        protocols: [{ protocol: 'openai-responses' }]
      }
    ]
  }
  const anthropicListing = { data: [{ id: 'claude-opus-5', type: 'model', display_name: 'Claude Opus 5' }] }
  const provider = () =>
    makeProvider({
      id: 'dothoosh',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://gateway.dothoosh.com' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://gateway.dothoosh.com/anthropic' }
      }
    })
  const answerByUrl = (anthropic: unknown = anthropicListing) =>
    aiSdkGetFromApiMock.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/anthropic/v1/models')) {
        if (anthropic instanceof Error) throw anthropic
        return { value: anthropic }
      }
      return { value: openaiListing }
    })

  it('lists models, limits and per-million prices from both listings at the keyed base URL', async () => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    answerByUrl()

    const { models } = await listModels(provider())

    const urls = aiSdkGetFromApiMock.mock.calls.map(([arg]) => arg.url)
    expect(urls).toEqual(
      expect.arrayContaining([
        'https://gateway.dothoosh.com/v1/models',
        'https://gateway.dothoosh.com/anthropic/v1/models'
      ])
    )
    const openaiCall = aiSdkGetFromApiMock.mock.calls.find(
      ([arg]) => arg.url.endsWith('/v1/models') && !arg.url.includes('anthropic')
    )!
    expect(openaiCall[0].headers).toMatchObject({ authorization: 'Bearer dh-key' })
    expect(openaiCall[0].headers).not.toHaveProperty('x-api-key')
    expect(models.map((m) => m.apiModelId)).toEqual(['gpt-5', 'claude-opus-5'])
    expect(models[0]).toMatchObject({
      contextWindow: 400000,
      maxOutputTokens: 50000,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      pricing: {
        input: { perMillionTokens: 1.25 },
        output: { perMillionTokens: 10 },
        cacheRead: { perMillionTokens: 0.125 }
      }
    })
    expect(models[1]).toMatchObject({ name: 'Claude Opus 5', endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })
  })

  it('reads the public mirror, with no credentials, before a key exists', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(provider())

    const calls = aiSdkGetFromApiMock.mock.calls.map(([arg]) => arg)
    expect(calls.map((c) => c.url).sort()).toEqual([
      'https://www.dothoosh.com/gateway/anthropic/v1/models',
      'https://www.dothoosh.com/gateway/v1/models'
    ])
    for (const call of calls) {
      expect(call.headers).not.toHaveProperty('authorization')
      expect(call.headers).not.toHaveProperty('x-api-key')
    }
  })

  it('keeps the OpenAI-route models when the Anthropic listing fails', async () => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    answerByUrl(new Error('boom'))

    const { models } = await listModels(provider())

    expect(models.map((m) => m.apiModelId)).toEqual(['gpt-5'])
  })

  const relayProvider = () =>
    makeProvider({
      id: 'dothoosh',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://relay.example/anthropic' }
      }
    })
  const calledUrls = () => aiSdkGetFromApiMock.mock.calls.map(([arg]) => arg.url as string)

  it('reads a custom base URL, not the mirror, when no key is set', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(relayProvider())

    expect(calledUrls().sort()).toEqual([
      'https://relay.example/anthropic/v1/models',
      'https://relay.example/v1/models'
    ])
    for (const [arg] of aiSdkGetFromApiMock.mock.calls) {
      expect(arg.headers).not.toHaveProperty('authorization')
      expect(arg.headers).not.toHaveProperty('x-api-key')
    }
  })

  it.each([
    ['a versioned Anthropic base', 'https://gateway.dothoosh.com', 'https://gateway.dothoosh.com/anthropic/v1'],
    ['versioned bases on both routes', 'https://gateway.dothoosh.com/v1', 'https://gateway.dothoosh.com/anthropic/v1/'],
    ['an unversioned Anthropic base', 'https://gateway.dothoosh.com', 'https://gateway.dothoosh.com/anthropic']
  ])('never doubles the API version for %s', async (_label, chatBase, anthropicBase) => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    answerByUrl()

    await listModels(
      makeProvider({
        id: 'dothoosh',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: chatBase },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: anthropicBase }
        }
      }),
      undefined,
      { throwOnError: true }
    )

    expect(calledUrls().sort()).toEqual([
      'https://gateway.dothoosh.com/anthropic/v1/models',
      'https://gateway.dothoosh.com/v1/models'
    ])
  })

  it('reads the Anthropic listing from a custom host and OpenAI from the mirror when only the Anthropic base is custom', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    const { models } = await listModels(
      makeProvider({
        id: 'dothoosh',
        presetProviderId: 'dothoosh',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        settings: { extraHeaders: { 'X-Tenant': 'acme' } },
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://gateway.dothoosh.com' },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://anthropic.example.test/anthropic' }
        }
      })
    )

    const openaiCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => arg.url.endsWith('/v1/models'))![0]
    const anthropicCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) =>
      arg.url.startsWith('https://anthropic.example.test/')
    )![0]
    expect(openaiCall.url).toBe('https://www.dothoosh.com/gateway/v1/models')
    expect(Object.keys(openaiCall.headers ?? {})).toEqual([])
    expect(anthropicCall.url).toBe('https://anthropic.example.test/anthropic/v1/models')
    expect(anthropicCall.headers).not.toHaveProperty('x-api-key')
    expect(anthropicCall.headers).not.toHaveProperty('authorization')
    expect(anthropicCall.headers).toMatchObject({ 'x-tenant': 'acme' })
    expect(models.map((m) => m.apiModelId)).toEqual(['gpt-5', 'claude-opus-5'])
  })

  it('reads the OpenAI listing from a custom host and the Anthropic listing from the mirror when only the OpenAI base is custom', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(
      makeProvider({
        id: 'dothoosh',
        presetProviderId: 'dothoosh',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        settings: { extraHeaders: { 'X-Tenant': 'acme' } },
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example' },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://gateway.dothoosh.com/anthropic' }
        }
      })
    )

    const openaiCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => arg.url.startsWith('https://relay.example/'))![0]
    const anthropicCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => arg.url.includes('/anthropic/'))![0]
    expect(openaiCall.url).toBe('https://relay.example/v1/models')
    expect(openaiCall.headers).toMatchObject({ 'x-tenant': 'acme' })
    expect(openaiCall.headers).not.toHaveProperty('authorization')
    expect(anthropicCall.url).toBe('https://www.dothoosh.com/gateway/anthropic/v1/models')
    expect(Object.keys(anthropicCall.headers ?? {})).toEqual([])
  })

  it('sends no provider headers to the public mirror', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()
    const withHeaders = makeProvider({
      id: 'dothoosh',
      presetProviderId: 'dothoosh',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      settings: { extraHeaders: { 'X-Tenant': 'acme' } },
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://gateway.dothoosh.com' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://gateway.dothoosh.com/anthropic' }
      }
    })

    await listModels(withHeaders)

    expect(calledUrls().every((url) => url.startsWith('https://www.dothoosh.com/gateway/'))).toBe(true)
    for (const [arg] of aiSdkGetFromApiMock.mock.calls) {
      expect(Object.keys(arg.headers ?? {})).toEqual([])
    }
  })

  const tenantProvider = (openaiBase: string, anthropicBase: string) =>
    makeProvider({
      id: 'dothoosh',
      presetProviderId: 'dothoosh',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      settings: { extraHeaders: { 'X-Tenant': 'acme' } },
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: openaiBase },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: anthropicBase }
      }
    })

  it('reads the mirror through a www base on the keyless OpenAI route without provider headers', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(tenantProvider('https://www.dothoosh.com/gateway', 'https://gateway.dothoosh.com/anthropic'))

    const openaiCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => !arg.url.includes('/anthropic/'))![0]
    expect(openaiCall.url).toBe('https://www.dothoosh.com/gateway/v1/models')
    for (const [arg] of aiSdkGetFromApiMock.mock.calls) {
      expect(Object.keys(arg.headers ?? {})).toEqual([])
    }
  })

  it.each([
    [
      'the keyless Anthropic route typed as the mirror URL',
      'https://gateway.dothoosh.com',
      'https://www.dothoosh.com/gateway/anthropic'
    ],
    [
      'an upper-case mirror URL on the keyless OpenAI route',
      'HTTPS://WWW.DOTHOOSH.COM/gateway',
      'https://gateway.dothoosh.com/anthropic'
    ]
  ])('sends no provider headers to the mirror when %s', async (_label, openaiBase, anthropicBase) => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(tenantProvider(openaiBase, anthropicBase))

    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(2)
    for (const [arg] of aiSdkGetFromApiMock.mock.calls) {
      expect(Object.keys(arg.headers ?? {})).toEqual([])
    }
  })

  it.each([
    ['www host', 'https://www.dothoosh.com/gateway', 'https://www.dothoosh.com/gateway/anthropic'],
    ['apex host', 'https://dothoosh.com/gateway', 'https://dothoosh.com/gateway/anthropic'],
    ['upper-case host', 'HTTPS://WWW.DOTHOOSH.COM/gateway', 'HTTPS://WWW.DOTHOOSH.COM/gateway/anthropic'],
    ['trailing-dot host', 'https://www.dothoosh.com./gateway', 'https://www.dothoosh.com./gateway/anthropic'],
    ['explicit port', 'https://www.dothoosh.com:443/gateway', 'https://www.dothoosh.com:443/gateway/anthropic']
  ])(
    'never sends the saved key or provider headers to the public mirror (%s, key set)',
    async (_label, openaiBase, anthropicBase) => {
      getRotatedApiKeyMock.mockReturnValue('dh-key')
      answerByUrl()

      await listModels(tenantProvider(openaiBase, anthropicBase))

      expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(2)
      for (const [arg] of aiSdkGetFromApiMock.mock.calls) {
        expect(Object.keys(arg.headers ?? {})).toEqual([])
      }
    }
  )

  it('never sends the saved key to the mirror on one route, and still sends it to its own host on the other', async () => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    answerByUrl()

    await listModels(tenantProvider('https://www.dothoosh.com/gateway', 'https://gateway.dothoosh.com/anthropic'))

    const openaiCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => !arg.url.includes('/anthropic/'))![0]
    const anthropicCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => arg.url.includes('/anthropic/'))![0]
    expect(Object.keys(openaiCall.headers ?? {})).toEqual([])
    expect(anthropicCall.url).toBe('https://gateway.dothoosh.com/anthropic/v1/models')
    expect(anthropicCall.headers).toMatchObject({ 'x-api-key': 'dh-key', 'x-tenant': 'acme' })
  })

  it('treats a key-bearing request to the public mirror as the mirror: an empty listing is an outage', async () => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    aiSdkGetFromApiMock.mockResolvedValue({ value: { data: [] } })

    await expect(
      listModels(
        tenantProvider('https://www.dothoosh.com/gateway', 'https://www.dothoosh.com/gateway/anthropic'),
        undefined,
        { throwOnError: true }
      )
    ).rejects.toThrow()
  })

  it('sends no provider headers when the keyless OpenAI base has a trailing-dot mirror host', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(tenantProvider('https://www.dothoosh.com./gateway', 'https://gateway.dothoosh.com/anthropic'))

    const openaiCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => !arg.url.includes('/anthropic/'))![0]
    expect(openaiCall.url).toBe('https://www.dothoosh.com./gateway/v1/models')
    for (const [arg] of aiSdkGetFromApiMock.mock.calls) {
      expect(Object.keys(arg.headers ?? {})).toEqual([])
    }
  })

  it('sends no provider headers when the keyless OpenAI base is the apex host that redirects to the mirror', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(tenantProvider('https://dothoosh.com/gateway', 'https://gateway.dothoosh.com/anthropic'))

    const openaiCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => !arg.url.includes('/anthropic/'))![0]
    expect(openaiCall.url).toBe('https://dothoosh.com/gateway/v1/models')
    for (const [arg] of aiSdkGetFromApiMock.mock.calls) {
      expect(Object.keys(arg.headers ?? {})).toEqual([])
    }
  })

  it('keeps provider headers on a keyless base under a different registrable domain', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(
      tenantProvider('https://relay.dothoosh.example/gateway', 'https://relay.dothoosh.example/anthropic')
    )

    const openaiCall = aiSdkGetFromApiMock.mock.calls.find(([arg]) => !arg.url.includes('/anthropic/'))![0]
    expect(openaiCall.url).toBe('https://relay.dothoosh.example/gateway/v1/models')
    expect(openaiCall.headers).toMatchObject({ 'x-tenant': 'acme' })
  })

  it('keeps provider headers on a keyless custom relay for both routes', async () => {
    getRotatedApiKeyMock.mockReturnValue('')
    answerByUrl()

    await listModels(tenantProvider('https://relay.example', 'https://relay.example/anthropic'))

    expect(aiSdkGetFromApiMock).toHaveBeenCalledTimes(2)
    for (const [arg] of aiSdkGetFromApiMock.mock.calls) {
      expect(arg.headers).toMatchObject({ 'x-tenant': 'acme' })
    }
  })

  it('follows has_more on the Anthropic listing and lists every page', async () => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    aiSdkGetFromApiMock.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/anthropic/v1/models')) {
        return { value: { data: [{ id: 'claude-opus-5' }], has_more: true, last_id: 'claude-opus-5' } }
      }
      if (url.endsWith('/anthropic/v1/models?after_id=claude-opus-5')) {
        return { value: { data: [{ id: 'claude-haiku-5' }], has_more: false } }
      }
      return { value: openaiListing }
    })

    const { models } = await listModels(provider())

    expect(models.map((m) => m.apiModelId)).toEqual(['gpt-5', 'claude-opus-5', 'claude-haiku-5'])
  })

  it('lists no Anthropic model at all when a later page fails, rather than half of them', async () => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    aiSdkGetFromApiMock.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/anthropic/v1/models')) {
        return { value: { data: [{ id: 'claude-opus-5' }], has_more: true, last_id: 'claude-opus-5' } }
      }
      if (url.includes('/anthropic/v1/models?after_id=')) throw new Error('page 2 down')
      return { value: openaiListing }
    })

    const { models } = await listModels(provider())

    expect(models.map((m) => m.apiModelId)).toEqual(['gpt-5'])
  })

  it('accepts a well-formed empty list on one route for a keyed request', async () => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    aiSdkGetFromApiMock.mockImplementation(async ({ url }: { url: string }) =>
      url.includes('/anthropic/') ? { value: anthropicListing } : { value: { data: [] } }
    )

    const { models } = await listModels(provider(), undefined, { throwOnError: true })

    expect(models.map((m) => m.apiModelId)).toEqual(['claude-opus-5'])
  })

  it.each([
    ['both routes are empty', { data: [] }, { data: [] }],
    ['a route has rows but none usable', { data: [{ nope: true }, null] }, anthropicListing]
  ])('rejects the keyed listing when %s instead of replacing the catalog', async (_name, openai, anthropic) => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    aiSdkGetFromApiMock.mockImplementation(async ({ url }: { url: string }) => ({
      value: url.includes('/anthropic/') ? anthropic : openai
    }))

    await expect(listModels(provider(), undefined, { throwOnError: true })).rejects.toThrow(/DotHoosh/)
  })

  it.each([
    ['OpenAI', { data: [] }, anthropicListing],
    ['Anthropic', openaiListing, { data: [] }]
  ])('rejects the public mirror when its %s listing is empty', async (_route, openai, anthropic) => {
    getRotatedApiKeyMock.mockReturnValue('')
    aiSdkGetFromApiMock.mockImplementation(async ({ url }: { url: string }) => ({
      value: url.includes('/anthropic/') ? anthropic : openai
    }))

    await expect(listModels(provider(), undefined, { throwOnError: true })).rejects.toThrow(/DotHoosh/)
  })

  describe('per-route mirror validation', () => {
    const openaiCustom = 'https://llm.example.test/v1'
    const anthropicCustom = 'https://llm.example.test/anthropic'
    const mixedProvider = (openaiBase: string, anthropicBase: string) =>
      makeProvider({
        id: 'dothoosh',
        presetProviderId: 'dothoosh',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: openaiBase },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: anthropicBase }
        }
      })
    const answerRoutes = (openai: unknown, anthropic: unknown) =>
      aiSdkGetFromApiMock.mockImplementation(async ({ url }: { url: string }) => ({
        value: url.includes('/anthropic/') ? anthropic : openai
      }))

    it('rejects an empty public Anthropic mirror when only the OpenAI base is custom (no key)', async () => {
      getRotatedApiKeyMock.mockReturnValue('')
      answerRoutes(openaiListing, { data: [], has_more: false })

      await expect(
        listModels(mixedProvider(openaiCustom, 'https://gateway.dothoosh.com/anthropic'), undefined, {
          throwOnError: true
        })
      ).rejects.toThrow(/DotHoosh public anthropic listing is empty/)
    })

    it('rejects an empty public OpenAI mirror when only the Anthropic base is custom (no key)', async () => {
      getRotatedApiKeyMock.mockReturnValue('')
      answerRoutes({ data: [] }, anthropicListing)

      await expect(
        listModels(mixedProvider('https://gateway.dothoosh.com', anthropicCustom), undefined, { throwOnError: true })
      ).rejects.toThrow(/DotHoosh public openai listing is empty/)
    })

    it('rejects an empty public OpenAI mirror when the OpenAI base is typed as the mirror URL (no key)', async () => {
      getRotatedApiKeyMock.mockReturnValue('')
      answerRoutes({ data: [] }, anthropicListing)

      await expect(
        listModels(
          mixedProvider('https://www.dothoosh.com/gateway', 'https://gateway.dothoosh.com/anthropic'),
          undefined,
          {
            throwOnError: true
          }
        )
      ).rejects.toThrow(/DotHoosh public openai listing is empty/)
    })

    it('rejects an empty public Anthropic mirror when the Anthropic base is typed as the mirror URL (no key)', async () => {
      getRotatedApiKeyMock.mockReturnValue('')
      answerRoutes(openaiListing, { data: [], has_more: false })

      await expect(
        listModels(
          mixedProvider('https://gateway.dothoosh.com', 'https://www.dothoosh.com/gateway/anthropic'),
          undefined,
          {
            throwOnError: true
          }
        )
      ).rejects.toThrow(/DotHoosh public anthropic listing is empty/)
    })

    it('[guard] rejects public Anthropic rows that are none usable', async () => {
      getRotatedApiKeyMock.mockReturnValue('')
      answerRoutes(openaiListing, { data: [{ nope: true }, { nope: 2 }], has_more: false })

      await expect(
        listModels(mixedProvider(openaiCustom, 'https://gateway.dothoosh.com/anthropic'), undefined, {
          throwOnError: true
        })
      ).rejects.toThrow(/DotHoosh anthropic listing has 2 rows but none usable/)
    })

    it('[guard] accepts an empty route on a custom host when both bases are custom (no key)', async () => {
      getRotatedApiKeyMock.mockReturnValue('')
      answerRoutes({ data: [] }, anthropicListing)

      const { models } = await listModels(mixedProvider(openaiCustom, anthropicCustom), undefined, {
        throwOnError: true
      })

      expect(models.map((m) => m.apiModelId)).toEqual(['claude-opus-5'])
    })

    it('[guard] accepts an empty route for a keyed request', async () => {
      getRotatedApiKeyMock.mockReturnValue('dh-key')
      answerRoutes({ data: [] }, anthropicListing)

      const { models } = await listModels(
        mixedProvider(openaiCustom, 'https://gateway.dothoosh.com/anthropic'),
        undefined,
        {
          throwOnError: true
        }
      )

      expect(models.map((m) => m.apiModelId)).toEqual(['claude-opus-5'])
    })

    it('[guard] rejects an empty Anthropic mirror when both bases are the default (no key)', async () => {
      getRotatedApiKeyMock.mockReturnValue('')
      answerRoutes(openaiListing, { data: [], has_more: false })

      await expect(listModels(provider(), undefined, { throwOnError: true })).rejects.toThrow(
        /DotHoosh public anthropic listing is empty/
      )
    })

    it('[guard] unions both non-empty routes, each requested at its own URL (no key, mixed config)', async () => {
      getRotatedApiKeyMock.mockReturnValue('')
      answerRoutes(openaiListing, anthropicListing)

      const { models } = await listModels(
        mixedProvider(openaiCustom, 'https://gateway.dothoosh.com/anthropic'),
        undefined,
        { throwOnError: true }
      )

      expect(models.map((m) => m.apiModelId)).toEqual(['gpt-5', 'claude-opus-5'])
      expect(calledUrls().sort()).toEqual([
        'https://llm.example.test/v1/models',
        'https://www.dothoosh.com/gateway/anthropic/v1/models'
      ])
    })
  })

  it('fails the list when the OpenAI listing fails and errors are requested', async () => {
    getRotatedApiKeyMock.mockReturnValue('dh-key')
    aiSdkGetFromApiMock.mockRejectedValue(new Error('down'))

    await expect(listModels(provider(), undefined, { throwOnError: true })).rejects.toThrow('down')
    expect((await listModels(provider())).models).toEqual([])
  })
})
