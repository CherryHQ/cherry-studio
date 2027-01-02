import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CustomFetchModule from '@main/ai/utils/customFetch'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'

const { authenticatedFetchMock, customFetchMock } = vi.hoisted(() => ({
  authenticatedFetchMock: vi.fn(),
  customFetchMock: vi.fn<typeof fetch>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ OAuthRuntimeService: { authenticatedFetch: authenticatedFetchMock } } as never)
})
vi.mock('@main/data/services/utils/registryDataPaths', () => ({
  resolveRegistryPaths: () => ({
    models: `${process.cwd()}/packages/provider-registry/data/models.json`,
    providers: `${process.cwd()}/packages/provider-registry/data/providers.json`,
    providerModels: `${process.cwd()}/packages/provider-registry/data/provider-models.json`
  })
}))
vi.mock('@main/ai/utils/customFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof CustomFetchModule>()),
  customFetch: customFetchMock
}))

const { resolveProviderAiSdkConfig } = await import('../config')
const { listModels } = await import('../listModels')
const { providerService } = await import('@data/services/ProviderService')

const makeOidcProvider = (baseUrl: string) =>
  makeProvider({
    id: 'openai-oidc',
    presetProviderId: 'openai-oidc',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl, adapterFamily: 'openai-compatible' }
    }
  })
const provider = makeOidcProvider('https://gateway.example.com')
const model = (endpointTypes?: (typeof ENDPOINT_TYPE)[keyof typeof ENDPOINT_TYPE][]) =>
  makeModel({ id: 'openai-oidc::auto', providerId: 'openai-oidc', apiModelId: 'auto', endpointTypes })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(providerService, 'getByProviderId').mockReturnValue(provider)
  authenticatedFetchMock.mockImplementation((_providerId, buildRequest, doFetch) => {
    const { input, init } = buildRequest({ accessToken: 'oidc-token' })
    return doFetch(input, init)
  })
})

describe('OpenAI (OIDC) requests', () => {
  it.each([undefined, ENDPOINT_TYPE.OPENAI_RESPONSES])(
    'replaces every API-key header with the access token (endpoint: %s)',
    async (endpoint) => {
      customFetchMock.mockResolvedValue(Response.json({}))
      const { config, credentialReceipt } = await resolveProviderAiSdkConfig(
        provider,
        model(endpoint ? [endpoint] : undefined)
      )
      expect(credentialReceipt).toEqual({ attribution: 'auth', method: 'oauth' })

      const settings = config.providerSettings as { apiKey: string; fetch: typeof fetch; headers: HeadersInit }
      const headers = new Headers(settings.headers)
      headers.set('authorization', `Bearer ${settings.apiKey}`)
      await settings.fetch('https://gateway.example.com/v1/x', { method: 'POST', headers, body: '{}' })

      const sent = new Headers(customFetchMock.mock.calls[0][1]?.headers)
      expect(sent.get('authorization')).toBe('Bearer oidc-token')
      expect(sent.has('x-api-key')).toBe(false)
      expect(authenticatedFetchMock.mock.calls[0][0]).toBe('openai-oidc')
    }
  )

  it('lists the models the gateway offers the signed-in user', async () => {
    customFetchMock.mockResolvedValue(Response.json({ data: [{ id: 'auto' }, { id: 'qwen4-35b-a3b' }] }))

    const { models } = await listModels(provider, undefined, { throwOnError: true })

    expect(models.map((m) => m.apiModelId)).toEqual(['auto', 'qwen4-35b-a3b'])
    const [url, init] = customFetchMock.mock.calls[0]
    expect(String(url)).toBe('https://gateway.example.com/v1/models')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer oidc-token')
  })

  it('does not send a later session token to the gateway a running request was started for', async () => {
    const { config } = await resolveProviderAiSdkConfig(provider, model())
    const settings = config.providerSettings as { fetch: typeof fetch }
    vi.mocked(providerService.getByProviderId).mockReturnValue(makeOidcProvider('https://other.example.com'))

    await expect(settings.fetch('https://gateway.example.com/v1/x', { method: 'POST' })).rejects.toThrow(
      /connection changed/
    )
    expect(customFetchMock).not.toHaveBeenCalled()
  })

  it('names the missing API host when listing models', async () => {
    await expect(listModels(makeOidcProvider(''), undefined, { throwOnError: true })).rejects.toThrow(/API host/)
    expect(customFetchMock).not.toHaveBeenCalled()
  })

  it('names the missing API host instead of sending a request', async () => {
    await expect(resolveProviderAiSdkConfig(makeOidcProvider(''), model())).rejects.toThrow(/API host/)
  })
})
