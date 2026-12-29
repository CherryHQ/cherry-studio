import type { MessageCreateParams } from '@anthropic-ai/sdk/resources'
import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { makeModel } from '@main/ai/__tests__/fixtures/model'
import { makeProvider } from '@main/ai/__tests__/fixtures/provider'
import type * as ProviderConfigModule from '@main/ai/provider/config'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  resolveApiKey: vi.fn(),
  resolveGatewayModelAddress: vi.fn(),
  actualProviderToAiSdkConfig: undefined as typeof ProviderConfigModule.providerToAiSdkConfig | undefined
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ warn: mocks.warn, info: vi.fn(), error: vi.fn() }) }
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: mocks.resolveApiKey
  }
}))

vi.mock('../../utils/models', () => ({
  resolveGatewayModelAddress: mocks.resolveGatewayModelAddress
}))

vi.mock('@main/ai/provider/config', async (importOriginal) => {
  const actual = await importOriginal<typeof ProviderConfigModule>()
  mocks.actualProviderToAiSdkConfig = actual.providerToAiSdkConfig
  return {
    ...actual,
    providerToAiSdkConfig: vi.fn((...args: Parameters<typeof actual.providerToAiSdkConfig>) =>
      actual.providerToAiSdkConfig(...args)
    )
  }
})

import { providerToAiSdkConfig } from '@main/ai/provider/config'

import { estimateAnthropicRequestTokens } from '../estimateAnthropicRequestTokens'
import { tryRemoteAnthropicCount } from '../remoteAnthropicCount'

const request = { messages: [{ role: 'user', content: 'hi' }] } as unknown as Parameters<
  typeof tryRemoteAnthropicCount
>[0]
const provider = { id: 'p' } as Provider
const model = {} as Model

const makeRelayProvider = (baseUrl: string) =>
  makeProvider({
    id: 'relay-anthropic',
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: {
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl, adapterFamily: 'anthropic' }
    }
  })

const relayModel = makeModel({
  id: 'relay-anthropic::claude-sonnet-4-5',
  providerId: 'relay-anthropic',
  endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
})

const getHeaderRecord = (headers: HeadersInit | undefined): Record<string, string> => {
  if (!headers) return {}
  if (headers instanceof Headers) return Object.fromEntries(headers.entries())
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return headers
}

const getRequestUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

beforeEach(() => {
  vi.clearAllMocks()
  const actual = mocks.actualProviderToAiSdkConfig
  if (actual) {
    vi.mocked(providerToAiSdkConfig).mockImplementation((...args) => actual(...args))
  }
  mocks.resolveApiKey.mockReturnValue({
    value: 'sk-ant-test',
    apiKeySelection: { attribution: 'unknown' }
  })
})

