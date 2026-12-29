import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

import { createOpenAI, type OpenAIProviderSettings } from '@ai-sdk/openai'
import { createOpenAICompatible, type OpenAICompatibleProviderSettings } from '@ai-sdk/openai-compatible'
import type { ImageModelV3CallOptions } from '@ai-sdk/provider'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type CherryInProviderSettings, createCherryIn } from '@cherrystudio/ai-sdk-provider'
import { readProviderRegistry, RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel } from '@data/services/ProviderRegistryService'
import type * as CherryCloudProviderModule from '@main/ai/provider/cherryCloud'
import {
  CHERRY_CLOUD_MODEL_GROUP,
  CHERRY_CLOUD_PROVIDER_ID,
  CHERRYAI_API_BASE_URL,
  CHERRYAI_DEFAULT_MODEL_ID,
  CHERRYAI_DEFAULT_MODEL_NAME,
  CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
  CHERRYAI_PROVIDER_ID
} from '@shared/data/presets/cherryai'
import {
  LOCAL_EMBEDDING_MODEL_ID,
  LOCAL_EMBEDDING_PROVIDER_ID,
  LOCAL_EMBEDDING_UNIQUE_MODEL_ID
} from '@shared/data/presets/localEmbedding'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { AuthConfig } from '@shared/data/types/provider'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { customFetch } from '../../utils/customFetch'
import { splitParamValues } from '../../utils/imageOptions'
import { resolveImageTransport } from '../custom/imageTransportRegistry'
import { createNewApi, type NewApiProviderSettings } from '../custom/newapiProvider'
import { buildVendorProviderOptions } from '../custom/wire/buildImageRequest'
import { WIRE_REGISTRY } from '../custom/wire/wireProfile'
import { resolveEffectiveEndpoint, resolveWireModelId } from '../endpoint'
import { resolveSdkConfig } from '../sdkConfig'

// Key-backed builders resolve their serving API key lazily; Vertex/Bedrock read
// provider auth config from the direct-import ProviderService singleton. Mock
// both at the module boundary so dispatch runs without touching the DB.
const { resolveApiKeyMock, getAuthConfigMock, getByProviderIdMock } = vi.hoisted(() => ({
  resolveApiKeyMock: vi.fn(),
  getAuthConfigMock: vi.fn<(providerId: string) => AuthConfig | null>(),
  getByProviderIdMock: vi.fn()
}))
const { buildCherryCloudProviderConfigMock, generateSignatureMock, getCopilotTokenMock } = vi.hoisted(() => ({
  buildCherryCloudProviderConfigMock: vi.fn(),
  generateSignatureMock: vi.fn(),
  getCopilotTokenMock: vi.fn()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: resolveApiKeyMock,
    getAuthConfig: getAuthConfigMock,
    getByProviderId: getByProviderIdMock
  }
}))

vi.mock('@main/ai/provider/cherryai', () => ({
  generateSignature: generateSignatureMock
}))

vi.mock('@main/ai/provider/cherryCloud', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryCloudProviderModule>()),
  buildCherryCloudProviderConfig: buildCherryCloudProviderConfigMock
}))

vi.mock('@main/services/CopilotService', () => ({
  copilotService: {
    getToken: getCopilotTokenMock
  }
}))

// Import the SUT after the mock is declared.
const { providerToAiSdkConfig, resolveProviderAiSdkConfig } = await import('../config')
const { ModelUnavailableError } = await import('../cherryCloud')

