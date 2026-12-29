import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CustomFetchModule from '@main/ai/utils/customFetch'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeProvider } from '../../__tests__/fixtures/provider'

const { authenticatedFetchMock, customFetchMock } = vi.hoisted(() => ({
  authenticatedFetchMock: vi.fn(),
  customFetchMock: vi.fn<typeof fetch>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ OAuthRuntimeService: { authenticatedFetch: authenticatedFetchMock } } as never)
})

// Use bundled registry data rather than the application mock's /mock paths.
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

const { listModels } = await import('../listModels')

const provider = makeProvider({
  id: 'openai-codex',
  presetProviderId: 'openai-codex',
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
  endpointConfigs: {
    [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://chatgpt.com/backend-api/codex' }
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  authenticatedFetchMock.mockImplementation((_providerId, buildRequest, doFetch) => {
    const { input, init } = buildRequest({ accessToken: 'tok', accountId: 'acct-1' })
    return doFetch(input, init)
  })
})

describe('listModels for OpenAI Codex', () => {
  it('lists what the backend offers the account, without its internal models', async () => {
    customFetchMock.mockResolvedValue(
      Response.json({
        models: [
          { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', context_window: 272000 },
          { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'hide', context_window: 272000 },
          { slug: 'gpt-99-nova', display_name: 'GPT-99 Nova', visibility: 'list', context_window: 400000 },
          { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', context_window: 272000 }
        ]
      })
    )

    const { models } = await listModels(provider, undefined, { throwOnError: true })

    expect(models.map(({ apiModelId, name, contextWindow }) => ({ apiModelId, name, contextWindow }))).toEqual([
      // A raw id as the name lets the registry name replace it during enrichment.
      { apiModelId: 'gpt-6.3-astra', name: 'gpt-6.3-astra', contextWindow: 272000 },
      { apiModelId: 'gpt-5.6-sol', name: 'gpt-5.6-sol', contextWindow: 272000 },
      { apiModelId: 'gpt-99-nova', name: 'GPT-99 Nova', contextWindow: 400000 }
    ])
  })

  it('asks for the list with the signed-in account and the latest Codex release, as chat requests then do', async () => {
    vi.mocked(net.fetch).mockResolvedValue(Response.json({ version: '99.1.0' }))
    customFetchMock.mockResolvedValue(Response.json({ models: [] }))

    await listModels(provider, undefined, { throwOnError: true })

    const [input, init] = customFetchMock.mock.calls[0]
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    expect(url.origin + url.pathname).toBe('https://chatgpt.com/backend-api/codex/models')
    expect(url.searchParams.get('client_version')).toBe('99.1.0')
    expect(headers.get('version')).toBe('99.1.0')
    expect(headers.get('authorization')).toBe('Bearer tok')
    expect(headers.get('chatgpt-account-id')).toBe('acct-1')
  })
})