describe('tryRemoteAnthropicCount', () => {
  it('posts to versionless /relay/messages/count_tokens and merges headers case-insensitively', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ input_tokens: 134 }))
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: {
        baseURL: 'https://anthropic-relay.example.test/relay',
        apiKey: 'sk-default',
        fetch: fetchMock,
        headers: {
          'X-Api-Key': 'sk-override',
          'Anthropic-Version': '2024-01-01',
          'X-Relay': '1'
        }
      }
    })
    const wireTools = [{ name: 'shot', description: 'd', input_schema: { type: 'object' } }]
    const withTools = { ...request, tools: wireTools } as typeof request

    const count = await tryRemoteAnthropicCount(withTools, provider, model, 'claude-sonnet-4-5')

    expect(count).toBe(134)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(getRequestUrl(url)).toBe('https://anthropic-relay.example.test/relay/messages/count_tokens')
    expect(init?.method).toBe('POST')

    const rawHeaders = getHeaderRecord(init?.headers)
    expect(Object.keys(rawHeaders).every((key) => key === key.toLowerCase())).toBe(true)
    expect(rawHeaders).toMatchObject({
      'content-type': 'application/json',
      accept: 'application/json',
      'x-api-key': 'sk-override',
      'anthropic-version': '2024-01-01',
      'x-relay': '1'
    })
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'hi' }],
      tools: wireTools
    })
  })

  it('sends default anthropic headers when provider headers do not conflict', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ input_tokens: 42 }))
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: {
        baseURL: 'https://anthropic-relay.example.test/relay',
        apiKey: 'sk-default',
        fetch: fetchMock
      }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude-sonnet-4-5')).toBe(42)
    const [, init] = fetchMock.mock.calls[0]
    const rawHeaders = getHeaderRecord(init?.headers)
    expect(rawHeaders).toMatchObject({
      'content-type': 'application/json',
      accept: 'application/json',
      'x-api-key': 'sk-default',
      'anthropic-version': '2023-06-01'
    })
  })

  it('posts to root /messages/count_tokens for versionless root base URLs with trailing slash', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ input_tokens: 88 }))
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: {
        baseURL: 'https://anthropic-relay.example.test/',
        apiKey: 'sk-default',
        fetch: fetchMock
      }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBe(88)
    expect(getRequestUrl(fetchMock.mock.calls[0][0])).toBe('https://anthropic-relay.example.test/messages/count_tokens')
  })

  it.each([
    ['https://api.x/v1', 'https://api.x/v1/messages/count_tokens'],
    ['https://api.x/v1/', 'https://api.x/v1/messages/count_tokens']
  ])('keeps standard /v1 base %s targeting %s and reuses settings.fetch', async (baseURL, expectedUrl) => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ input_tokens: 999 }))
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: { baseURL, apiKey: 'k', fetch: fetchMock }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBe(999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getRequestUrl(fetchMock.mock.calls[0][0])).toBe(expectedUrl)
  })

  it('preserves non-/v1 version prefixes such as /v2', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ input_tokens: 77 }))
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: {
        baseURL: 'https://anthropic-relay.example.test/v2',
        apiKey: 'k',
        fetch: fetchMock
      }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBe(77)
    expect(getRequestUrl(fetchMock.mock.calls[0][0])).toBe(
      'https://anthropic-relay.example.test/v2/messages/count_tokens'
    )
  })

  it('logs a warning with status detail and returns undefined on HTTP 404', async () => {
    const errorBody = JSON.stringify({ error: { type: 'not_found_error', message: 'Not found' } })
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(errorBody, { status: 404, statusText: 'Not Found' }))
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: {
        baseURL: 'https://api.x/v1',
        apiKey: 'k',
        fetch: fetchMock
      }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBeUndefined()
    expect(mocks.warn).toHaveBeenCalledTimes(1)
    const [message, err] = mocks.warn.mock.calls[0]
    expect(message).toBe('remote count_tokens failed, falling back to local estimate')
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('404')
    expect((err as Error).message).toContain('not_found_error')
  })

  it('truncates oversized HTTP error bodies in warning logs', async () => {
    const hugeBody = '<html>' + 'x'.repeat(1_000) + '</html>'
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(hugeBody, { status: 404, statusText: 'Not Found' }))
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: {
        baseURL: 'https://api.x/v1',
        apiKey: 'k',
        fetch: fetchMock
      }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBeUndefined()
    const [, err] = mocks.warn.mock.calls[0]
    expect(err).toBeInstanceOf(Error)
    const message = (err as Error).message
    expect(message).toContain('404')
    expect(message.endsWith('…')).toBe(true)
    expect(message.length).toBeLessThan(530)
  })

  it('propagates caller AbortSignal to fetch', async () => {
    let capturedSignal: AbortSignal | null | undefined
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async (_url, init) => {
      capturedSignal = init?.signal
      return Response.json({ input_tokens: 12 })
    })
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: { baseURL: 'https://api.x/v1', apiKey: 'k', fetch: fetchMock }
    })
    const controller = new AbortController()

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude', controller.signal)).toBe(12)
    expect(capturedSignal?.aborted).toBe(false)
    controller.abort()
    expect(capturedSignal?.aborted).toBe(true)
  })

  it.each([
    ['missing both', {}],
    ['blank baseURL', { baseURL: '   ', apiKey: 'k' }],
    ['missing apiKey', { baseURL: 'https://api.x/v1' }]
  ])('returns undefined without calling fetch when credentials are incomplete (%s)', async (_label, settings) => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: { ...settings, fetch: fetchMock }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('logs a warning and returns undefined when fetch throws', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(new Error('boom'))
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: { baseURL: 'https://api.x/v1', apiKey: 'k', fetch: fetchMock }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBeUndefined()
    expect(mocks.warn).toHaveBeenCalledWith(
      'remote count_tokens failed, falling back to local estimate',
      expect.objectContaining({ message: 'boom' })
    )
  })

  it.each([
    ['negative', { input_tokens: -1 }],
    ['NaN', { input_tokens: Number.NaN }],
    ['null', { input_tokens: null }],
    ['missing', {}],
    ['string', { input_tokens: '134' }]
  ])('returns undefined for invalid input_tokens payload (%s)', async (_label, payload) => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce({
      ok: true,
      json: async () => payload
    } as Response)
    vi.mocked(providerToAiSdkConfig).mockResolvedValueOnce({
      providerId: 'anthropic',
      endpoint: '',
      providerSettings: { baseURL: 'https://api.x/v1', apiKey: 'k', fetch: fetchMock }
    })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBeUndefined()
  })
})