beforeEach(() => {
  vi.clearAllMocks()
  resolveApiKeyMock.mockImplementation((_providerId: string, override?: string) => ({
    value: override ?? 'sk-test-key',
    apiKeySelection: override
      ? { attribution: 'unknown' }
      : { attribution: 'explicit', id: 'test-key', masked: 'sk-t****-key' }
  }))
  getAuthConfigMock.mockReturnValue(null)
  buildCherryCloudProviderConfigMock.mockReturnValue({
    providerId: 'anthropic',
    providerSettings: { baseURL: 'https://cloud.cherryai.com.cn/v1', apiKey: 'managed-session' }
  })
  getCopilotTokenMock.mockResolvedValue({ token: 'copilot-token' })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// The reasoning fallback and compatible-chat SSE filter must still delegate
// requests to Chromium's proxy-aware net.fetch.
async function expectFetchDelegatesToCustomFetch(fetchFn: unknown) {
  expect(fetchFn).toEqual(expect.any(Function))
  vi.mocked(net.fetch).mockResolvedValue(new Response('{}'))
  await (fetchFn as typeof fetch)('https://example.com/v1/chat/completions', { method: 'POST', body: '{}' })
  expect(net.fetch).toHaveBeenCalled()
}

describe('SSE keepalive routing', () => {
  const chat = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  const responses = ENDPOINT_TYPE.OPENAI_RESPONSES
  const heartbeat = 'data: : keepalive\n\n'

  it.each([
    [chat, undefined, 'openai-compatible', ': <omitted keepalive>\n'],
    [undefined, undefined, 'openai-compatible', ': <omitted keepalive>\n'],
    [chat, 'openai', 'openai-chat', heartbeat],
    [responses, 'openai', 'openai', heartbeat],
    [responses, undefined, 'open-responses', heartbeat],
    [chat, 'openrouter', 'openrouter', heartbeat],
    [chat, 'openai-compatible', 'moonshot', heartbeat, 'moonshot'],
    [ENDPOINT_TYPE.OPENAI_EMBEDDINGS, undefined, 'openai-compatible', heartbeat]
  ] as const)(
    'routes %s with family %s to %s',
    async (endpoint, adapterFamily, expectedId, expectedBody, presetProviderId?: string) => {
      const provider = makeProvider({
        id: 'custom',
        presetProviderId,
        endpointConfigs: { [endpoint ?? chat]: { baseUrl: 'https://example.test/v1', adapterFamily } }
      })
      const model = makeModel({ providerId: provider.id, endpointTypes: endpoint ? [endpoint] : [] })
      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe(expectedId)
      vi.mocked(net.fetch).mockResolvedValueOnce(
        new Response(heartbeat, { headers: { 'content-type': 'text/event-stream' } })
      )
      const response = await config.providerSettings.fetch!('https://example.test/v1')
      expect(await response.text()).toBe(expectedBody)
    }
  )
})

describe('providerToAiSdkConfig — builder dispatch matrix', () => {
  it.each([
    { host: 'api.groq.com', implicitEndpoint: false },
    { host: 'api.groq.com', implicitEndpoint: true },
    { host: 'api.groq.com.example.test', implicitEndpoint: false },
    { host: 'api.groq.com.example.test', implicitEndpoint: true }
  ])(
    'serializes reasoning history for $host with implicit endpoint=$implicitEndpoint',
    async ({ host, implicitEndpoint }) => {
      const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      const provider = makeProvider({
        id: 'custom-openai',
        ...(!implicitEndpoint && { defaultChatEndpoint: endpoint }),
        endpointConfigs: { [endpoint]: { baseUrl: `https://${host}/openai/v1` } }
      })
      const configuredModel = makeModel({ providerId: provider.id, apiModelId: 'test-model' })
      const resolvedEndpoint = resolveEffectiveEndpoint(provider, configuredModel)
      const { sdkConfig: config } = await resolveSdkConfig(provider, configuredModel, resolvedEndpoint)
      expect(config.providerId).toBe('openai-compatible')
      if (config.providerId !== 'openai-compatible') throw new Error('Expected Chat Completions adapter')
      let messages: unknown[] | undefined
      let requestUrl: string | undefined
      const model = createOpenAICompatible({
        ...(config.providerSettings as OpenAICompatibleProviderSettings),
        fetch: async (url, init) => {
          requestUrl = String(url)
          messages = JSON.parse(String(init?.body)).messages
          throw new Error('request captured')
        }
      }).languageModel(config.modelId)

      await expect(
        model.doGenerate({
          prompt: [
            { role: 'user', content: [{ type: 'text', text: 'Earlier prompt' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'Previous answer' }] },
            { role: 'user', content: [{ type: 'text', text: 'Follow-up' }] },
            {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: 'Previous reasoning' },
                { type: 'text', text: 'Second answer' }
              ]
            },
            { role: 'user', content: [{ type: 'text', text: 'Another question' }] }
          ]
        })
      ).rejects.toThrow('request captured')
      expect(requestUrl).toBe(`https://${host}/openai/v1/chat/completions`)
      expect(messages?.[1]).toMatchObject({ role: 'assistant', content: 'Previous answer' })
      expect(messages?.[3]).toMatchObject({ role: 'assistant', content: 'Second answer' })
      if (host === 'api.groq.com') {
        expect(messages?.[1]).not.toHaveProperty('reasoning_content')
        expect(messages?.[3]).not.toHaveProperty('reasoning_content')
      } else {
        expect(messages?.[1]).toHaveProperty('reasoning_content', '')
        expect(messages?.[3]).toHaveProperty('reasoning_content', 'Previous reasoning')
      }
    }
  )

  it.each([ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS])(
    'passes managed Cherry Cloud %s models to its credential-free transport',
    async (endpointType) => {
      const provider = makeProvider({ id: CHERRY_CLOUD_PROVIDER_ID, presetProviderId: CHERRYAI_PROVIDER_ID })
      const model = makeModel({
        id: `${CHERRY_CLOUD_PROVIDER_ID}::deepseek-go`,
        apiModelId: 'deepseek-go',
        providerId: CHERRY_CLOUD_PROVIDER_ID,
        group: CHERRY_CLOUD_MODEL_GROUP,
        endpointTypes: [endpointType]
      })

      const resolved = await resolveProviderAiSdkConfig(provider, model)

      expect(resolved.credentialReceipt).toEqual({ attribution: 'unknown' })
      expect(buildCherryCloudProviderConfigMock.mock.calls[0][0]).toBe(endpointType)
      expect(resolveApiKeyMock).not.toHaveBeenCalled()
    }
  )

  it('does not route an ordinary CherryAI model from its display group', async () => {
    const provider = makeProvider({ id: CHERRYAI_PROVIDER_ID })
    const model = makeModel({
      id: `${CHERRYAI_PROVIDER_ID}::custom-model`,
      apiModelId: 'custom-model',
      providerId: CHERRYAI_PROVIDER_ID,
      group: CHERRY_CLOUD_MODEL_GROUP
    })

    await resolveProviderAiSdkConfig(provider, model)

    expect(buildCherryCloudProviderConfigMock).not.toHaveBeenCalled()
    expect(resolveApiKeyMock).toHaveBeenCalledWith(CHERRYAI_PROVIDER_ID, undefined)
  })

  it('keeps the managed CherryAI default model on its API-key HMAC transport', async () => {
    const provider = makeProvider({ id: CHERRYAI_PROVIDER_ID })
    const model = makeModel({
      id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
      apiModelId: CHERRYAI_DEFAULT_MODEL_ID,
      providerId: CHERRYAI_PROVIDER_ID,
      group: 'Qwen'
    })

    const resolved = await resolveProviderAiSdkConfig(provider, model)

    expect(resolved.config.providerId).toBe('openai-compatible')
    expect(buildCherryCloudProviderConfigMock).not.toHaveBeenCalled()
    expect(resolveApiKeyMock).toHaveBeenCalledWith(CHERRYAI_PROVIDER_ID, undefined)
  })

  it('uses an explicit API key override instead of the provider rotation key', async () => {
    const provider = makeProvider({ id: 'openai' })
    const model = makeModel({ id: 'openai::gpt-4o', apiModelId: 'gpt-4o', providerId: 'openai' })

    const config = await providerToAiSdkConfig(provider, model, { apiKeyOverride: 'sk-selected' })
    expect((config.providerSettings as Record<string, unknown>).apiKey).toBe('sk-selected')
  })

  it('returns the safe provenance captured with the serving key', async () => {
    const apiKeySelection = {
      attribution: 'explicit',
      id: 'key-a',
      label: 'Primary',
      masked: 'sk-a****aaaa'
    } as const
    resolveApiKeyMock.mockReturnValue({ value: 'sk-selected', apiKeySelection })
    const provider = makeProvider({ id: 'openai' })
    const model = makeModel({ id: 'openai::gpt-4o', apiModelId: 'gpt-4o', providerId: 'openai' })

    const resolved = await resolveProviderAiSdkConfig(provider, model)

    expect((resolved.config.providerSettings as Record<string, unknown>).apiKey).toBe('sk-selected')
    expect(resolved.credentialReceipt).toEqual(apiKeySelection)
  })

  it('records the provider-level auth mechanism when the SDK builder replaces the selected key', async () => {
    getAuthConfigMock.mockReturnValue({
      type: 'iam-gcp',
      project: 'my-project',
      location: 'global',
      credentials: {
        client_email: 'vertex@example.com',
        private_key: '-----BEGIN PRIVATE KEY-----\\ndGVzdA==\\n-----END PRIVATE KEY-----'
      }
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
      id: 'vertex::gemini-2.0-flash',
      apiModelId: 'gemini-2.0-flash',
      providerId: 'vertex',
      endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
    })

    const resolved = await resolveProviderAiSdkConfig(provider, model)

    expect(resolved.credentialReceipt).toEqual({ attribution: 'auth', method: 'iam-gcp' })
    expect((resolved.config.providerSettings as Record<string, unknown>).apiKey).toBeUndefined()
    expect(resolveApiKeyMock).not.toHaveBeenCalled()
  })

  it('does not infer external CLI auth from registry metadata outside its runtime owner', async () => {
    resolveApiKeyMock.mockReturnValue({ value: '', apiKeySelection: { attribution: 'unknown' } })
    const provider = makeProvider({
      id: 'claude-code',
      authMethods: ['external-cli'],
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' }
      }
    })
    const model = makeModel({
      id: 'claude-code::claude-sonnet-4',
      apiModelId: 'claude-sonnet-4',
      providerId: 'claude-code'
    })

    const resolved = await resolveProviderAiSdkConfig(provider, model)

    expect(resolved.credentialReceipt).toEqual({ attribution: 'unknown' })
  })

  it('merges Copilot extra headers over defaults case-insensitively', async () => {
    const provider = makeProvider({
      id: 'copilot',
      authType: 'oauth',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.githubcopilot.com',
          adapterFamily: 'github-copilot-openai-compatible'
        }
      },
      settings: {
        extraHeaders: { 'User-Agent': 'CustomAgent/1.0', 'X-Custom': 'on' }
      }
    })
    const model = makeModel({
      id: 'copilot::gpt-4o',
      apiModelId: 'gpt-4o',
      providerId: 'copilot',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })

    const config = await providerToAiSdkConfig(provider, model)
    const headers = (config.providerSettings as { headers: Record<string, string> }).headers
    const normalizedHeaders = new Headers(headers)

    expect(normalizedHeaders.get('user-agent')).toBe('CustomAgent/1.0')
    expect(normalizedHeaders.get('x-custom')).toBe('on')
    expect(Object.keys(headers).filter((name) => name.toLowerCase() === 'user-agent')).toHaveLength(1)
  })

  it('routes copied Copilot providers (uuid id + presetProviderId) through the Copilot OAuth builder', async () => {
    const provider = makeProvider({
      id: 'c1a2b3c4-d5e6-4f80-9012-3456789abcde',
      presetProviderId: 'copilot',
      authType: 'oauth',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.githubcopilot.com',
          adapterFamily: 'github-copilot-openai-compatible'
        }
      }
    })
    const model = makeModel({
      id: `${provider.id}::gpt-4o`,
      apiModelId: 'gpt-4o',
      providerId: provider.id,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })

    const config = await providerToAiSdkConfig(provider, model)
    const settings = config.providerSettings as { apiKey?: string; headers?: Record<string, string> }

    expect(getCopilotTokenMock).toHaveBeenCalledTimes(1)
    expect(config.providerId).toBe('github-copilot-openai-compatible')
    expect(settings.apiKey).toBe('copilot-token')
    expect(new Headers(settings.headers).get('copilot-integration-id')).toBe('vscode-chat')
  })

  describe('Command Code session header', () => {
    const baseUrl = 'https://api.commandcode.ai/provider/v1'
    it.each([
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'openai-compatible', 'openai-compatible'],
      [ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai', 'openai'],
      [ENDPOINT_TYPE.OPENAI_RESPONSES, undefined, 'open-responses'],
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'anthropic', 'anthropic']
    ] as const)('keeps the %s adapter %s for a derived provider', async (endpoint, adapterFamily, expected) => {
      const provider = makeProvider({
        id: 'custom-commandcode',
        presetProviderId: 'commandcode',
        defaultChatEndpoint: endpoint,
        endpointConfigs: { [endpoint]: { baseUrl, adapterFamily } }
      })
      const config = await providerToAiSdkConfig(
        provider,
        makeModel({ providerId: provider.id, endpointTypes: [endpoint] })
      )
      expect(config.providerId).toBe(expected)
      if (expected === 'open-responses')
        expect(config.providerSettings).toMatchObject({ name: 'openai', url: baseUrl + '/responses' })
      expect(config.conversationHeader).toBe('CommandCode-Session-Id')
    })

    it.each(['CommandCode-Session-Id', 'commandcode-session-id'])('respects an explicit %s', async (name) => {
      const provider = makeProvider({
        id: 'commandcode',
        settings: { extraHeaders: { [name]: 'custom' } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl, adapterFamily: 'openai-compatible' } }
      })
      const config = await providerToAiSdkConfig(provider, makeModel({ providerId: provider.id }))
      expect(config.providerSettings).toMatchObject({ headers: { [name]: 'custom' } })
      expect(config.conversationHeader).toBeUndefined()
    })
  })

  describe('OpenCode Go session header', () => {
    const model = makeModel({
      id: 'custom-opencode::glm-5',
      apiModelId: 'glm-5',
      providerId: 'custom-opencode',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })

    it('declares the conversation header for providers derived from the OpenCode preset', async () => {
      const provider = makeProvider({
        id: 'custom-opencode',
        presetProviderId: 'opencode',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://opencode.ai/zen/go/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.conversationHeader).toBe('x-opencode-session')
      expect((config.providerSettings as { headers?: Record<string, string> }).headers ?? {}).not.toHaveProperty(
        'x-opencode-session'
      )
    })

    it('keeps an explicitly configured session header', async () => {
      const provider = makeProvider({
        id: 'custom-opencode',
        presetProviderId: 'opencode',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://opencode.ai/zen/go/v1',
            adapterFamily: 'openai-compatible'
          }
        },
        settings: { extraHeaders: { 'X-OpenCode-Session': 'configured-session' } }
      })

      const config = await providerToAiSdkConfig(provider, model)
      const headers = (config.providerSettings as { headers?: Record<string, string | undefined> }).headers

      expect(headers).toMatchObject({ 'X-OpenCode-Session': 'configured-session' })
      expect(config.conversationHeader).toBeUndefined()
    })
  })

  describe('Vertex routing (google-vertex AND google-vertex-anthropic → buildVertexConfig)', () => {
    const vertexAuth: AuthConfig = {
      type: 'iam-gcp',
      project: 'my-project',
      location: 'us-central1',
      // buildVertexConfig reads `privateKey` (camelCase) and runs it through
      // formatPrivateKey, which throws on an empty string.
      credentials: {
        client_email: 'svc@my-project.iam.gserviceaccount.com',
        privateKey: '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----\n'
      }
    }

    it('routes a google-vertex-anthropic endpoint to buildVertexConfig, retaining project/location/googleCredentials (REGRESSION)', async () => {
      // The active endpoint carries adapterFamily 'google-vertex-anthropic', which
      // resolveAiSdkProviderId self-maps to the same aiSdkProviderId. Without the
      // 'google-vertex-anthropic' row in the dispatch table this falls through to
      // the generic builder and silently DROPS project/location/googleCredentials.
      getAuthConfigMock.mockReturnValue(vertexAuth)
      const provider = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
            adapterFamily: 'google-vertex-anthropic'
          }
        }
      })
      const model = makeModel({
        id: 'vertex::claude-3-7-sonnet',
        apiModelId: 'claude-3-7-sonnet',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      // Routed to the anthropic Vertex builder, not the generic fallback.
      expect(config.providerId).toBe('google-vertex-anthropic')
      // The fixed bug: these three fields survive instead of being dropped.
      expect(settings.project).toBe('my-project')
      expect(settings.location).toBe('us-central1')
      // snake_case `client_email` (fixture) is lifted to camelCase `clientEmail`
      // so the Vertex SDK's JWT carries `iss`. Without this the auth builds a
      // JWT with iss:undefined and auth fails.
      expect(settings.googleCredentials).toMatchObject({
        clientEmail: 'svc@my-project.iam.gserviceaccount.com'
      })
      // Anthropic publisher baseURL suffix is appended by buildVertexConfig.
      expect(settings.baseURL).toBe('https://us-central1-aiplatform.googleapis.com/v1/publishers/anthropic/models')
    })

    it('routes a normal google-vertex endpoint to buildVertexConfig with the google publisher baseURL', async () => {
      getAuthConfigMock.mockReturnValue(vertexAuth)
      const provider = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
            adapterFamily: 'google-vertex'
          }
        }
      })
      const model = makeModel({
        id: 'vertex::gemini-2.0-flash',
        apiModelId: 'gemini-2.0-flash',
        endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('google-vertex')
      expect(settings.project).toBe('my-project')
      expect(settings.location).toBe('us-central1')
      expect(settings.baseURL).toBe('https://us-central1-aiplatform.googleapis.com/v1/publishers/google')
    })

    it('lets the Vertex SDK derive the resource path when the official bare host is configured', async () => {
      getAuthConfigMock.mockReturnValue(vertexAuth)
      const provider = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            baseUrl: 'https://aiplatform.googleapis.com',
            adapterFamily: 'google-vertex'
          }
        }
      })
      const model = makeModel({
        id: 'vertex::gemini-2.0-flash',
        apiModelId: 'gemini-2.0-flash',
        endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('google-vertex')
      expect(settings.project).toBe('my-project')
      expect(settings.location).toBe('us-central1')
      expect(settings.baseURL).toBeUndefined()
    })

    it.each([
      {
        // Every spelling below is wire-identical to the bare official host, so
        // keeping it as an override would send a request with no
        // /projects/{project}/locations/{location} path — the reported 404.
        name: 'an explicit default HTTPS port',
        baseUrl: 'https://aiplatform.googleapis.com:443',
        expectedBaseUrl: undefined
      },
      {
        name: 'the trailing-sharp no-version contract',
        baseUrl: 'https://aiplatform.googleapis.com#',
        expectedBaseUrl: undefined
      },
      {
        name: 'the HTTP spelling of the official host',
        baseUrl: 'http://aiplatform.googleapis.com',
        expectedBaseUrl: undefined
      },
      {
        name: 'a regional official host',
        baseUrl: 'https://us-central1-aiplatform.googleapis.com',
        expectedBaseUrl: undefined
      },
      {
        name: 'a non-default reverse-proxy port',
        baseUrl: 'https://aiplatform.googleapis.com:8443',
        expectedBaseUrl: 'https://aiplatform.googleapis.com:8443/v1/publishers/google'
      },
      {
        name: 'a pinned resource path',
        baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1',
        expectedBaseUrl:
          'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/publishers/google'
      },
      {
        name: 'a third-party proxy host',
        baseUrl: 'https://custom.googleapis.com/vertex',
        expectedBaseUrl: 'https://custom.googleapis.com/vertex/v1/publishers/google'
      }
    ])('routes $name', async ({ baseUrl, expectedBaseUrl }) => {
      getAuthConfigMock.mockReturnValue(vertexAuth)
      const provider = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            baseUrl,
            adapterFamily: 'google-vertex'
          }
        }
      })
      const model = makeModel({
        id: 'vertex::gemini-2.0-flash',
        apiModelId: 'gemini-2.0-flash',
        endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(settings.baseURL).toBe(expectedBaseUrl)
    })

    it('lifts snake_case-only credentials (private_key/client_email) to camelCase clientEmail (REGRESSION)', async () => {
      // Service-account JSON stored with snake_case keys must surface as camelCase
      // `clientEmail` on googleCredentials; otherwise @ai-sdk/google-vertex/edge
      // builds a JWT with iss:undefined and auth fails.
      getAuthConfigMock.mockReturnValue({
        type: 'iam-gcp',
        project: 'my-project',
        location: 'us-central1',
        credentials: {
          client_email: 'svc@my-project.iam.gserviceaccount.com',
          private_key: '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----\n'
        }
      })
      const provider = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
            adapterFamily: 'google-vertex'
          }
        }
      })
      const model = makeModel({
        id: 'vertex::gemini-2.0-flash',
        apiModelId: 'gemini-2.0-flash',
        endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(settings.googleCredentials).toMatchObject({
        clientEmail: 'svc@my-project.iam.gserviceaccount.com'
      })
    })

    it('leaves baseURL undefined when no custom host is configured, so the SDK derives the aiplatform host (REGRESSION)', async () => {
      // Standard Vertex providers leave baseUrl empty. The old code appended the publisher
      // suffix to '' → '/publishers/google', a truthy host-less URL the Vertex SDK's `?? `
      // default does NOT override, so every inference request targeted a host-less path.
      getAuthConfigMock.mockReturnValue(vertexAuth)
      const provider = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            // No baseUrl — the common case for a standard Vertex provider.
            adapterFamily: 'google-vertex'
          }
        }
      })
      const model = makeModel({
        id: 'vertex::gemini-2.0-flash',
        apiModelId: 'gemini-2.0-flash',
        endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('google-vertex')
      // The fix: undefined (not '' and not '/publishers/google') so the SDK auto-derives the host.
      expect(settings.baseURL).toBeUndefined()
      expect(settings.project).toBe('my-project')
      expect(settings.location).toBe('us-central1')
    })

    it.each(['meta/llama-4-scout-17b-16e-instruct-maas', 'google/gemma-4-26b-a4b-it-maas'])(
      'routes MaaS Vertex model %s to the google-vertex-maas adapter',
      async (apiModelId) => {
        // MaaS open/partner models resolve through the default google-generate-content endpoint
        // (they carry no endpointTypes), so buildVertexConfig must distinguish them from Gemini by
        // the `{publisher}/{model}` id shape and route them to the OpenAI-compatible MaaS adapter.
        getAuthConfigMock.mockReturnValue(vertexAuth)
        const provider = makeProvider({
          id: 'vertex',
          authType: 'iam-gcp',
          defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
          endpointConfigs: {
            [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google-vertex' }
          }
        })
        const model = makeModel({
          id: `vertex::${apiModelId}`,
          apiModelId
        })

        const config = await providerToAiSdkConfig(provider, model)
        const settings = config.providerSettings as Record<string, unknown>

        expect(config.providerId).toBe('google-vertex-maas')
        expect(settings.project).toBe('my-project')
        expect(settings.location).toBe('us-central1')
        expect(settings.googleCredentials).toMatchObject({
          clientEmail: 'svc@my-project.iam.gserviceaccount.com'
        })
        // No custom host configured → adapter derives the aiplatform host from project+location.
        expect(settings.baseURL).toBeUndefined()
      }
    )

    it.each([
      'meta/llama-4-scout-17b-16e-instruct',
      'anthropic/claude-3-7-sonnet',
      'meta/catalog/llama-4-scout-17b-16e-instruct-maas'
    ])('does not route a non-MaaS slash id (%s) to the google-vertex-maas adapter', async (apiModelId) => {
      getAuthConfigMock.mockReturnValue(vertexAuth)
      const provider = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google-vertex' }
        }
      })
      const model = makeModel({ id: `vertex::${apiModelId}`, apiModelId })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('google-vertex')
    })

    it('throws when a Vertex-resolved provider lacks iam-gcp auth config', async () => {
      getAuthConfigMock.mockReturnValue(null)
      const provider = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
            adapterFamily: 'google-vertex'
          }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT] })

      await expect(providerToAiSdkConfig(provider, model)).rejects.toThrow(
        'VertexAI requires iam-gcp auth configuration.'
      )
    })
  })

  describe('Bedrock row', () => {
    it('routes a bedrock-resolved provider to buildBedrockConfig (iam-aws region/keys)', async () => {
      getAuthConfigMock.mockReturnValue({
        type: 'iam-aws',
        region: 'us-east-1',
        accessKeyId: 'AKIA',
        secretAccessKey: 'secret'
      })
      const provider = makeProvider({
        id: 'bedrock',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
            adapterFamily: 'bedrock'
          }
        }
      })
      const model = makeModel({
        id: 'bedrock::claude',
        apiModelId: 'anthropic.claude-3',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('bedrock')
      expect(settings.region).toBe('us-east-1')
      expect(settings.accessKeyId).toBe('AKIA')
      expect(settings.secretAccessKey).toBe('secret')
      expect(settings.apiKey).toBeUndefined()
      // getAuthConfig is consulted for bedrock credentials.
      expect(getAuthConfigMock).toHaveBeenCalledWith('bedrock')
      expect(resolveApiKeyMock).not.toHaveBeenCalled()
    })

    it('passes baseURL=undefined (not "") when no host is configured, so the SDK derives the host (upstream #14425)', async () => {
      getAuthConfigMock.mockReturnValue({
        type: 'iam-aws',
        region: 'us-east-1',
        accessKeyId: 'AKIA',
        secretAccessKey: 'secret'
      })
      const provider = makeProvider({
        id: 'bedrock',
        authType: 'iam-aws',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          // No baseUrl — the SDK must NOT receive "" (it would target ""/model/...).
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'bedrock' }
        }
      })
      const model = makeModel({
        id: 'bedrock::claude',
        apiModelId: 'anthropic.claude-3',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('bedrock')
      expect(settings.baseURL).toBeUndefined()
      expect(settings.region).toBe('us-east-1')
    })
  })

  describe('Azure routing (iam-azure → buildAzureConfig)', () => {
    it('routes an Azure provider with a Claude model id to azure-anthropic', async () => {
      const provider = makeProvider({
        id: 'azure-openai',
        authType: 'iam-azure',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://myres.openai.azure.com' }
        }
      })
      const model = makeModel({
        id: 'azure::claude',
        apiModelId: 'claude-3-5-sonnet',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('azure-anthropic')
      // The anthropic branch normalizes the host WITHOUT the '/openai' suffix.
      expect(settings.baseURL).not.toMatch(/\/openai$/)

      vi.mocked(net.fetch).mockResolvedValue(Response.json({}))
      const response = config.providerSettings.fetch!('https://myres.openai.azure.com/anthropic/v1/messages', {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: 'a'.repeat(32 * 1024 * 1024) }] })
      })
      await expect(response).rejects.toMatchObject({ statusCode: 413 })
      expect(net.fetch).not.toHaveBeenCalled()
    })

    it('uses the provider default endpoint to route an Azure provider to azure-anthropic', async () => {
      const provider = makeProvider({
        id: 'azure-openai',
        authType: 'iam-azure',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://myres.openai.azure.com' }
        }
      })
      const model = makeModel({
        id: 'azure::custom',
        apiModelId: 'some-anthropic-relay-model',
        endpointTypes: undefined
      })

      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe('azure-anthropic')
    })

    it('routes an Azure provider with a regular model to azure (openai suffix)', async () => {
      const provider = makeProvider({
        id: 'azure-openai',
        authType: 'iam-azure',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://myres.openai.azure.com' }
        }
      })
      const model = makeModel({
        id: 'azure::gpt-4o',
        apiModelId: 'gpt-4o',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('azure')
      expect(settings.baseURL).toMatch(/\/openai$/)
    })

    it('preserves v1 Responses URLs and the configured API version for custom gateways', async () => {
      vi.mocked(net.fetch).mockResolvedValue(new Response('{}'))
      const provider = makeProvider({
        id: 'azure-openai',
        authType: 'iam-azure',
        settings: { apiVersion: '2025-04-01-preview' },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://proxy.example.com',
            adapterFamily: 'azure-responses'
          }
        }
      })
      const model = makeModel({
        id: 'azure::gpt-5',
        apiModelId: 'gpt-5',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as {
        baseURL: string
        fetch: typeof fetch
        apiVersion?: string
        useDeploymentBasedUrls?: boolean
      }
      await settings.fetch(`${settings.baseURL}/responses`, { method: 'POST' })

      expect(config.providerId).toBe('azure-responses')
      expect(settings.baseURL).toBe('https://proxy.example.com/openai/v1')
      expect(settings.apiVersion).toBe('2025-04-01-preview')
      expect(settings.useDeploymentBasedUrls).toBeUndefined()
      expect(net.fetch).toHaveBeenCalledWith(
        'https://proxy.example.com/openai/v1/responses?api-version=2025-04-01-preview',
        expect.objectContaining({ method: 'POST' })
      )
    })

    it('uses the default Azure API version for non-deployment custom gateway chat URLs', async () => {
      vi.mocked(net.fetch).mockResolvedValue(new Response('{}'))
      const provider = makeProvider({
        id: 'azure-openai',
        authType: 'iam-azure',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://proxy.example.com',
            adapterFamily: 'azure'
          }
        }
      })
      const model = makeModel({
        id: 'azure::gpt-4o',
        apiModelId: 'gpt-4o',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as {
        baseURL: string
        fetch: typeof fetch
        apiVersion?: string
        useDeploymentBasedUrls?: boolean
      }
      await settings.fetch(`${settings.baseURL}/chat/completions`, { method: 'POST' })

      expect(config.providerId).toBe('azure')
      expect(settings.baseURL).toBe('https://proxy.example.com/openai/v1')
      expect(settings.apiVersion).toBeUndefined()
      expect(settings.useDeploymentBasedUrls).toBeUndefined()
      expect(net.fetch).toHaveBeenCalledWith(
        'https://proxy.example.com/openai/v1/chat/completions?api-version=v1',
        expect.objectContaining({ method: 'POST' })
      )
    })

    it('keeps custom gateway chat URLs deployment-based when an API version is configured', async () => {
      const provider = makeProvider({
        id: 'azure-openai',
        authType: 'iam-azure',
        settings: { apiVersion: '2024-10-21' },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://proxy.example.com',
            adapterFamily: 'azure'
          }
        }
      })
      const model = makeModel({
        id: 'azure::gpt-4o',
        apiModelId: 'gpt-4o',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as {
        baseURL: string
        fetch: typeof fetch
        apiVersion?: string
        useDeploymentBasedUrls?: boolean
      }

      expect(config.providerId).toBe('azure')
      expect(settings.baseURL).toBe('https://proxy.example.com/openai')
      expect(settings.apiVersion).toBe('2024-10-21')
      expect(settings.useDeploymentBasedUrls).toBe(true)
      await expectFetchDelegatesToCustomFetch(settings.fetch)
    })
  })

  it.each([
    ['google-vertex', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'claude-opus-5-5@default', true],
    ['aihubmix', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'claude-sonnet-4', true],
    ['dmxapi', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'anthropic/claude-sonnet-4', true],
    ['aihubmix', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'gpt-4o', false],
    ['dmxapi', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'gemini-2.5-pro', false]
  ] as const)(
    'applies the Messages limit by runtime route for %s on %s with %s',
    async (adapterFamily, endpoint, apiModelId, messages) => {
      const provider = makeProvider({
        defaultChatEndpoint: endpoint,
        endpointConfigs: { [endpoint]: { adapterFamily, baseUrl: 'https://example.test' } }
      })
      const vertex = adapterFamily === 'google-vertex'
      if (vertex) getAuthConfigMock.mockReturnValue({ type: 'iam-gcp', project: 'test', location: 'global' })
      const model = makeModel({ apiModelId, endpointTypes: vertex ? [] : [endpoint] })
      const config = await providerToAiSdkConfig(provider, model)
      vi.mocked(net.fetch).mockResolvedValue(Response.json({}))
      const response = config.providerSettings.fetch!('https://example.test', {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: 'a'.repeat(32 * 1024 * 1024) }] })
      })
      if (messages) await expect(response).rejects.toMatchObject({ statusCode: 413 })
      else await expect(response).resolves.toMatchObject({ status: 200 })
      expect(net.fetch).toHaveBeenCalledTimes(messages ? 0 : 1)
    }
  )

  it('allows exactly 32 MiB of Messages JSON and rejects one extra UTF-8 byte', async () => {
    const provider = makeProvider({
      id: 'anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com', adapterFamily: 'anthropic' }
      }
    })
    const config = await providerToAiSdkConfig(provider, makeModel({ providerId: provider.id }))
    const send = (body: string) =>
      config.providerSettings.fetch!('https://api.anthropic.com/v1/messages', { method: 'POST', body })
    vi.mocked(net.fetch).mockResolvedValue(Response.json({}))
    const body = JSON.stringify({ messages: [{ role: 'user', content: '' }] })
    const padding = 'a'.repeat(32 * 1024 * 1024 - body.length - 1)
    expect((await send(body.replace('""', `"${padding}a"`))).status).toBe(200)
    await expect(send(body.replace('""', `"${padding}é"`))).rejects.toMatchObject({ statusCode: 413 })
    expect(net.fetch).toHaveBeenCalledTimes(1)
  })

  describe('CherryIn routing (default chat endpoint upgrades to cherryin-chat variant)', () => {
    it('routes the default cherryin chat endpoint to buildCherryinConfig, not the generic builder (REGRESSION)', async () => {
      // The resolver upgrades the default OpenAI chat endpoint to the `cherryin-chat` variant,
      // so the old `id === 'cherryin'` dispatch row never matched and the request fell through
      // to buildGenericProviderConfig — dropping endpointType + the relay anthropic/gemini URLs.
      getByProviderIdMock.mockReturnValue(
        makeProvider({
          id: 'cherryin',
          endpointConfigs: {
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://open.cherryin.net' },
            [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://open.cherryin.net' }
          }
        })
      )
      const provider = makeProvider({
        id: 'cherryin',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://open.cherryin.net',
            adapterFamily: 'cherryin'
          }
        }
      })
      const model = makeModel({
        id: 'cherryin::gpt-4o',
        apiModelId: 'gpt-4o',
        endpointTypes: undefined
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      // The variant id still flows through as the providerId so the chat transform is selected.
      expect(config.providerId).toBe('cherryin-chat')
      // buildCherryinConfig sets endpointType + relay base URLs; the generic builder would not.
      expect(settings.endpointType).toBe('openai')
      expect(settings.anthropicBaseURL).toBeDefined()
      expect(settings.geminiBaseURL).toBeDefined()
    })

    it('routes a CherryIN OpenAI model on the Responses endpoint through the CherryIN provider', async () => {
      const provider = makeProvider({
        id: 'cherryin',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://open.cherryin.net',
            adapterFamily: 'cherryin'
          }
        }
      })
      const model = makeModel({
        id: 'cherryin::openai/gpt-5.6-terra',
        apiModelId: 'openai/gpt-5.6-terra',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('cherryin')
      expect(config.providerSettings).toMatchObject({ endpointType: 'openai-response' })
    })

    it('rejects three 9 MiB PDFs before the first CherryIN Messages upload', async () => {
      const provider = makeProvider({
        id: 'cherryin',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://open.cherryin.net', adapterFamily: 'cherryin' }
        }
      })
      const model = makeModel({ providerId: provider.id, endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })
      const config = await providerToAiSdkConfig(provider, model)
      const chat = createCherryIn(config.providerSettings as CherryInProviderSettings).languageModel(
        'anthropic/claude-opus-5.5'
      )
      const data = new Uint8Array(9 * 1024 * 1024)
      const pdf = { type: 'file' as const, mediaType: 'application/pdf', data }
      vi.mocked(net.fetch).mockResolvedValue(new Response('Payload too large', { status: 413 }))

      await expect(chat.doGenerate({ prompt: [{ role: 'user', content: [pdf, pdf, pdf] }] })).rejects.toMatchObject({
        statusCode: 413
      })
      expect(vi.mocked(net.fetch).mock.calls.length).toBe(0)
    })

    it('generates Nano Banana 2.1 images at 2K via CherryIN generateContent', async () => {
      const cherryinEndpointConfigs = {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://open.cherryin.net', adapterFamily: 'cherryin' },
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://open.cherryin.net', adapterFamily: 'cherryin' },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://open.cherryin.net', adapterFamily: 'cherryin' }
      }
      getByProviderIdMock.mockReturnValue(makeProvider({ id: 'cherryin', endpointConfigs: cherryinEndpointConfigs }))
      const provider = makeProvider({
        id: 'cherryin',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: cherryinEndpointConfigs
      })
      const model = makeModel({
        providerId: 'cherryin',
        apiModelId: 'google/gemini-nano-banana-2.1',
        endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const { sdkConfig: config } = await resolveSdkConfig(provider, model, resolveEffectiveEndpoint(provider, model))
      expect(config.providerId).toBe('cherryin')

      const expectedUrl = 'https://open.cherryin.net/v1beta/models/google/gemini-nano-banana-2.1:generateContent'
      vi.mocked(net.fetch).mockImplementation(async (input) =>
        String(input) === expectedUrl
          ? Response.json({
              candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] } }]
            })
          : Response.json({ error: { message: `Unexpected image endpoint: ${String(input)}` } }, { status: 404 })
      )

      const paramValues = { aspectRatio: 'ASPECT_1_1', imageResolution: '2K' }
      const { structured, vendorBag } = splitParamValues(paramValues)
      const result = await createCherryIn(config.providerSettings as CherryInProviderSettings)
        .imageModel(config.modelId)
        .doGenerate({
          prompt: 'a banana',
          n: 1,
          size: undefined,
          aspectRatio: structured.aspectRatio as `${number}:${number}`,
          seed: undefined,
          files: undefined,
          mask: undefined,
          providerOptions: buildVendorProviderOptions(config.providerId, paramValues, WIRE_REGISTRY.cherryin, vendorBag)
        })

      const [url, request] = vi.mocked(net.fetch).mock.calls[0]
      expect(String(url)).toBe(expectedUrl)
      expect(request?.method).toBe('POST')
      expect(JSON.parse(String(request?.body))).toEqual({
        generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '1:1', imageSize: '2K' } },
        contents: [{ role: 'user', parts: [{ text: 'a banana' }] }]
      })
      expect(result.images).toEqual(['AQID'])
    })

    it('leaves a CherryIn image model on an undeclared endpoint (e.g. imagen via openai-image-generation) on openai-compatible', async () => {
      // Only `google-generate-content` (Gemini) is declared. An imagen model reports
      // `openai-image-generation`, which stays undeclared → resolveAiSdkProviderId
      // returns openai-compatible, keeping imagen on its working `/v1/images/*` path.
      getByProviderIdMock.mockReturnValue(makeProvider({ id: 'cherryin', endpointConfigs: {} }))
      const provider = makeProvider({
        id: 'cherryin',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://open.cherryin.net', adapterFamily: 'cherryin' },
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://open.cherryin.net', adapterFamily: 'cherryin' }
        }
      })
      const model = makeModel({
        providerId: 'cherryin',
        apiModelId: 'imagen-4.0-generate-001',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe('openai-compatible')
    })

    it('routes a preset-derived CherryIN instance (custom host) through buildCherryinConfig with ITS OWN relay base URLs (REGRESSION)', async () => {
      // A user-created / enterprise CherryIN instance: UUID id, presetProviderId
      // 'cherryin', custom host. `matchesPreset` (not a bare `id === 'cherryin'`)
      // must still dispatch to buildCherryinConfig, and its gemini/anthropic base
      // URLs must come from THIS instance — reading the hardcoded preset would send
      // the request to open.cherryin.net instead of the enterprise host.
      const host = 'https://express-ent-admin.cherryin.ai'
      const provider = makeProvider({
        id: 'aa1dff45-uuid',
        presetProviderId: 'cherryin',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: host, adapterFamily: 'cherryin' },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: `${host}/v1`, adapterFamily: 'cherryin' },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: `${host}/v1beta`, adapterFamily: 'cherryin' }
        }
      })
      // Gemini image model with EMPTY endpointTypes (how the instance's models are
      // stored) → falls back to the chat endpoint → cherryin-chat variant;
      // createImageModel still dispatches gemini→generateContent by model id.
      const model = makeModel({
        providerId: 'aa1dff45-uuid',
        apiModelId: 'google/gemini-3.1-flash-image-preview',
        endpointTypes: undefined,
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('cherryin-chat')
      // The fix: relay base URLs come from THIS instance, not open.cherryin.net.
      expect(settings.geminiBaseURL).toBe(`${host}/v1beta`)
      expect(settings.anthropicBaseURL).toBe(`${host}/v1`)
    })

    it('gzips large JSON POST bodies for CherryIN and preserves reasoning fallback retries', async () => {
      const provider = makeProvider({
        id: 'cherryin',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://open.cherryin.net',
            adapterFamily: 'cherryin'
          }
        }
      })
      const model = makeModel({
        id: 'cherryin::gpt-4o',
        apiModelId: 'gpt-4o',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const fetchFn = config.providerSettings.fetch!
      const payload = {
        model: 'gpt-4o',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'hello cherryin '.repeat(200) }]
      }
      const rawBody = JSON.stringify(payload)

      vi.mocked(net.fetch)
        .mockResolvedValueOnce(
          Response.json(
            { error: { message: 'Unsupported parameter: reasoning_effort', param: 'reasoning_effort' } },
            { status: 400 }
          )
        )
        .mockResolvedValueOnce(Response.json({ id: 'ok' }, { status: 200 }))

      const response = await fetchFn('https://open.cherryin.net/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody
      })

      expect(response.status).toBe(200)
      expect(net.fetch).toHaveBeenCalledTimes(2)

      const [, firstInit] = vi.mocked(net.fetch).mock.calls[0]
      expect(new Headers(firstInit?.headers).get('content-encoding')).toBe('gzip')
      expect(JSON.parse(gunzipSync(firstInit?.body as Uint8Array).toString('utf8'))).toEqual(payload)

      const [, retryInit] = vi.mocked(net.fetch).mock.calls[1]
      expect(new Headers(retryInit?.headers).get('content-encoding')).toBe('gzip')
      const retryBody = JSON.parse(gunzipSync(retryInit?.body as Uint8Array).toString('utf8'))
      expect(retryBody).not.toHaveProperty('reasoning_effort')
      expect(retryBody.messages).toEqual(payload.messages)
    })

    it.each([
      ['http://127.0.0.1:23333/v1/chat/completions', false],
      ['https://custom-relay.example.com/v1/chat/completions', false],
      ['https://open.cherryin.ai/v1/chat/completions', true]
    ] as const)('only gzips official CherryIN hosts (%s -> %s)', async (targetUrl, shouldGzip) => {
      const provider = makeProvider({
        id: 'cherryin-custom-uuid',
        presetProviderId: 'cherryin',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: new URL(targetUrl).origin,
            adapterFamily: 'cherryin'
          }
        }
      })
      const model = makeModel({
        id: 'cherryin-custom-uuid::gpt-4o',
        apiModelId: 'gpt-4o',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const fetchFn = config.providerSettings.fetch!
      const rawBody = JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'relay test '.repeat(200) }]
      })
      vi.mocked(net.fetch).mockResolvedValueOnce(Response.json({ id: 'ok' }, { status: 200 }))

      await fetchFn(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody
      })

      const [, init] = vi.mocked(net.fetch).mock.calls[0]
      if (shouldGzip) {
        expect(new Headers(init?.headers).get('content-encoding')).toBe('gzip')
        expect(Buffer.from(gunzipSync(init?.body as Uint8Array)).toString('utf8')).toBe(rawBody)
      } else {
        expect(new Headers(init?.headers).get('content-encoding')).toBeNull()
        expect(init?.body).toBe(rawBody)
      }
    })
  })

  describe('ZhiPu image routing (#22533)', () => {
    const loader = new RegistryLoader({
      models: 'packages/provider-registry/data/models.json',
      providers: 'packages/provider-registry/data/providers.json',
      providerModels: 'packages/provider-registry/data/provider-models.json'
    })
    it.each([
      ['glm-image', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      ['glm-image', ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      ['cogview-4', ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    ] as const)('sends %s to the image API when chat uses %s', async (modelId, defaultChatEndpoint) => {
      const preset = loader.findProvider('zhipu')!
      const provider = makeProvider({ id: preset.id, endpointConfigs: preset.endpointConfigs, defaultChatEndpoint })
      const model = mergePresetModel(loader.findModel(modelId)!, loader.findOverride('zhipu', modelId), 'zhipu')
      const { sdkConfig } = await resolveSdkConfig(provider, model, resolveEffectiveEndpoint(provider, model))
      expect(sdkConfig.providerId).toBe('openai-compatible')
      const url = 'https://example.com/generated.png'
      vi.mocked(net.fetch).mockResolvedValue(Response.json({ created: 1779799425, data: [{ url }] }))
      const result = await createOpenAICompatible(sdkConfig.providerSettings as OpenAICompatibleProviderSettings)
        .imageModel(sdkConfig.modelId)
        .doGenerate({
          prompt: 'a red circle',
          n: 1,
          size: undefined,
          aspectRatio: undefined,
          seed: undefined,
          files: undefined,
          mask: undefined,
          providerOptions: {}
        })
      const [target, request] = vi.mocked(net.fetch).mock.calls[0]
      expect(String(target)).toBe('https://open.bigmodel.cn/api/paas/v4/images/generations')
      expect(JSON.parse(String(request?.body))).toMatchObject({ model: modelId, prompt: 'a red circle' })
      expect(result.images).toEqual([url])
    })
  })

  describe('QwenCloud wire IDs and native image routing', () => {
    const textEndpoints = [
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      ENDPOINT_TYPE.OPENAI_RESPONSES,
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    ]
    const qwencloudEndpointConfigs = {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1/',
        adapterFamily: 'openai-compatible'
      },
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
        baseUrl: 'https://responses.example.com/v1/',
        adapterFamily: 'openai'
      },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        baseUrl: 'https://anthropic.example.com/apps/anthropic',
        adapterFamily: 'anthropic'
      }
    }

    it('keeps the documented DeepSeek V4.1 Flash API ID through preset merge and wire resolution', () => {
      const loader = new RegistryLoader({
        models: 'packages/provider-registry/data/models.json',
        providers: 'packages/provider-registry/data/providers.json',
        providerModels: 'packages/provider-registry/data/provider-models.json'
      })
      const preset = loader.findModel('deepseek-v4-1-flash')!
      const override = loader.findOverride('qwencloud', preset.id)
      const model = mergePresetModel(preset, override, 'qwencloud')

      expect(resolveWireModelId(model, ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe('deepseek-v4.1-flash')
    })

    it.each(textEndpoints)(
      'submits native images independently of the %s text default',
      async (defaultChatEndpoint) => {
        const provider = makeProvider({
          id: 'qwencloud',
          defaultChatEndpoint,
          endpointConfigs: qwencloudEndpointConfigs
        })
        const model = makeModel({
          id: 'qwencloud::qwen-image-3-0',
          providerId: 'qwencloud',
          apiModelId: 'qwen-image-3.0',
          capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
        })

        const config = await providerToAiSdkConfig(provider, model)
        const settings = config.providerSettings as Record<string, unknown>

        expect(config.providerId).toBe('qwencloud')
        expect(settings.imageBaseURL).toBe('https://ap-southeast-1.maas.qwencloudapi.com')
        vi.mocked(net.fetch).mockResolvedValue(
          new Response(
            JSON.stringify({
              output: { choices: [{ message: { content: [{ image: 'https://image.example/result.png' }] } }] }
            })
          )
        )
        const transport = resolveImageTransport(config.providerId, 'qwen-image-3.0', settings)
        expect(transport).not.toBeNull()
        const result = await transport!.submit({
          modelId: 'qwen-image-3.0',
          prompt: 'a red circle',
          n: 1,
          size: undefined,
          seed: undefined,
          files: undefined,
          mask: undefined,
          modelDescriptor: {
            id: 'qwen-image-3.0',
            endpoint: '/api/v1/services/aigc/multimodal-generation/generation',
            isSync: true,
            mode: 'generate'
          },
          providerParams: {}
        })
        expect(result.imageUrls).toEqual(['https://image.example/result.png'])
        const [url, request] = vi.mocked(net.fetch).mock.calls[0]
        expect(String(url)).toBe(
          'https://ap-southeast-1.maas.qwencloudapi.com/api/v1/services/aigc/multimodal-generation/generation'
        )
        expect(JSON.parse(String(request?.body)).model).toBe('qwen-image-3.0')
      }
    )

    it('uses the Qwen Cloud image transport with the Token Plan origin and credential', async () => {
      const preset = readProviderRegistry('packages/provider-registry/data/providers.json').providers.find(
        (provider) => provider.id === 'qwen-token-plan'
      )
      assert(preset)
      const provider = makeProvider({
        id: preset.id,
        presetProviderId: preset.presetProviderId,
        defaultChatEndpoint: preset.defaultChatEndpoint ?? undefined,
        endpointConfigs: preset.endpointConfigs
      })
      const model = makeModel({
        id: 'qwen-token-plan::qwen-image-3.0-pro',
        providerId: provider.id,
        apiModelId: 'qwen-image-3.0-pro',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('qwencloud')
      expect(config.providerSettings).toMatchObject({ imageBaseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com' })
      expect(resolveApiKeyMock).toHaveBeenCalledWith('qwen-token-plan', undefined)
    })

    it.each(textEndpoints)('preserves the proxy AIGC path with a %s text default', async (defaultChatEndpoint) => {
      const provider = makeProvider({
        id: 'qwencloud-proxy',
        presetProviderId: 'qwencloud',
        defaultChatEndpoint,
        endpointConfigs: {
          ...qwencloudEndpointConfigs,
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://proxy.example.com/ds/compatible-mode/v1/',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({
        id: 'qwencloud-proxy::qwen-image-3-0',
        providerId: 'qwencloud-proxy',
        apiModelId: 'qwen-image-3.0',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe('https://proxy.example.com/ds')
    })

    it.each([
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'openai-compatible'],
      [ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai'],
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'anthropic']
    ] as const)('keeps text models on the selected %s adapter', async (defaultChatEndpoint, expectedProviderId) => {
      const provider = makeProvider({
        id: 'qwencloud',
        defaultChatEndpoint,
        endpointConfigs: qwencloudEndpointConfigs
      })
      const model = makeModel({
        id: 'qwencloud::qwen3-8-max',
        providerId: 'qwencloud',
        apiModelId: 'qwen3.8-max',
        capabilities: []
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe(expectedProviderId)
      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBeUndefined()
    })
  })

  describe('DashScope native image base URL', () => {
    const endpoint = '/api/v1/services/aigc/multimodal-generation/generation'
    const imageModel = makeModel({
      id: 'dashscope::qwen-image-3-0-pro',
      providerId: 'dashscope',
      apiModelId: 'qwen-image-3.0-pro',
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
    })
    const dashscopeEndpointConfigs = {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://proxy.example.com/ds/compatible-mode/v1/',
        adapterFamily: 'openai-compatible'
      },
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
        baseUrl: 'https://responses.example.com/v1/',
        adapterFamily: 'openai'
      },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        baseUrl: 'https://anthropic.example.com/apps/anthropic',
        adapterFamily: 'anthropic'
      }
    }
    const dashscopeProvider = makeProvider({
      id: 'dashscope',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: dashscopeEndpointConfigs
    })

    async function expectNativeSubmit(
      config: Awaited<ReturnType<typeof providerToAiSdkConfig>>,
      expectedBaseURL: string
    ) {
      const settings = config.providerSettings as Record<string, unknown>
      const wireModelId = resolveWireModelId(imageModel, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
      expect(config.providerId).toBe('dashscope')
      vi.mocked(net.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            output: { choices: [{ message: { content: [{ image: 'https://image.example/result.png' }] } }] }
          })
        )
      )
      const transport = resolveImageTransport(config.providerId, wireModelId, settings)
      expect(transport).not.toBeNull()
      const result = await transport!.submit({
        modelId: wireModelId,
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        modelDescriptor: { id: wireModelId, endpoint, isSync: true, mode: 'generate' },
        providerParams: {}
      })
      expect(result.imageUrls).toEqual(['https://image.example/result.png'])
      const [url, request] = vi.mocked(net.fetch).mock.calls[0]
      expect(String(url)).toBe(`${expectedBaseURL}${endpoint}`)
      expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer sk-test-key')
      expect(JSON.parse(String(request?.body)).model).toBe('qwen-image-3.0-pro')
    }

    it.each([
      ['https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/', 'https://token-plan.maas.qianwenaiapi.com'],
      ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1/', 'https://dashscope-intl.aliyuncs.com'],
      ['https://maas.qianwenaiapi.com/compatible-mode/v1/', 'https://maas.qianwenaiapi.com']
    ])('submits native images on the configured chat host %s', async (baseUrl, expectedBaseURL) => {
      const provider = makeProvider({
        ...dashscopeProvider,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl, adapterFamily: 'openai-compatible' }
        }
      })

      const config = await providerToAiSdkConfig(provider, imageModel)

      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe(expectedBaseURL)
      await expectNativeSubmit(config, expectedBaseURL)
    })

    it('preserves the native image proxy path for a preset-derived instance', async () => {
      const provider = makeProvider({
        ...dashscopeProvider,
        id: 'dashscope-proxy',
        presetProviderId: 'dashscope'
      })
      const model = makeModel({ ...imageModel, id: 'dashscope-proxy::qwen-image-3-0-pro', providerId: provider.id })

      const config = await providerToAiSdkConfig(provider, model)

      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe('https://proxy.example.com/ds')
      await expectNativeSubmit(config, 'https://proxy.example.com/ds')
    })

    it.each([
      ['https://proxy.example.com/ds/v1/', 'https://proxy.example.com/ds/v1'],
      ['https://token-plan.maas.qianwenaiapi.com', 'https://token-plan.maas.qianwenaiapi.com/v1'],
      ['https://token-plan.maas.qianwenaiapi.com#', 'https://token-plan.maas.qianwenaiapi.com'],
      ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1/#', 'https://dashscope-intl.aliyuncs.com']
    ])('retains the existing image base URL derivation for %s', async (baseUrl, expectedBaseURL) => {
      const provider = makeProvider({
        ...dashscopeProvider,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl, adapterFamily: 'openai-compatible' }
        }
      })

      const config = await providerToAiSdkConfig(provider, imageModel)

      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe(expectedBaseURL)
    })

    it('submits without a version suffix when the chat host ends in #', async () => {
      const provider = makeProvider({
        ...dashscopeProvider,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://token-plan.maas.qianwenaiapi.com#',
            adapterFamily: 'openai-compatible'
          }
        }
      })

      const config = await providerToAiSdkConfig(provider, imageModel)

      await expectNativeSubmit(config, 'https://token-plan.maas.qianwenaiapi.com')
    })

    it('propagates the explicitly configured legacy image host', async () => {
      const provider = makeProvider({
        ...dashscopeProvider,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
            adapterFamily: 'openai-compatible'
          }
        }
      })

      const config = await providerToAiSdkConfig(provider, imageModel)

      // The submit URL already matched before the fix; the field assertion detects the regression.
      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe('https://dashscope.aliyuncs.com')
      await expectNativeSubmit(config, 'https://dashscope.aliyuncs.com')
    })

    it('uses the transport fallback when no endpoint base URL is configured', async () => {
      const provider = makeProvider({ ...dashscopeProvider, endpointConfigs: {} })

      const config = await providerToAiSdkConfig(provider, imageModel)

      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe('')
      await expectNativeSubmit(config, 'https://maas.qianwenaiapi.com')
    })

    it('propagates the chat-derived image base URL to Responses settings', async () => {
      const provider = makeProvider({ ...dashscopeProvider, defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES })

      const config = await providerToAiSdkConfig(provider, imageModel)

      expect(config.providerId).toBe('openai')
      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe('https://proxy.example.com/ds')
    })

    it('honors a model Chat Completions pin over the provider Responses default', async () => {
      const provider = makeProvider({ ...dashscopeProvider, defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES })
      const model = makeModel({ ...imageModel, endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)

      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe('https://proxy.example.com/ds')
      await expectNativeSubmit(config, 'https://proxy.example.com/ds')
    })

    describe.each([
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'dashscope'],
      [ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai'],
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'anthropic']
    ] as const)('without image generation on %s', (defaultChatEndpoint, expectedProviderId) => {
      it.each([
        { capabilities: [] },
        { capabilities: [MODEL_CAPABILITY.EMBEDDING] },
        { capabilities: [MODEL_CAPABILITY.RERANK] },
        { capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }
      ])('omits imageBaseURL for $capabilities', async ({ capabilities }) => {
        const provider = makeProvider({ ...dashscopeProvider, defaultChatEndpoint })
        const model = makeModel({ ...imageModel, capabilities })

        const config = await providerToAiSdkConfig(provider, model)
        const settings = config.providerSettings as Record<string, unknown>

        expect(config.providerId).toBe(expectedProviderId)
        expect(settings).not.toHaveProperty('imageBaseURL')
      })
    })

    it('includes imageBaseURL when generation and recognition capabilities coexist', async () => {
      const model = makeModel({
        ...imageModel,
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION, MODEL_CAPABILITY.IMAGE_RECOGNITION]
      })

      const config = await providerToAiSdkConfig(dashscopeProvider, model)

      expect(config.providerId).toBe('dashscope')
      expect((config.providerSettings as Record<string, unknown>).imageBaseURL).toBe('https://proxy.example.com/ds')
    })
  })

  describe('CherryAI routing', () => {
    const cherryAiProvider = () =>
      makeProvider({
        id: CHERRYAI_PROVIDER_ID,
        presetProviderId: CHERRYAI_PROVIDER_ID,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: CHERRYAI_API_BASE_URL } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
    const signInPhase = (phase: 'signed-in' | 'signed-out' | 'authorizing') =>
      MockApplicationUtils.setService('CherryCloudService', { getStatus: vi.fn(async () => ({ phase })) })

    beforeEach(() => signInPhase('signed-in'))

    it.each(['signed-out', 'authorizing'] as const)(
      'refuses the built-in free model before any request while %s',
      async (phase) => {
        signInPhase(phase)
        resolveApiKeyMock.mockReturnValue({ value: '', apiKeySelection: { attribution: 'unknown' } })
        const model = makeModel({ id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID, providerId: CHERRYAI_PROVIDER_ID })

        const config = await providerToAiSdkConfig(cherryAiProvider(), model)
        const request = (config.providerSettings as { fetch: typeof fetch }).fetch(
          `${CHERRYAI_API_BASE_URL}/chat/completions`,
          { method: 'POST', body: JSON.stringify({ model: CHERRYAI_DEFAULT_MODEL_ID }) }
        )

        await expect(request).rejects.toThrow(ModelUnavailableError)
        await expect(request).rejects.toMatchObject({
          name: 'ModelUnavailableError',
          i18nKey: 'chat.provider_sign_in_required',
          providerId: CHERRYAI_PROVIDER_ID
        })
        expect(net.fetch).not.toHaveBeenCalled()
      }
    )

    it.each(['signed-out', 'authorizing'] as const)(
      'serves a utility task with the built-in free model while %s',
      async (phase) => {
        signInPhase(phase)
        resolveApiKeyMock.mockReturnValue({ value: '', apiKeySelection: { attribution: 'unknown' } })
        generateSignatureMock.mockReturnValue({
          'X-Client-ID': 'cherry-studio',
          'X-Timestamp': '1700000000',
          'X-Signature': 'signed'
        })
        vi.mocked(net.fetch).mockResolvedValue(new Response('{}'))
        const model = makeModel({ id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID, providerId: CHERRYAI_PROVIDER_ID })

        const config = await providerToAiSdkConfig(cherryAiProvider(), model, { utilityTask: true })
        await (config.providerSettings as { fetch: typeof fetch }).fetch(`${CHERRYAI_API_BASE_URL}/chat/completions`, {
          method: 'POST',
          body: JSON.stringify({ model: CHERRYAI_DEFAULT_MODEL_ID })
        })

        expect(net.fetch).toHaveBeenCalledWith(
          `${CHERRYAI_API_BASE_URL}/chat/completions`,
          expect.objectContaining({ headers: expect.objectContaining({ 'X-Signature': 'signed' }) })
        )
      }
    )

    it('uses custom fetch to sign chat completions requests', async () => {
      resolveApiKeyMock.mockReturnValue({ value: '', apiKeySelection: { attribution: 'unknown' } })
      generateSignatureMock.mockReturnValue({
        'X-Client-ID': 'cherry-studio',
        'X-Timestamp': '1700000000',
        'X-Signature': 'signed'
      })
      // The signing wrapper composes onto customFetch (net.fetch), so the request
      // routes through Chromium's proxy-aware network stack rather than globalThis.fetch.
      vi.mocked(net.fetch).mockResolvedValue(new Response('{}'))

      const provider = makeProvider({
        id: CHERRYAI_PROVIDER_ID,
        presetProviderId: CHERRYAI_PROVIDER_ID,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: CHERRYAI_API_BASE_URL
          }
        },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      const model = makeModel({
        id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
        providerId: CHERRYAI_PROVIDER_ID,
        name: CHERRYAI_DEFAULT_MODEL_NAME
      })

      const config = await providerToAiSdkConfig(provider, model)
      await (config.providerSettings as { fetch: typeof fetch }).fetch(`${CHERRYAI_API_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { Existing: 'yes' },
        body: JSON.stringify({ model: CHERRYAI_DEFAULT_MODEL_ID })
      })

      expect(config.providerId).toBe('openai-compatible')
      expect(generateSignatureMock).toHaveBeenCalledWith({
        method: 'POST',
        path: '/chat/completions',
        query: '',
        body: { model: CHERRYAI_DEFAULT_MODEL_ID }
      })
      expect(net.fetch).toHaveBeenCalledWith(
        `${CHERRYAI_API_BASE_URL}/chat/completions`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Existing: 'yes',
            'X-Client-ID': 'cherry-studio',
            'X-Timestamp': '1700000000',
            'X-Signature': 'signed'
          })
        })
      )
    })
  })

  describe('Local embedding routing (in-process provider, no endpoint/baseURL/apiKey)', () => {
    it('routes the local embedding provider to its own provider id instead of the openai-compatible fallback (REGRESSION)', async () => {
      // The local embedding provider has no endpoint config, so resolveAiSdkProviderId
      // returns 'openai-compatible'. Without the dedicated dispatch row it would fall
      // through to buildOpenAICompatibleConfig, which hands ai-core an empty baseURL and
      // throws "Invalid URL". The id-based row must win and produce empty providerSettings.
      const provider = makeProvider({
        id: LOCAL_EMBEDDING_PROVIDER_ID,
        presetProviderId: LOCAL_EMBEDDING_PROVIDER_ID,
        // Mirrors the registered row: in-process runtime, no endpoints.
        endpointConfigs: {}
      })
      const model = makeModel({
        id: LOCAL_EMBEDDING_UNIQUE_MODEL_ID,
        providerId: LOCAL_EMBEDDING_PROVIDER_ID,
        apiModelId: LOCAL_EMBEDDING_MODEL_ID,
        capabilities: [MODEL_CAPABILITY.EMBEDDING]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe(LOCAL_EMBEDDING_PROVIDER_ID)
      // The local builder returns empty providerSettings: no baseURL/apiKey leak from the
      // openai-compatible builder, and no unused provider key is selected.
      expect(settings.baseURL).toBeUndefined()
      expect(settings.apiKey).toBeUndefined()
      expect(resolveApiKeyMock).not.toHaveBeenCalled()
      // Still defaulted to the proxy-aware fetch by the shared tail of providerToAiSdkConfig.
      await expectFetchDelegatesToCustomFetch(settings.fetch)
    })
  })

  describe('generic / openai-compatible fallback', () => {
    it.each([
      [
        'https://generativelanguage.googleapis.com/v1beta/',
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
      ],
      [
        'https://generativelanguage.googleapis.com/v1beta/openai/',
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
      ],
      [
        'https://generativelanguage.googleapis.com/v1beta#',
        'https://generativelanguage.googleapis.com/v1beta/chat/completions'
      ],
      [
        'https://generativelanguage.googleapis.com/v1beta# ',
        'https://generativelanguage.googleapis.com/v1beta/chat/completions'
      ],
      ['https://relay.example/v1beta/', 'https://relay.example/v1beta/chat/completions']
    ])('sends chat configured at %s to the corresponding OpenAI-compatible endpoint', async (baseUrl, expectedUrl) => {
      vi.mocked(net.fetch).mockImplementation(async (input) =>
        String(input) === expectedUrl
          ? Response.json({
              id: 'chatcmpl-fixture',
              created: 0,
              model: 'gemini-flash',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
            })
          : Response.json(
              { error: { message: `Invalid URL (POST ${new URL(String(input)).pathname})` } },
              { status: 404 }
            )
      )
      const provider = makeProvider({
        id: 'custom-gemini',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl, adapterFamily: 'openai-compatible' }
        }
      })
      const model = makeModel({
        providerId: 'custom-gemini',
        apiModelId: 'gemini-flash',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })
      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe('openai-compatible')
      const result = await createOpenAICompatible(config.providerSettings as OpenAICompatibleProviderSettings)
        .chatModel('gemini-flash')
        .doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say OK' }] }] })

      expect(result.content).toContainEqual({ type: 'text', text: 'OK' })
      expect(vi.mocked(net.fetch).mock.calls.map(([url]) => String(url))).toEqual([expectedUrl])
    })

    it('keeps the native Gemini endpoint at v1beta', async () => {
      const baseUrl = 'https://generativelanguage.googleapis.com/v1beta'
      const provider = makeProvider({
        id: 'custom-gemini',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl, adapterFamily: 'google' }
        }
      })
      const model = makeModel({ providerId: provider.id, endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT] })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('google')
      expect(config.providerSettings).toMatchObject({ baseURL: baseUrl })
    })

    it('adds X-App-URL to TokenDance chat request headers', async () => {
      const provider = makeProvider({
        id: 'tokendance',
        presetProviderId: 'tokendance',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://tokendance.space/gateway/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({ providerId: 'tokendance', endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(settings.headers).toMatchObject({ 'X-App-URL': 'app://cherryai.com.cn' })
    })

    it('adds X-Source only to Radeon Cloud chat request headers', async () => {
      const radeonProvider = makeProvider({
        id: 'radeon-cloud',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://developer.amd.com.cn/radeon/api/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const openAIProvider = makeProvider({
        id: 'openai',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.openai.com/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const radeonConfig = await providerToAiSdkConfig(radeonProvider, model)
      const openAIConfig = await providerToAiSdkConfig(openAIProvider, model)
      const radeonSettings = radeonConfig.providerSettings as Record<string, unknown>
      const openAISettings = openAIConfig.providerSettings as Record<string, unknown>

      expect(radeonSettings.headers).toMatchObject({ 'X-Source': 'cherry-studio' })
      expect(openAISettings.headers).not.toHaveProperty('X-Source')
      expect(radeonSettings).not.toHaveProperty('source')
      expect(radeonSettings).not.toHaveProperty('request_source')
    })

    it.each([
      ['https://maas-api.cn-huabei-1.xf-yun.com/v2.1/tti', 'https://maas-api.cn-huabei-1.xf-yun.com/v2.1/tti'],
      ['https://maas-api.cn-huabei-1.xf-yun.com/v2.1/tti#', 'https://maas-api.cn-huabei-1.xf-yun.com/v2.1/tti'],
      ['https://api.example.com/v1/images/generations', 'https://api.example.com/v1/images/generations']
    ])(
      'POSTs full image request URL %s as-is without appending /v1 or /images (REGRESSION #18572)',
      async (baseUrl, expectedBaseURL) => {
        const provider = makeProvider({
          id: 'custom-spark',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
            [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl }
          }
        })
        const model = makeModel({
          providerId: 'custom-spark',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
          capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
        })

        const config = await providerToAiSdkConfig(provider, model)
        const settings = config.providerSettings as Record<string, unknown>

        expect(config.providerId).toBe('openai-compatible')
        expect(settings.baseURL).toBe(expectedBaseURL)
        // Full-URL mode installs its own fetch that POSTs the exact user path.
        expect(typeof settings.fetch).toBe('function')
        expect(settings.fetch).not.toBe(customFetch)

        // The SDK still calls fetch with `baseURL + /images/generations`; the
        // wrapper must ignore that and POST the full URL instead.
        vi.mocked(net.fetch).mockImplementationOnce(async (input) => {
          expect(String(input)).toBe(expectedBaseURL)
          return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
            headers: { 'content-type': 'application/json' }
          })
        })
        await (settings.fetch as (input: unknown, init?: RequestInit) => Promise<Response>)(
          `${expectedBaseURL}/v1/images/generations`,
          { method: 'POST', body: '{}' }
        )
      }
    )

    it('keeps legacy base-host behaviour for image hosts without a full request path', async () => {
      const provider = makeProvider({
        id: 'custom-relay',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://relay.example.com/custom#' }
        }
      })
      const model = makeModel({
        providerId: 'custom-relay',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('openai-compatible')
      expect(settings.baseURL).toBe('https://relay.example.com/custom')
      await expectFetchDelegatesToCustomFetch(settings.fetch)
    })

    it('preserves the query string when POSTing a full image request URL as-is (#25653)', async () => {
      const baseUrl = 'https://api.example.com/v1/images/generations?tenant=x'
      const provider = makeProvider({
        id: 'custom-query',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl }
        }
      })
      const model = makeModel({
        providerId: 'custom-query',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(settings.baseURL).toBe('https://api.example.com/v1/images/generations?tenant=x')
      expect(settings.fetch).not.toBe(customFetch)

      vi.mocked(net.fetch).mockImplementationOnce(async (input) => {
        expect(String(input)).toBe('https://api.example.com/v1/images/generations?tenant=x')
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })
      await (settings.fetch as (input: unknown, init?: RequestInit) => Promise<Response>)(
        'https://api.example.com/v1/images/generations?tenant=x/images/generations',
        { method: 'POST', body: '{}' }
      )
    })

    it('preserves a trailing slash inside the query value instead of stripping it (#25653)', async () => {
      const baseUrl = 'https://maas-api.cn-huabei-1.xf-yun.com/v2.1/tti?prefix=tenant/'
      const provider = makeProvider({
        id: 'custom-tti-query',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl }
        }
      })
      const model = makeModel({
        providerId: 'custom-tti-query',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(settings.baseURL).toBe('https://maas-api.cn-huabei-1.xf-yun.com/v2.1/tti?prefix=tenant/')
    })

    it.each([
      ['https://relay.example/v2.1/openai/v1', 'https://relay.example/v2.1/openai/v1'],
      ['https://relay.example/v2.1/openai#', 'https://relay.example/v2.1/openai']
    ])(
      'keeps gateway base %s on SDK path joining instead of direct routing (#25653)',
      async (chatBase, expectedBase) => {
        const provider = makeProvider({
          id: 'custom-gateway',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: chatBase }
          }
        })
        const model = makeModel({
          providerId: 'custom-gateway',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
          capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
        })

        const config = await providerToAiSdkConfig(provider, model)
        const settings = config.providerSettings as Record<string, unknown>

        expect(settings.baseURL).toBe(expectedBase)
        await expectFetchDelegatesToCustomFetch(settings.fetch)
      }
    )

    it('keeps an explicit dotted gateway base on SDK path joining (#25653)', async () => {
      const provider = makeProvider({
        id: 'custom-gateway-explicit',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://relay.example/v2.1/openai#' }
        }
      })
      const model = makeModel({
        providerId: 'custom-gateway-explicit',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(settings.baseURL).toBe('https://relay.example/v2.1/openai')
      await expectFetchDelegatesToCustomFetch(settings.fetch)
    })

    it('routes /images/edits to the configured edit full URL when generation is primary (#25653)', async () => {
      const genFull = 'https://vendor.example/v2.1/gen-tti'
      const editFull = 'https://vendor.example/v2.1/edit-tti'
      const provider = makeProvider({
        id: 'custom-distinct',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: genFull },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: editFull }
        }
      })
      const model = makeModel({
        providerId: 'custom-distinct',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const fetchFn = settings.fetch as (input: unknown, init?: RequestInit) => Promise<Response>

      expect(settings.baseURL).toBe(genFull)
      expect(fetchFn).not.toBe(customFetch)

      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      await fetchFn(`${genFull}/images/generations`, { method: 'POST', body: '{}' })
      await fetchFn(`${genFull}/images/edits`, {
        method: 'POST',
        body: new FormData() as unknown as BodyInit
      })

      expect(seen).toEqual([genFull, editFull])
    })

    it('keeps a generation POST on the generation full URL when its query contains /images/edits (#25653)', async () => {
      const genFull = 'https://gen.example/v2.1/tti?route=/images/edits'
      const editFull = 'https://edit.example/v1/images/edits'
      const provider = makeProvider({
        id: 'custom-query-route',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: genFull },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: editFull }
        }
      })
      const model = makeModel({
        providerId: 'custom-query-route',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const fetchFn = settings.fetch as (input: unknown, init?: RequestInit) => Promise<Response>

      expect(settings.baseURL).toBe(genFull)

      vi.mocked(net.fetch).mockImplementationOnce(async (input) => {
        expect(String(input)).toBe(genFull)
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })
      // The SDK builds a JSON generation request; only the pathname carries the
      // operation — the `route=/images/edits` query value must not reroute it.
      await fetchFn('https://gen.example/v2.1/tti/images/generations?route=/images/edits', {
        method: 'POST',
        body: '{}'
      })
    })

    it('routes a multipart edit to the edit full URL when the generation full URL carries a query (#25653)', async () => {
      const genFull = 'https://gen.example/v2.1/gen?tenant=x'
      const editFull = 'https://edit.example/v2.1/edit'
      const provider = makeProvider({
        id: 'custom-query-edit',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: genFull },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: editFull }
        }
      })
      const model = makeModel({
        providerId: 'custom-query-edit',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      const bodies: unknown[] = []
      vi.mocked(net.fetch).mockImplementation(async (input, init) => {
        seen.push(String(input))
        bodies.push(init?.body)
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      expect(settings.baseURL).toBe(genFull)
      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      // The SDK appends `/images/edits` after the configured query, so the
      // pathname alone (`/v2.1/gen`) cannot identify the edit; the multipart
      // FormData body (files present) is the operation signal.
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })
      await imageModel.doGenerate(baseOptions)

      expect(seen).toEqual([editFull, genFull])
      expect(bodies[0]).toBeInstanceOf(FormData)
      expect(typeof bodies[1]).toBe('string')
    })

    it('keeps a multipart edit on the edit full URL when the edit full URL carries a query (#25653)', async () => {
      const editFull = 'https://edit.example/v2.1/modify?tenant=x'
      const genFull = 'https://gen.example/v1/images/generations'
      const provider = makeProvider({
        id: 'custom-query-edit-primary',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: genFull },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: editFull }
        }
      })
      const model = makeModel({
        providerId: 'custom-query-edit-primary',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      expect(settings.baseURL).toBe(editFull)
      await createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings)
        .imageModel('test-model')
        .doGenerate({
          prompt: 'a red circle',
          n: 1,
          size: undefined,
          aspectRatio: undefined,
          seed: undefined,
          files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }],
          mask: undefined,
          providerOptions: {},
          headers: undefined,
          abortSignal: undefined
        })

      expect(seen).toEqual([editFull])
    })

    it('joins a multipart edit onto a configured edit base host when generation is a full URL (#25653)', async () => {
      const genFull = 'https://gen.example/v2.1/gen?tenant=x'
      const provider = makeProvider({
        id: 'custom-mixed-edit-base',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: genFull },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: 'https://edit.example/v1?tenant=y' }
        }
      })
      const model = makeModel({
        providerId: 'custom-mixed-edit-base',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })
      await imageModel.doGenerate(baseOptions)

      expect(seen).toEqual(['https://edit.example/v1/images/edits?tenant=y', genFull])
    })

    it('joins a JSON generation onto a configured generation base host when edit is a full URL (#25653)', async () => {
      const editFull = 'https://edit.example/v2.1/modify?tenant=x'
      const provider = makeProvider({
        id: 'custom-mixed-gen-base',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://gen.example/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: editFull }
        }
      })
      const model = makeModel({
        providerId: 'custom-mixed-gen-base',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      await imageModel.doGenerate({
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      })
      await imageModel.doGenerate({
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }],
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      })

      expect(seen).toEqual(['https://gen.example/v1/images/generations', editFull])
    })

    it('routes a multipart edit to a full edit URL when generation is a base host and generation-primary (#25653)', async () => {
      const editFull = 'https://edit.example/v2.1/modify'
      const provider = makeProvider({
        id: 'custom-gen-base-edit-full-gen-first',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://gen.example/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: editFull }
        }
      })
      const model = makeModel({
        providerId: 'custom-gen-base-edit-full-gen-first',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      const bodies: unknown[] = []
      vi.mocked(net.fetch).mockImplementation(async (input, init) => {
        seen.push(String(input))
        bodies.push(init?.body)
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      // The entry endpoint is the generation base host, which is not a full
      // URL — operation routing must still be installed for the edit full URL.
      expect(settings.baseURL).toBe('https://gen.example/v1')
      expect(config.imageOperationBaseURLs).toEqual({
        generation: 'https://gen.example/v1/images/generations',
        edit: editFull
      })

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })
      await imageModel.doGenerate(baseOptions)

      expect(seen).toEqual([editFull, 'https://gen.example/v1/images/generations'])
      expect(bodies[0]).toBeInstanceOf(FormData)
      expect(typeof bodies[1]).toBe('string')
    })

    it('routes a JSON generation to a full generation URL when edit is a base host and edit-primary (#25653)', async () => {
      const genFull = 'https://gen.example/v2.1/gen?tenant=x'
      const provider = makeProvider({
        id: 'custom-edit-base-gen-full-edit-first',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: genFull },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: 'https://edit.example/v1' }
        }
      })
      const model = makeModel({
        providerId: 'custom-edit-base-gen-full-edit-first',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      // The entry endpoint is the edit base host, which is not a full URL —
      // operation routing must still be installed for the generation full URL.
      expect(settings.baseURL).toBe('https://edit.example/v1')

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      await imageModel.doGenerate(baseOptions)
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })

      expect(seen).toEqual([genFull, 'https://edit.example/v1/images/edits'])
    })

    it('keeps the default chat fallback when the generation entry URL is blank and edit is a full URL (#25653)', async () => {
      const editFull = 'https://edit.example/v1/images/edits'
      const provider = makeProvider({
        id: 'custom-blank-gen-entry',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: '' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: editFull }
        }
      })
      const model = makeModel({
        providerId: 'custom-blank-gen-entry',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      // Blank generation uses the default chat base (the blank-field contract),
      // not the configured edit destination.
      expect(settings.baseURL).toBe('https://relay.example/v1')
      expect(config.imageOperationBaseURLs).toEqual({
        generation: 'https://relay.example/v1/images/generations',
        edit: editFull
      })

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      await imageModel.doGenerate(baseOptions)
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })

      expect(seen).toEqual(['https://relay.example/v1/images/generations', editFull])
    })

    it('keeps the default chat fallback when the edit entry URL is blank and generation is a full URL (#25653)', async () => {
      const genFull = 'https://gen.example/v1/images/generations'
      const provider = makeProvider({
        id: 'custom-blank-edit-entry',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: genFull },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: '' }
        }
      })
      const model = makeModel({
        providerId: 'custom-blank-edit-entry',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      expect(settings.baseURL).toBe('https://relay.example/v1')
      expect(config.imageOperationBaseURLs).toEqual({
        generation: genFull,
        edit: 'https://relay.example/v1/images/edits'
      })

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      await imageModel.doGenerate(baseOptions)
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })

      expect(seen).toEqual([genFull, 'https://relay.example/v1/images/edits'])
    })

    it('keeps the resolved generation base for a generation-only model when editing (#25653)', async () => {
      const provider = makeProvider({
        id: 'custom-undeclared-edit',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://gen.example/v1?tenant=x' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: 'https://edit.example/v2.1/modify' }
        }
      })
      const model = makeModel({
        providerId: 'custom-undeclared-edit',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION, MODEL_CAPABILITY.IMAGE_RECOGNITION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      // The model does not declare editing, so it keeps standard resolution:
      // the resolved generation base with the SDK operation join, not the
      // provider's configured edit full URL.
      expect(settings.baseURL).toBe('https://gen.example/v1?tenant=x')
      expect(config.imageOperationBaseURLs).toEqual({
        generation: 'https://gen.example/v1/images/generations?tenant=x',
        edit: 'https://gen.example/v1/images/edits?tenant=x'
      })

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })
      await imageModel.doGenerate(baseOptions)

      expect(seen).toEqual([
        'https://gen.example/v1/images/edits?tenant=x',
        'https://gen.example/v1/images/generations?tenant=x'
      ])
    })

    it('keeps the resolved edit base for an edit-only model when generating (#25653)', async () => {
      const provider = makeProvider({
        id: 'custom-undeclared-gen',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://gen.example/v2.1/gen?tenant=x' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: 'https://edit.example/v1?tenant=y' }
        }
      })
      const model = makeModel({
        providerId: 'custom-undeclared-gen',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      // The model does not declare generation, so it keeps standard
      // resolution on the resolved edit base, not the generation full URL.
      expect(settings.baseURL).toBe('https://edit.example/v1?tenant=y')
      expect(config.imageOperationBaseURLs).toEqual({
        generation: 'https://edit.example/v1/images/generations?tenant=y',
        edit: 'https://edit.example/v1/images/edits?tenant=y'
      })

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      await imageModel.doGenerate(baseOptions)
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })

      expect(seen).toEqual([
        'https://edit.example/v1/images/generations?tenant=y',
        'https://edit.example/v1/images/edits?tenant=y'
      ])
    })

    it('keeps a full generation URL as-is for a generation-only model when editing (#25653)', async () => {
      const genFull = 'https://gen.example/v2.1/gen?tenant=x'
      const provider = makeProvider({
        id: 'custom-undeclared-edit-full',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: genFull },
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: 'https://edit.example/v2.1/edit' }
        }
      })
      const model = makeModel({
        providerId: 'custom-undeclared-edit-full',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION, MODEL_CAPABILITY.IMAGE_RECOGNITION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })

      // A full resolved URL is the model's complete endpoint: an undeclared
      // edit stays on it as-is instead of borrowing the edit bucket.
      expect(settings.baseURL).toBe(genFull)
      expect(config.imageOperationBaseURLs).toEqual({ generation: genFull, edit: genFull })

      const imageModel = createOpenAICompatible(settings as unknown as OpenAICompatibleProviderSettings).imageModel(
        'test-model'
      )
      const baseOptions: ImageModelV3CallOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
        headers: undefined,
        abortSignal: undefined
      }
      await imageModel.doGenerate({
        ...baseOptions,
        files: [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
      })
      await imageModel.doGenerate(baseOptions)

      expect(seen).toEqual([genFull, genFull])
    })

    it.each([
      ['https://relay.example/v2.1/custom', 'https://relay.example/v2.1/custom/v1'],
      ['https://relay.example/v2.1/custom#', 'https://relay.example/v2.1/custom'],
      ['https://relay.example/v2.1/custom/', 'https://relay.example/v2.1/custom/v1']
    ])('keeps ambiguous dotted gateway base %s on SDK path joining (#25653)', async (baseUrl, expectedBase) => {
      const provider = makeProvider({
        id: 'custom-gateway-custom',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl }
        }
      })
      const model = makeModel({
        providerId: 'custom-gateway-custom',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(settings.baseURL).toBe(expectedBase)
      await expectFetchDelegatesToCustomFetch(settings.fetch)
    })

    it('wire-level: posts .../v2.1/custom# via SDK joining but .../v2.1/tti as-is (#25653)', async () => {
      const seen: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        seen.push(String(input))
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
          headers: { 'content-type': 'application/json' }
        })
      })
      const imageOptions = {
        prompt: 'a red circle',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {}
      } as const

      // Ambiguous dotted gateway base with the legacy `#` marker: the SDK must
      // keep appending `/images/generations` (merge-base behaviour).
      const gatewayProvider = makeProvider({
        id: 'custom-gateway-wire',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://relay.example/v2.1/custom#' }
        }
      })
      const gatewayModel = makeModel({
        providerId: 'custom-gateway-wire',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })
      const gatewayConfig = await providerToAiSdkConfig(gatewayProvider, gatewayModel)
      const gatewayResult = await createOpenAICompatible(
        gatewayConfig.providerSettings as OpenAICompatibleProviderSettings
      )
        .imageModel('test-model')
        .doGenerate(imageOptions)
      expect(gatewayResult.images).toEqual(['QUJD'])
      expect(seen).toEqual(['https://relay.example/v2.1/custom/images/generations'])

      // Explicit vendor full request path: POSTed exactly as entered.
      seen.length = 0
      const ttiUrl = 'https://maas-api.cn-huabei-1.xf-yun.com/v2.1/tti'
      const ttiProvider = makeProvider({
        id: 'custom-spark-wire',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: ttiUrl }
        }
      })
      const ttiModel = makeModel({
        providerId: 'custom-spark-wire',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })
      const ttiConfig = await providerToAiSdkConfig(ttiProvider, ttiModel)
      const ttiResult = await createOpenAICompatible(ttiConfig.providerSettings as OpenAICompatibleProviderSettings)
        .imageModel('test-model')
        .doGenerate(imageOptions)
      expect(ttiResult.images).toEqual(['QUJD'])
      expect(seen).toEqual([ttiUrl])
    })

    it('rejects Radeon Cloud serialized request bodies above 5 MiB locally before dispatch while allowing under-cap and non-Radeon requests (#28715)', async () => {
      vi.mocked(net.fetch).mockClear()
      vi.mocked(net.fetch).mockResolvedValue(new Response('{}'))

      const radeonProvider = makeProvider({
        id: 'radeon-cloud',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://developer.amd.com.cn/radeon/api/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const openAIProvider = makeProvider({
        id: 'openai',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.openai.com/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const radeonConfig = await providerToAiSdkConfig(radeonProvider, model)
      const openAIConfig = await providerToAiSdkConfig(openAIProvider, model)
      const radeonFetch = radeonConfig.providerSettings.fetch!
      const openAIFetch = openAIConfig.providerSettings.fetch!

      const { APICallError } = await import('ai')
      const oversizedBody = JSON.stringify({ payload: 'x'.repeat(5 * 1024 * 1024) })
      const expectLocal413 = async (call: () => Promise<Response>, expectedMiB = '5.01 MiB') => {
        const err = await call().catch((error: unknown) => error)
        expect(APICallError.isInstance(err)).toBe(true)
        expect(err).toMatchObject({
          statusCode: 413,
          isRetryable: false,
          message: expect.stringContaining(`Request body (${expectedMiB}) exceeds the 5 MiB limit`)
        })
      }

      // 5 MiB + 1 KiB ceiling-rounds to 5.01 MiB rather than reporting "5.00 MiB exceeds 5 MiB".
      const slightlyOversized = 'x'.repeat(5 * 1024 * 1024 + 1024)
      await expectLocal413(() =>
        radeonFetch('https://developer.amd.com.cn/radeon/api/v1/chat/completions', {
          method: 'POST',
          body: slightlyOversized
        })
      )
      await expectLocal413(() =>
        radeonFetch('https://developer.amd.com.cn/radeon/api/v1/chat/completions', {
          method: 'POST',
          body: new Uint8Array(5 * 1024 * 1024 + 1)
        })
      )
      await expectLocal413(() =>
        radeonFetch(
          new Request('https://developer.amd.com.cn/radeon/api/v1/chat/completions', {
            method: 'POST',
            body: new Uint8Array(5 * 1024 * 1024 + 1)
          })
        )
      )
      expect(net.fetch).not.toHaveBeenCalled()

      // Under-cap Radeon request dispatches normally.
      const underCapBody = JSON.stringify({ payload: 'x'.repeat(2 * 1024 * 1024) })
      await radeonFetch('https://developer.amd.com.cn/radeon/api/v1/chat/completions', {
        method: 'POST',
        body: underCapBody
      })
      expect(net.fetch).toHaveBeenCalledTimes(1)

      // Non-Radeon providers are not capped at 5 MiB.
      await openAIFetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        body: oversizedBody
      })
      expect(net.fetch).toHaveBeenCalledTimes(2)
    })

    it('routes DashScope openai-compatible endpoints through DashScope config and preserves stream usage support', async () => {
      const provider = makeProvider({
        id: 'dashscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            dialect: { streamOptions: true }
          }
        }
      })
      const model = makeModel({ providerId: 'dashscope', endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('dashscope')
      expect(settings.includeUsage).toBe(true)
      expect(settings.apiKey).toBe('sk-test-key')
      expect(settings.name).toBeUndefined()
      // A builder that installs no fetch of its own must default to the proxy-aware customFetch
      // (the fetch-defaulting tail of providerToAiSdkConfig — the point of this path).
      await expectFetchDelegatesToCustomFetch(settings.fetch)
    })

    it('routes a preset-derived DashScope instance (UUID id) through DashScope config', async () => {
      // Same defect class as #18537: keyed on a bare `id === 'dashscope'`, a user-added
      // instance stopped at providerId 'openai-compatible', which has no async image
      // transport — its image models hit the generic OpenAICompatibleImageModel instead
      // of DashScope's submit/poll one.
      const provider = makeProvider({
        id: 'd4e5f6-uuid',
        presetProviderId: 'dashscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1'
          }
        }
      })
      const model = makeModel({ providerId: 'd4e5f6-uuid', endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('dashscope')
    })

    it('routes ModelScope IMAGE models through ModelScope config (so the async submit/poll transport is used)', async () => {
      // modelscope chat declares adapterFamily 'openai-compatible', and an image model
      // resolves to that same fallback id — the override must force providerId 'modelscope'
      // so createModelscopeProvider().imageModel() (the X-ModelScope-Async-Mode submit/poll
      // transport) is used instead of the generic OpenAICompatibleImageModel (which would
      // hit the non-existent /v1/images/edits → 404).
      const provider = makeProvider({
        id: 'modelscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api-inference.modelscope.cn/v1/',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({ providerId: 'modelscope', capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION] })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('modelscope')
      expect(settings.apiKey).toBe('sk-test-key')
    })

    it('leaves ModelScope CHAT models on openai-compatible (image-only override; keeps includeUsage)', async () => {
      const provider = makeProvider({
        id: 'modelscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api-inference.modelscope.cn/v1/',
            adapterFamily: 'openai-compatible',
            dialect: { streamOptions: true }
          }
        }
      })
      // No image-generation capability → a chat model.
      const model = makeModel({ providerId: 'modelscope', endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('openai-compatible')
      expect(settings.includeUsage).toBe(true)
    })

    it('routes PPIO IMAGE models through PPIO config', async () => {
      const provider = makeProvider({
        id: 'ppio',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.ppinfra.com/v3/openai/',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({ providerId: 'ppio', capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION] })

      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe('ppio')
    })

    it('routes ComfyUI IMAGE models through ComfyUI config with no API version appended', async () => {
      // ComfyUI's API is unversioned — `/prompt`, `/history` and `/view` sit at the host
      // root — so the extension's transport has to receive the bare host. An appended
      // `/v1` makes every call the transport makes a 404.
      const provider = makeProvider({
        id: 'comfyui',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: {
            baseUrl: 'http://localhost:8188',
            adapterFamily: 'comfyui'
          }
        }
      })
      const model = makeModel({
        providerId: 'comfyui',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('comfyui')
      expect((config.providerSettings as Record<string, unknown>).baseURL).toBe('http://localhost:8188')
    })

    it.each([
      ['http://localhost:8188/', 'http://localhost:8188'],
      [' http://localhost:8188/proxy/ ', 'http://localhost:8188/proxy'],
      ['http://localhost:8188/proxy/comfy///#', 'http://localhost:8188/proxy/comfy'],
      ['http://localhost:8188/v1/#fragment', 'http://localhost:8188/v1']
    ])('preserves the copied ComfyUI server path %s', async (baseUrl, expected) => {
      // A copied provider: the id carries no hint, the endpoint carries the family.
      const provider = makeProvider({
        id: '8f0a3d5e-9c1b-4a2f-8d3e-71c0b4a6e5d2',
        presetProviderId: 'comfyui',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl, adapterFamily: 'comfyui' }
        }
      })
      const model = makeModel({
        providerId: provider.id,
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect((config.providerSettings as Record<string, unknown>).baseURL).toBe(expected)
    })

    it('hands ComfyUI the stored key for partner nodes, never as a header', async () => {
      const provider = makeProvider({
        id: 'comfyui',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'http://localhost:8188', adapterFamily: 'comfyui' }
        }
      })
      const model = makeModel({
        providerId: 'comfyui',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
      })

      const resolved = await resolveProviderAiSdkConfig(provider, model)

      // The transport puts the key in the prompt's `extra_data` for the workflow's
      // partner nodes; the server takes no credential, so no header carries it.
      const settings = resolved.config.providerSettings as Record<string, unknown>
      expect(resolved.config.providerId).toBe('comfyui')
      expect(resolveApiKeyMock).toHaveBeenCalledWith('comfyui', undefined)
      expect(settings.apiKey).toBe('sk-test-key')
      expect(settings.headers).not.toHaveProperty('Authorization')
      expect(resolved.credentialReceipt).toEqual({ attribution: 'explicit', id: 'test-key', masked: 'sk-t****-key' })
    })

    it.each([
      ['minimax', undefined, 'https://api.minimaxi.com/v1'],
      ['minimax-global', 'minimax', 'https://api.minimax.io/v1']
    ])('routes %s IMAGE models through MiniMax config', async (id, presetProviderId, baseUrl) => {
      const provider = makeProvider({
        id,
        presetProviderId,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl,
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({ providerId: id, capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION] })

      const { config, credentialReceipt } = await resolveProviderAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('minimax')
      expect(settings.baseURL).toBe(baseUrl)
      expect(settings.apiKey).toBe('sk-test-key')
      expect(credentialReceipt).toEqual({
        attribution: 'explicit',
        id: 'test-key',
        masked: 'sk-t****-key'
      })
    })

    it('leaves MiniMax-H3-Image on the OpenAI-compatible image path', async () => {
      const provider = makeProvider({
        id: 'minimax-global',
        presetProviderId: 'minimax',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.minimax.io/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({
        providerId: 'minimax-global',
        apiModelId: 'MiniMax-H3-Image',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('openai-compatible')
    })

    it('leaves MiniMax CHAT models on openai-compatible', async () => {
      const provider = makeProvider({
        id: 'minimax',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.minimaxi.com/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({ providerId: 'minimax', endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('openai-compatible')
    })

    it.each([
      ['moonshot', undefined, 'https://api.moonshot.cn', 'https://api.moonshot.cn/v1'],
      ['moonshot-global', 'moonshot', 'https://api.moonshot.ai', 'https://api.moonshot.ai/v1']
    ])(
      'routes %s chat models through the Moonshot extension config',
      async (id, presetProviderId, baseUrl, expectedBaseUrl) => {
        const provider = makeProvider({
          id,
          presetProviderId,
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
              baseUrl,
              adapterFamily: 'openai-compatible'
            }
          }
        })
        const model = makeModel({ providerId: id, endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

        const config = await providerToAiSdkConfig(provider, model)
        const settings = config.providerSettings as Record<string, unknown>

        expect(config.providerId).toBe('moonshot')
        expect(settings.baseURL).toBe(expectedBaseUrl)
      }
    )

    it('routes Doubao IMAGE models through Doubao config (Ark protocol + the providerOptions key)', async () => {
      // Two things ride on this id. The generic OpenAICompatibleImageModel would POST
      // multipart /v1/images/edits once a reference image is attached — an endpoint Ark
      // does not serve — and the vendor param body would ride under
      // `providerOptions['openai-compatible']` while the image model read `doubao`,
      // silently dropping every size/watermark/group control.
      const provider = makeProvider({
        id: 'doubao',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({
        providerId: 'doubao',
        apiModelId: 'doubao-seedream-5-0-pro',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('doubao')
      // `/api/v3` already carries a version, so no `/v1` is appended — the Ark image
      // model appends `/images/generations` to exactly this.
      expect(settings.baseURL).toBe('https://ark.cn-beijing.volces.com/api/v3')
    })

    it('routes a preset-derived Doubao instance (UUID id, custom host) through Doubao config (REGRESSION #18537)', async () => {
      // A user-added Ark provider carries a UUID id + presetProviderId 'doubao'. Keying the
      // image override on a bare `id === 'doubao'` left this instance on openai-compatible,
      // whose image model POSTs multipart /images/edits once a reference image is attached
      // — 404 on Ark, while text-to-image kept working on /images/generations.
      const host = 'https://ark.cn-beijing.volces.com/api/plan/v3'
      const provider = makeProvider({
        id: 'a1b2c3-uuid',
        presetProviderId: 'doubao',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: host, adapterFamily: 'openai-compatible' }
        }
      })
      const model = makeModel({
        providerId: 'a1b2c3-uuid',
        apiModelId: 'doubao-seedream-5-0-lite',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('doubao')
      expect((config.providerSettings as Record<string, unknown>).baseURL).toBe(host)
    })

    it('leaves Doubao CHAT models on openai-compatible (image-only override)', async () => {
      const provider = makeProvider({
        id: 'doubao',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({ providerId: 'doubao', endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe('openai-compatible')
    })

    it('replays DashScope Responses calls and outputs within the upstream call ID limit', async () => {
      const prefix = 'x'.repeat(64)
      const longId = `${prefix}a`
      const existingId = createHash('sha256').update(longId).digest('hex')
      const ids = [existingId, longId, `${prefix}b`, '']
      const seen: Array<{ type: string; call_id: string }> = []
      vi.mocked(net.fetch).mockImplementation(async (_input, init) => {
        const { input } = JSON.parse(String(init?.body)) as { input: typeof seen }
        seen.push(...input.filter((item) => item.type === 'function_call' || item.type === 'function_call_output'))
        if (seen.some(({ call_id }) => typeof call_id !== 'string' || call_id.length < 1 || call_id.length > 64)) {
          return Response.json(
            { error: { message: "Invalid 'call_id': call_id must be a string with length between 1 and 64." } },
            { status: 400 }
          )
        }
        return Response.json({
          id: 'resp_done',
          created_at: 0,
          model: 'qwen3.8-max',
          status: 'completed',
          output: [],
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      })
      const provider = makeProvider({
        id: 'dashscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
            adapterFamily: 'openai'
          }
        }
      })
      const model = makeModel({
        providerId: 'dashscope',
        apiModelId: 'qwen3.8-max',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      })
      const config = await providerToAiSdkConfig(provider, model)
      assert(config.providerId === 'openai')
      await createOpenAI(config.providerSettings as OpenAIProviderSettings)
        .responses('qwen3.8-max')
        .doGenerate({
          prompt: [
            {
              role: 'assistant',
              content: ids.map((toolCallId) => ({ type: 'tool-call', toolCallId, toolName: 'lookup', input: {} }))
            },
            {
              role: 'tool',
              content: ids.map((toolCallId) => ({
                type: 'tool-result',
                toolCallId,
                toolName: 'lookup',
                output: { type: 'text', value: 'result' }
              }))
            }
          ],
          providerOptions: { openai: { store: false } }
        })

      const calls = seen.filter(({ type }) => type === 'function_call').map(({ call_id }) => call_id)
      const outputs = seen.filter(({ type }) => type === 'function_call_output').map(({ call_id }) => call_id)
      expect(calls[0]).toBe(ids[0])
      expect(new Set(calls).size).toBe(ids.length)
      expect(outputs).toEqual(calls)
    })

    it('keeps the DashScope web_extractor fetch appender on the Responses route', async () => {
      vi.mocked(net.fetch).mockResolvedValue(new Response('{}', { status: 200 }))
      const provider = makeProvider({
        id: 'dashscope',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
            adapterFamily: 'openai'
          }
        }
      })
      const model = makeModel({
        providerId: 'dashscope',
        apiModelId: 'qwen3-max',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      })
      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe('openai')
      const settings = config.providerSettings as Record<string, unknown>
      const fetch = settings.fetch as typeof globalThis.fetch

      await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/responses', {
        method: 'POST',
        body: JSON.stringify({ tools: [{ type: 'web_search' }] })
      })

      const requestBody = JSON.parse(vi.mocked(net.fetch).mock.calls[0][1]?.body as string)
      expect(requestBody.tools).toEqual([{ type: 'web_search' }, { type: 'web_extractor' }])
    })

    it('composes Doubao Responses request and response compatibility in its fetch wrapper', async () => {
      vi.mocked(net.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'resp_ark',
            output: [
              { type: 'message', role: 'assistant', id: 'msg_ark', content: [{ type: 'output_text', text: 'Hi!' }] }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }
        )
      )
      const provider = makeProvider({
        id: 'doubao',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/',
            adapterFamily: 'openai'
          }
        }
      })
      const model = makeModel({
        providerId: 'doubao',
        apiModelId: 'doubao-seed-2-1-pro-260628',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      })
      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>
      const fetch = settings.fetch as typeof globalThis.fetch

      const response = await fetch('https://ark.cn-beijing.volces.com/api/v3/responses', {
        method: 'POST',
        body: JSON.stringify({ include: ['web_search_call.action.sources'] })
      })

      const requestBody = JSON.parse(vi.mocked(net.fetch).mock.calls[0][1]?.body as string)
      const responseBody = (await response.json()) as { output: Array<{ content: Array<{ annotations?: unknown[] }> }> }
      expect(requestBody).not.toHaveProperty('include')
      expect(responseBody.output[0].content[0].annotations).toEqual([])
    })

    it('adds the X-Fornax-Trace header for Doubao Responses in developer mode', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.developer_mode.enabled', true)
      try {
        const provider = makeProvider({
          id: 'doubao',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
              baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/',
              adapterFamily: 'openai'
            }
          }
        })
        const model = makeModel({
          providerId: 'doubao',
          apiModelId: 'doubao-seed-2-1-pro-260628',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
        })
        const config = await providerToAiSdkConfig(provider, model)
        const settings = config.providerSettings as Record<string, unknown>
        expect((settings.headers as Record<string, string>)['X-Fornax-Trace']).toBe('true')
      } finally {
        MockMainPreferenceServiceUtils.setPreferenceValue('app.developer_mode.enabled', false)
      }
    })

    it('routes DMXAPI bespoke-family IMAGE models (e.g. qwen-image) through DMXAPI config', async () => {
      const provider = makeProvider({
        id: 'dmxapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://www.dmxapi.cn',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({
        providerId: 'dmxapi',
        apiModelId: 'qwen-image',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe('dmxapi')
    })

    it('preserves a declared DMXAPI Gemini endpoint instead of replacing it with the Chat host', async () => {
      const provider = makeProvider({
        id: 'my-dmxapi',
        presetProviderId: 'dmxapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://chat.dmx.example',
            adapterFamily: 'dmxapi'
          },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            baseUrl: 'https://gemini.dmx.example/custom/v1beta/',
            adapterFamily: 'dmxapi'
          }
        }
      })
      const model = makeModel({
        id: 'my-dmxapi::gemini-2.5-pro',
        providerId: 'my-dmxapi',
        apiModelId: 'gemini-2.5-pro'
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('dmxapi')
      expect(settings.baseURL).toBe('https://gemini.dmx.example/custom/v1beta')
      expect(settings.endpointBaseURLs).toMatchObject({
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: 'https://chat.dmx.example/v1',
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: 'https://gemini.dmx.example/custom/v1beta'
      })
    })

    it('preserves separate AiHubMix Chat, Responses, Anthropic, and Gemini endpoint URLs', async () => {
      const provider = makeProvider({
        id: 'my-aihubmix',
        presetProviderId: 'aihubmix',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://chat.aihubmix.example/v1',
            adapterFamily: 'aihubmix'
          },
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://responses.aihubmix.example/v1',
            adapterFamily: 'aihubmix'
          },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://anthropic.aihubmix.example/v1',
            adapterFamily: 'aihubmix'
          },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            baseUrl: 'https://gemini.aihubmix.example/custom/v1beta',
            adapterFamily: 'aihubmix'
          }
        }
      })
      const model = makeModel({
        id: 'my-aihubmix::gemini-2.5-flash',
        providerId: 'my-aihubmix',
        apiModelId: 'gemini-2.5-flash'
      })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('aihubmix')
      expect(settings.baseURL).toBe('https://gemini.aihubmix.example/custom/v1beta')
      expect(settings.endpointBaseURLs).toEqual({
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'https://anthropic.aihubmix.example/v1',
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: 'https://gemini.aihubmix.example/custom/v1beta',
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: 'https://chat.aihubmix.example/v1',
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: 'https://responses.aihubmix.example/v1'
      })
    })

    it('keeps DMXAPI native IMAGE models (gpt-image / dall-e / imagen) on openai-compatible (unchanged path)', async () => {
      const provider = makeProvider({
        id: 'dmxapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://www.dmxapi.cn',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = makeModel({
        providerId: 'dmxapi',
        apiModelId: 'gpt-image-1',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
      })

      const config = await providerToAiSdkConfig(provider, model)
      expect(config.providerId).toBe('openai-compatible')
    })

    it('falls back to buildOpenAICompatibleConfig for an unknown openai-compatible provider', async () => {
      // No adapterFamily → resolveAiSdkProviderId returns 'openai-compatible',
      // which matches no builder row and is excluded from the generic branch.
      const provider = makeProvider({
        id: 'some-relay',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://relay.example.com/v1'
          }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)
      const settings = config.providerSettings as Record<string, unknown>

      expect(config.providerId).toBe('openai-compatible')
      expect(settings.name).toBe('some-relay')
      expect(settings.apiKey).toBe('sk-test-key')
      // No Vertex leakage into the generic fallback.
      expect(settings.project).toBeUndefined()
      expect(settings.location).toBeUndefined()
      expect(settings.googleCredentials).toBeUndefined()
    })

    it('routes a core-registered adapter (deepseek) to buildGenericProviderConfig', async () => {
      // deepseek has a registered ai-core provider config (hasProviderConfig true)
      // and is not 'openai-compatible', so it takes the generic branch — not the
      // openai-compatible fallback — and the config providerId stays 'deepseek'.
      const provider = makeProvider({
        id: 'deepseek',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.deepseek.com/v1',
            adapterFamily: 'deepseek'
          }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('deepseek')
      expect((config.providerSettings as Record<string, unknown>).apiKey).toBe('sk-test-key')
    })
  })

  describe('NewAPI builder', () => {
    const imageEndpoints = [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]

    it.each(
      imageEndpoints.flatMap((endpointType) =>
        [
          ['https://relay.example.com', 'https://relay.example.com/v1'],
          ['https://relay.example.com/v1', 'https://relay.example.com/v1'],
          ['https://relay.example.com/v1beta', 'https://relay.example.com/v1'],
          ['https://relay.example.com/gateway/v1', 'https://relay.example.com/gateway/v1'],
          ['https://relay.example.com/custom#', 'https://relay.example.com/custom'],
          ['https://relay.example.com/v1', 'https://relay.example.com/v1', 'my-newapi', 'qwen-image'],
          ['https://relay.example.com/v1', 'https://relay.example.com/v1', 'openai-compatible', 'qwen-image']
        ].map(([baseUrl, expected, providerId = 'my-newapi', modelId = 'gpt-image-2.5-flare']) => ({
          endpointType,
          baseUrl,
          expected,
          providerId,
          modelId
        }))
      )
    )(
      'preserves $modelId parameters on $endpointType for New API instance $providerId at $baseUrl',
      async ({ endpointType, baseUrl, expected, providerId, modelId }) => {
        const preset = readProviderRegistry('packages/provider-registry/data/providers.json').providers.find(
          (provider) => provider.id === 'new-api'
        )
        const provider = makeProvider({
          id: providerId,
          presetProviderId: 'new-api',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            ...preset?.endpointConfigs,
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
              ...preset?.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
              baseUrl
            }
          }
        })
        const model = makeModel({
          apiModelId: modelId,
          endpointTypes: [endpointType],
          capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
        })
        const config = await providerToAiSdkConfig(provider, model)

        expect(config.providerId).toBe('newapi')
        vi.mocked(net.fetch).mockResolvedValue(
          new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
            headers: { 'content-type': 'application/json' }
          })
        )
        const paramValues =
          modelId === 'qwen-image'
            ? {
                negativePrompt: 'blurry',
                numInferenceSteps: 25,
                seed: 0,
                guidanceScale: 0,
                cfg: 0,
                promptEnhancement: false
              }
            : { quality: 'high', background: 'transparent', moderation: 'low' }
        const expectedParameters =
          modelId === 'qwen-image'
            ? {
                negative_prompt: 'blurry',
                num_inference_steps: 25,
                seed: 0,
                guidance_scale: 0,
                cfg: 0,
                prompt_enhancement: false
              }
            : { quality: 'high', background: 'transparent', moderation: 'low' }
        const { structured, vendorBag } = splitParamValues(paramValues)
        const options: ImageModelV3CallOptions = {
          prompt: 'a red circle',
          n: 1,
          size: undefined,
          aspectRatio: undefined,
          seed: structured.seed,
          files:
            endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
              ? [{ type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' }]
              : undefined,
          mask: undefined,
          providerOptions: buildVendorProviderOptions(
            config.providerId,
            paramValues,
            WIRE_REGISTRY[config.providerId],
            vendorBag
          ),
          headers: undefined,
          abortSignal: undefined
        }
        const result = await createNewApi(config.providerSettings as NewApiProviderSettings)
          .imageModel(modelId)
          .doGenerate(options)

        const [url, request] = vi.mocked(net.fetch).mock.calls[0]
        expect(String(url)).toBe(
          `${expected}/images/${endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT ? 'edits' : 'generations'}`
        )
        expect(request?.method).toBe('POST')
        if (endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT) {
          const body = request?.body
          if (!(body instanceof FormData)) throw new Error('Image edits must send multipart form data')
          expect(body.get('model')).toBe(modelId)
          for (const [key, value] of Object.entries(expectedParameters)) expect(body.get(key)).toBe(String(value))
          expect(body.has('negativePrompt')).toBe(false)
          expect(body.has('numInferenceSteps')).toBe(false)
        } else {
          expect(JSON.parse(String(request?.body))).toEqual({
            model: modelId,
            prompt: 'a red circle',
            n: 1,
            ...(modelId === 'qwen-image' ? { response_format: 'b64_json' } : {}),
            ...expectedParameters
          })
        }
        expect(result.images).toEqual(['QUJD'])
      }
    )

    it.each([
      ['gemini-3.1-flash-image', 'gemini-3.1-flash-image'],
      ['nano-banana-2', 'nano-banana-2'],
      ['models/gemini-3.1-flash-image', 'gemini-3.1-flash-image']
    ])('sends New API Google image %s as generateContent', async (modelId, wireId) => {
      const provider = makeProvider({
        id: 'my-newapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com', adapterFamily: 'newapi' },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'newapi' }
        }
      })
      const model = makeModel({ apiModelId: modelId, endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT] })
      const { sdkConfig: config } = await resolveSdkConfig(provider, model, resolveEffectiveEndpoint(provider, model))
      expect(config.providerId).toBe('newapi')
      expect(config.providerOptionsKey).toBe('google')
      vi.mocked(net.fetch).mockImplementation(async (input) =>
        String(input).includes('generateContent')
          ? Response.json({
              candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] } }]
            })
          : Response.json({ data: [{ b64_json: 'AQID' }] })
      )
      const result = await createNewApi(config.providerSettings as NewApiProviderSettings)
        .imageModel(config.modelId)
        .doGenerate({
          prompt: 'a banana',
          n: 1,
          size: undefined,
          aspectRatio: undefined,
          seed: undefined,
          files: undefined,
          mask: undefined,
          providerOptions: {}
        })
      const [url, request] = vi.mocked(net.fetch).mock.calls[0]
      expect(String(url)).toBe(`https://relay.example.com/v1beta/models/${wireId}:generateContent`)
      expect(JSON.parse(String(request?.body))).toEqual({
        generationConfig: { responseModalities: ['IMAGE'] },
        contents: [{ role: 'user', parts: [{ text: 'a banana' }] }]
      })
      expect(result.images).toEqual(['AQID'])
    })

    it.each([
      [{ aspectRatio: '16:9' }, { aspectRatio: '16:9' }],
      [{ imageResolution: '1K' }, { imageSize: '1K' }],
      [{ imageResolution: '4K' }, { imageSize: '4K' }],
      [
        { aspectRatio: '16:9', imageResolution: '2K' },
        { aspectRatio: '16:9', imageSize: '2K' }
      ],
      [{}, undefined]
    ])('sends Google image parameters %j', async (params, imageConfig) => {
      const requests: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = []
      const api = createNewApi({
        endpointType: 'gemini',
        baseURL: 'https://relay.example.com/v1beta',
        apiKey: 'synthetic-key',
        headers: { 'x-custom': 'custom-value' },
        fetch: async (input, init) => {
          requests.push({
            url: String(input),
            body: JSON.parse(String(init?.body)),
            headers: new Headers(init?.headers)
          })
          return String(input).includes('generateContent')
            ? Response.json({
                candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] } }]
              })
            : Response.json({ data: [{ b64_json: 'AQID' }] })
        }
      })
      const { structured, vendorBag } = splitParamValues(params)
      const options = buildVendorProviderOptions('google', params, WIRE_REGISTRY.google, vendorBag)
      await api.imageModel('nano-banana-2').doGenerate({
        prompt: 'a banana',
        n: 1,
        size: undefined,
        aspectRatio: structured.aspectRatio as `${number}:${number}` | undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: options
      })
      expect(requests[0].url).toBe('https://relay.example.com/v1beta/models/nano-banana-2:generateContent')
      expect(requests[0].body).toEqual({
        generationConfig: { responseModalities: ['IMAGE'], ...(imageConfig && { imageConfig }) },
        contents: [{ role: 'user', parts: [{ text: 'a banana' }] }]
      })
      expect(requests[0].headers.get('authorization')).toBe('Bearer synthetic-key')
      expect(requests[0].headers.get('x-goog-api-key')).toBe('synthetic-key')
      expect(requests[0].headers.get('x-custom')).toBe('custom-value')
    })

    it('keeps unknown banana2 on the Google SDK Imagen predict path', async () => {
      let url = ''
      const api = createNewApi({
        endpointType: 'gemini',
        baseURL: 'https://relay.example.com/v1beta',
        apiKey: 'synthetic-key',
        fetch: async (input) => {
          url = String(input)
          return url.includes(':predict')
            ? Response.json({ predictions: [{ bytesBase64Encoded: 'AQID', mimeType: 'image/png' }] })
            : Response.json({ data: [{ b64_json: 'AQID' }] })
        }
      })
      const result = await api.imageModel('banana2').doGenerate({
        prompt: 'a banana',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {}
      })
      expect(url).toBe('https://relay.example.com/v1beta/models/banana2:predict')
      expect(result.images).toEqual(['AQID'])
    })

    it.each(imageEndpoints)('preserves an explicit %s host on a New API provider instance', async (endpointType) => {
      const preset = readProviderRegistry('packages/provider-registry/data/providers.json').providers.find(
        (provider) => provider.id === 'new-api'
      )
      const provider = makeProvider({
        id: 'my-newapi',
        presetProviderId: 'new-api',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          ...preset?.endpointConfigs,
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            ...preset?.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
            baseUrl: 'https://relay.example.com'
          },
          [endpointType]: {
            ...preset?.endpointConfigs?.[endpointType],
            baseUrl: 'https://images.example.com/gateway/v1'
          }
        }
      })
      const config = await providerToAiSdkConfig(provider, makeModel({ endpointTypes: [endpointType] }))

      expect(config.providerId).toBe('newapi')
      expect((config.providerSettings as NewApiProviderSettings).baseURL).toBe('https://images.example.com/gateway/v1')
    })

    it('uses the provider default anthropic endpoint when the model has no endpoint types', async () => {
      const provider = makeProvider({
        id: 'my-newapi',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://api.newapi.com/v1',
            adapterFamily: 'newapi'
          },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://api.newapi.com/anthropic',
            adapterFamily: 'newapi'
          }
        }
      })
      const model = makeModel({ endpointTypes: undefined })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('newapi')
      const settings = config.providerSettings as Record<string, unknown>
      expect(settings.baseURL).toBe('https://api.newapi.com/anthropic/v1')
    })

    it('falls back to default endpoint baseURL when anthropic endpointConfig has no baseUrl', async () => {
      const provider = makeProvider({
        id: 'my-newapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://api.newapi.com/v1',
            adapterFamily: 'newapi'
          }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })

      const config = await providerToAiSdkConfig(provider, model)

      const settings = config.providerSettings as Record<string, unknown>
      expect(settings.baseURL).toBe('https://api.newapi.com/v1')
    })

    // A `/v1beta` typed for Gemini must not reach the chat route as `/v1beta/chat/completions`.
    it.each([
      ['https://api.newapi.com', 'https://api.newapi.com/v1'],
      ['https://api.newapi.com/v1', 'https://api.newapi.com/v1'],
      ['https://api.newapi.com/v1beta', 'https://api.newapi.com/v1'],
      ['https://api.newapi.com/custom#', 'https://api.newapi.com/custom']
    ])('re-derives the chat baseURL of %s as %s', async (baseUrl, expected) => {
      const provider = makeProvider({
        id: 'my-newapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl, adapterFamily: 'newapi' }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })

      const config = await providerToAiSdkConfig(provider, model)

      expect((config.providerSettings as Record<string, unknown>).baseURL).toBe(expected)
    })

    // The Anthropic SDK appends `/messages`, so the baseURL must carry `/v1` — a version-less host
    // would request `/messages` at the root, which NewAPI does not serve.
    it.each([
      ['https://api.newapi.com', 'https://api.newapi.com/v1'],
      ['https://api.newapi.com/v1', 'https://api.newapi.com/v1'],
      ['https://api.newapi.com#', 'https://api.newapi.com']
    ])('resolves the anthropic baseURL of %s to %s', async (baseUrl, expected) => {
      const provider = makeProvider({
        id: 'my-newapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.newapi.com', adapterFamily: 'newapi' },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl, adapterFamily: 'newapi' }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })

      const config = await providerToAiSdkConfig(provider, model)

      expect((config.providerSettings as Record<string, unknown>).baseURL).toBe(expected)
    })

    // One self-hosted host serves every protocol, so the `/v1` a user types belongs to the OpenAI
    // route — Gemini still needs `/v1beta` rather than inheriting it.
    it.each([
      ['https://api.newapi.com', 'https://api.newapi.com/v1beta'],
      ['https://api.newapi.com/v1', 'https://api.newapi.com/v1beta'],
      ['https://gw.example.com/newapi/v1', 'https://gw.example.com/newapi/v1beta']
    ])('resolves the gemini baseURL to /v1beta for a single host %s', async (baseUrl, expected) => {
      const provider = makeProvider({
        id: 'my-newapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl, adapterFamily: 'newapi' },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'newapi' }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT] })

      const config = await providerToAiSdkConfig(provider, model)

      expect((config.providerSettings as Record<string, unknown>).baseURL).toBe(expected)
    })

    // Every endpoint must reach the NewAPI adapter: the plain `google` / `openai` adapters read the
    // host verbatim, which is how a `/v1` host produced `/v1/…:generateContent` and `/responses`.
    it.each([
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'https://api.newapi.com/v1'],
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'https://api.newapi.com/v1'],
      [ENDPOINT_TYPE.OPENAI_RESPONSES, 'https://api.newapi.com/v1'],
      [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'https://api.newapi.com/v1beta']
    ])('routes %s through the newapi adapter with baseURL %s', async (endpointType, expected) => {
      const provider = makeProvider({
        id: 'my-newapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.newapi.com/v1', adapterFamily: 'newapi' },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'newapi' },
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'newapi' },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'newapi' }
        }
      })
      const model = makeModel({ endpointTypes: [endpointType] })

      const config = await providerToAiSdkConfig(provider, model)

      expect(config.providerId).toBe('newapi')
      expect((config.providerSettings as Record<string, unknown>).baseURL).toBe(expected)
    })
  })
})