describe('estimateAnthropicRequestTokens remote count seam', () => {
  const gatewayBody = {
    model: 'relay-anthropic:claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'hello world' }]
  } as unknown as MessageCreateParams

  const resolveRelay = (baseUrl: string) => {
    mocks.resolveGatewayModelAddress.mockReturnValue({
      providerId: 'relay-anthropic',
      apiModelId: 'claude-sonnet-4-5',
      uniqueModelId: 'relay-anthropic::claude-sonnet-4-5',
      provider: makeRelayProvider(baseUrl),
      model: relayModel
    })
  }

  it('uses authoritative count from /relay/messages/count_tokens for versionless /relay# provider', async () => {
    resolveRelay('https://anthropic-relay.example.test/relay#')
    vi.mocked(net.fetch).mockImplementation(async (input) => {
      if (getRequestUrl(input) === 'https://anthropic-relay.example.test/relay/messages/count_tokens') {
        return Response.json({ input_tokens: 134 })
      }
      return new Response(JSON.stringify({ error: { message: 'Not found', type: 'not_found_error' } }), {
        status: 404,
        statusText: 'Not Found'
      })
    })

    const count = await estimateAnthropicRequestTokens(gatewayBody)

    expect(count).toBe(134)
    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(getRequestUrl(vi.mocked(net.fetch).mock.calls[0][0])).toBe(
      'https://anthropic-relay.example.test/relay/messages/count_tokens'
    )
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it('uses authoritative count from /messages/count_tokens for versionless root # provider', async () => {
    resolveRelay('https://anthropic-relay.example.test#')
    vi.mocked(net.fetch).mockImplementation(async (input) => {
      if (getRequestUrl(input) === 'https://anthropic-relay.example.test/messages/count_tokens') {
        return Response.json({ input_tokens: 88 })
      }
      return new Response(JSON.stringify({ error: { message: 'Not found', type: 'not_found_error' } }), {
        status: 404,
        statusText: 'Not Found'
      })
    })

    const count = await estimateAnthropicRequestTokens(gatewayBody)

    expect(count).toBe(88)
    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(getRequestUrl(vi.mocked(net.fetch).mock.calls[0][0])).toBe(
      'https://anthropic-relay.example.test/messages/count_tokens'
    )
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it('keeps standard /v1 counting via /relay/v1/messages/count_tokens when trailing # is absent', async () => {
    resolveRelay('https://anthropic-relay.example.test/relay')
    vi.mocked(net.fetch).mockImplementation(async (input) => {
      if (getRequestUrl(input) === 'https://anthropic-relay.example.test/relay/v1/messages/count_tokens') {
        return Response.json({ input_tokens: 134 })
      }
      return new Response(JSON.stringify({ error: { message: 'Not found', type: 'not_found_error' } }), {
        status: 404,
        statusText: 'Not Found'
      })
    })

    const count = await estimateAnthropicRequestTokens(gatewayBody)

    expect(count).toBe(134)
    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(getRequestUrl(vi.mocked(net.fetch).mock.calls[0][0])).toBe(
      'https://anthropic-relay.example.test/relay/v1/messages/count_tokens'
    )
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it('falls back to a local estimate and logs a warning when upstream returns 404', async () => {
    resolveRelay('https://anthropic-relay.example.test/relay')
    vi.mocked(net.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'Not found', type: 'not_found_error' } }), {
        status: 404,
        statusText: 'Not Found'
      })
    )

    const count = await estimateAnthropicRequestTokens(gatewayBody)

    expect(Number.isInteger(count)).toBe(true)
    expect(count).toBeGreaterThan(0)
    expect(count).not.toBe(134)
    expect(mocks.warn).toHaveBeenCalledTimes(1)
    const [message, err] = mocks.warn.mock.calls[0]
    expect(message).toBe('remote count_tokens failed, falling back to local estimate')
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('404')
  })
})
