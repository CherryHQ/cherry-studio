import type * as NodeFs from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WebSearchProvider } from '@shared/data/preference/preferenceTypes'
import type { WebSearchExecutionConfig } from '@shared/data/types/webSearch'

const mocks = vi.hoisted(() => ({
  extractReadableMarkdown: vi.fn(),
  fetch: vi.fn(),
  fetchPageHtml: vi.fn(),
  loggerWarn: vi.fn(),
  isInChina: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mocks.loggerWarn,
      error: vi.fn()
    })
  }
}))

vi.mock('electron', () => ({
  net: {
    fetch: mocks.fetch
  }
}))

vi.mock('@main/utils/remoteFetch', () => ({
  fetchRemoteBytesWithUrl: async (url: string, init?: RequestInit) => ({
    body: Buffer.from(await mocks.fetchPageHtml(url, init)),
    headers: { 'content-type': 'text/html; charset=utf-8' },
    url
  })
}))

vi.mock('@main/services/readableContent', () => ({
  readableContentService: { extractReadableMarkdown: mocks.extractReadableMarkdown }
}))

vi.mock('@main/services/RegionService', () => ({
  regionService: { isInChina: mocks.isInChina }
}))

import { ApiKeyRotationState } from '../../utils/provider'
import { BochaProvider } from '../api/BochaProvider'
import { Crawl4AIProvider } from '../api/Crawl4AIProvider'
import { DeepSeekProvider } from '../api/DeepSeekProvider'
import { DesearchProvider } from '../api/DesearchProvider'
import { DuckduckgoProvider } from '../api/DuckduckgoProvider'
import { ExaProvider } from '../api/ExaProvider'
import { FetchProvider } from '../api/FetchProvider'
import { FirecrawlProvider } from '../api/FirecrawlProvider'
import { JinaProvider } from '../api/JinaProvider'
import { OlostepProvider } from '../api/OlostepProvider'
import { ParallelProvider } from '../api/ParallelProvider'
import { QueritProvider } from '../api/QueritProvider'
import { SearxngProvider } from '../api/SearxngProvider'
import { SerpKiteProvider } from '../api/SerpKiteProvider'
import { SerplyProvider } from '../api/SerplyProvider'
import { TavilyProvider } from '../api/TavilyProvider'
import { YuanbaoProvider } from '../api/YuanbaoProvider'
import { ZhipuProvider } from '../api/ZhipuProvider'
import { createWebSearchProvider } from '../factory'
import { ExaMcpProvider } from '../mcp/ExaMcpProvider'

const { readFileSync } = await vi.importActual<typeof NodeFs>('node:fs')
const fetchMock = mocks.fetch
const fetchPageHtmlMock = mocks.fetchPageHtml

const runtimeConfig: WebSearchExecutionConfig = {
  maxResults: 4,
  excludeDomains: ['*://*.example.com/*'],
  compression: {
    method: 'none',
    cutoffLimit: 2000
  }
}

function createProvider(overrides: Partial<WebSearchProvider> & { apiHost?: string }): WebSearchProvider {
  const { apiHost, capabilities, ...restOverrides } = overrides
  const id = overrides.id ?? 'tavily'
  const resolvedApiHost = apiHost ?? 'https://api.example.com'
  const resolvedCapabilities =
    capabilities ??
    (id === 'fetch'
      ? [{ feature: 'fetchUrls' as const }]
      : id === 'jina'
        ? [
            { feature: 'searchKeywords' as const, apiHost: 'https://s.jina.ai' },
            { feature: 'fetchUrls' as const, apiHost: resolvedApiHost }
          ]
        : [{ feature: 'searchKeywords' as const, apiHost: resolvedApiHost }])

  return {
    id: 'tavily',
    name: 'Provider',
    type: 'api',
    apiKeys: ['test-key'],
    capabilities: resolvedCapabilities,
    engines: [],
    basicAuthUsername: '',
    basicAuthPassword: '',
    ...restOverrides
  }
}

type ProviderConstructor<TProvider> = new (
  provider: WebSearchProvider,
  apiKeyRotationState: ApiKeyRotationState
) => TProvider

function createProviderDriver<TProvider>(
  Provider: ProviderConstructor<TProvider>,
  provider: WebSearchProvider
): TProvider {
  return new Provider(provider, new ApiKeyRotationState())
}

function loadFixtureText(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
}

function loadFixtureJson<T>(name: string): T {
  return JSON.parse(loadFixtureText(name)) as T
}

function createJsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json'
    }
  })
}

function createTextResponse(body: string, contentType: string, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'content-type': contentType
    }
  })
}

function serializeRequestBody(body: RequestInit['body']) {
  if (!body) {
    return null
  }

  if (typeof body === 'string') {
    try {
      return JSON.parse(body)
    } catch {
      return body
    }
  }

  return String(body)
}

function toRequestSnapshot(call: [string, RequestInit | undefined]) {
  const [url, init] = call

  return {
    url,
    method: init?.method ?? 'GET',
    headers: Object.fromEntries(
      [...new Headers(init?.headers).entries()]
        .filter(([name]) => !['http-referer', 'x-title', 'user-agent'].includes(name))
        .sort(([left], [right]) => left.localeCompare(right))
    ),
    body: serializeRequestBody(init?.body)
  }
}

describe('main web search API providers', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    mocks.extractReadableMarkdown.mockReset()
    mocks.extractReadableMarkdown.mockImplementation(async (html: string) =>
      html.includes('<div></div>')
        ? { title: '', content: '' }
        : { title: 'Resolved Page Title', content: 'Resolved content from the target page.' }
    )
    fetchMock.mockReset()
    fetchPageHtmlMock.mockReset()
    mocks.loggerWarn.mockReset()
    mocks.isInChina.mockReset()
    mocks.isInChina.mockResolvedValue(false)
  })

  it('runs Yuanbao through the desktop factory with key rotation and caller cancellation', async () => {
    fetchMock.mockImplementation(async () => createJsonResponse({ Response: { Pages: [] } }))
    const { createWebSearchProvider } = await import('../factory')
    const provider = createWebSearchProvider(
      createProvider({
        id: 'yuanbao',
        apiKeys: ['first-key', 'second-key'],
        apiHost: 'https://api.wsa.cloud.tencent.com'
      }),
      new ApiKeyRotationState()
    )
    const controller = new AbortController()
    expect(await provider.searchKeywords!('hello', runtimeConfig, { signal: controller.signal })).toMatchObject({
      providerId: 'yuanbao',
      capability: 'searchKeywords',
      inputs: ['hello'],
      results: []
    })
    await provider.searchKeywords!('hello', runtimeConfig)
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('authorization')).toBe('Bearer first-key')
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get('authorization')).toBe('Bearer second-key')
    controller.abort()
    await expect(provider.searchKeywords!('hello', runtimeConfig, { signal: controller.signal })).rejects.toMatchObject(
      { name: 'AbortError' }
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('maps only complete domain blacklist rules into Yuanbao Site without changing local rules', async () => {
    fetchMock.mockResolvedValue(createJsonResponse({ Response: { Pages: [] } }))
    const provider = createProviderDriver(YuanbaoProvider, createProvider({ id: 'yuanbao' }))
    const excludeDomains = [
      '*://*.QQ.com/*',
      '*://*.qq.com/*',
      '*://*.sohu.com/*',
      'https://*.https-only.example/*',
      '*://exact.example/*',
      '*://*.path.example/news/*',
      '/regex.example/',
      '<all_urls>',
      '*://*/*'
    ]
    const config = { ...runtimeConfig, maxResults: 23, excludeDomains }
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const original = structuredClone(config)
    await provider.searchKeywords('hello', config)
    expect(serializeRequestBody(fetchMock.mock.calls[0][1].body)).toEqual({
      Query: 'hello',
      Cnt: 30,
      Site: 'exclude:qq.com|sohu.com'
    })
    expect(config).toEqual(original)
  })

  it('maps blacklist rules to bare domains for Bocha and Querit site exclusion', async () => {
    const excludeDomains = ['*://*.qq.com/*', '*://exact.example/*', '/regex\\.example/']
    const config = { ...runtimeConfig, excludeDomains }

    fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('bocha-response.json')))
    await createProviderDriver(
      BochaProvider,
      createProvider({ id: 'bocha', apiKeys: ['bocha-key'], apiHost: 'https://api.bochaai.com' })
    ).searchKeywords('hello', config)
    expect(serializeRequestBody(fetchMock.mock.calls[0][1].body)).toMatchObject({ exclude: 'qq.com' })

    fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('querit-response.json')))
    await createProviderDriver(
      QueritProvider,
      createProvider({ id: 'querit', apiKeys: ['querit-key'], apiHost: 'https://api.querit.ai' })
    ).searchKeywords('hello', config)
    expect(serializeRequestBody(fetchMock.mock.calls[1][1].body)).toMatchObject({
      filters: { sites: { exclude: ['qq.com'] } }
    })
  })

  it.each(['Cnt is not supported in lite version', '极速版不支持参数Cnt'])(
    'retries once without Cnt using the same key and Site for %s',
    async (message) => {
      fetchMock
        .mockResolvedValueOnce(
          createJsonResponse({ Response: { Error: { Code: 'InvalidParameter', Message: message } } })
        )
        .mockImplementation(async () =>
          createJsonResponse({
            Response: { Pages: [JSON.stringify({ title: 'Result', url: 'https://example.com', passage: 'Summary' })] }
          })
        )
      const provider = createProviderDriver(
        YuanbaoProvider,
        createProvider({ id: 'yuanbao', apiKeys: ['first', 'second'] })
      )
      const config = { ...runtimeConfig, excludeDomains: ['*://*.qq.com/*'] }
      const result = await provider.searchKeywords('hello', config)
      expect(result.results).toEqual([
        { title: 'Result', url: 'https://example.com', content: 'Summary', sourceInput: 'hello' }
      ])
      expect(fetchMock.mock.calls.slice(0, 2).map((call) => serializeRequestBody(call[1].body))).toEqual([
        { Query: 'hello', Cnt: 10, Site: 'exclude:qq.com' },
        { Query: 'hello', Site: 'exclude:qq.com' }
      ])
      expect(fetchMock.mock.calls.slice(0, 2).map((call) => new Headers(call[1].headers).get('authorization'))).toEqual(
        ['Bearer first', 'Bearer first']
      )
      await provider.searchKeywords('next', config)
      expect(new Headers(fetchMock.mock.calls[2][1].headers).get('authorization')).toBe('Bearer second')
      expect(serializeRequestBody(fetchMock.mock.calls[2][1].body)).toMatchObject({ Cnt: 10 })
    }
  )

  it.each([
    ['InvalidParameter', 'Cnt must be one of 10, 20, 30, 40, 50'],
    ['InvalidParameter', 'Site is not supported'],
    ['InvalidParameter', 'Cnt is valid but Site is not supported'],
    ['UnauthorizedOperation', 'Cnt is not supported'],
    ['RequestLimitExceeded', 'Too many requests']
  ])('does not retry unrelated errors: %s %s', async (code, message) => {
    fetchMock.mockResolvedValue(createJsonResponse({ Response: { Error: { Code: code, Message: message } } }))
    const provider = createProviderDriver(YuanbaoProvider, createProvider({ id: 'yuanbao' }))
    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toMatchObject({ providerCode: code })
    expect(fetchMock.mock.calls).toHaveLength(1)
  })

  it('propagates the second failure without retrying again', async () => {
    fetchMock.mockImplementation(async () =>
      createJsonResponse({
        Response: {
          Error: { Code: 'InvalidParameter', Message: 'Cnt is not supported' },
          RequestId: 'req-second'
        }
      })
    )
    const provider = createProviderDriver(YuanbaoProvider, createProvider({ id: 'yuanbao' }))
    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toMatchObject({
      providerCode: 'InvalidParameter',
      requestId: 'req-second'
    })
    expect(fetchMock.mock.calls).toHaveLength(2)
  })

  it('does not retry after cancellation while receiving a Cnt rejection', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementationOnce(async () => {
      controller.abort()
      return createJsonResponse({ Response: { Error: { Code: 'InvalidParameter', Message: 'Cnt is not supported' } } })
    })
    const provider = createProviderDriver(YuanbaoProvider, createProvider({ id: 'yuanbao' }))
    await expect(provider.searchKeywords('hello', runtimeConfig, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(fetchMock.mock.calls).toHaveLength(1)
  })

  it('matches Exa request and normalized response snapshots from fixtures', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('exa-response.json')))

    const provider = createProviderDriver(
      ExaProvider,
      createProvider({
        id: 'exa',
        name: 'Exa',
        apiKeys: ['exa-key'],
        apiHost: 'https://api.exa.ai'
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect({
      request: toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "request": {
          "body": {
            "contents": {
              "text": true,
            },
            "numResults": 4,
            "query": "hello",
          },
          "headers": {
            "content-type": "application/json",
            "x-api-key": "exa-key",
          },
          "method": "POST",
          "url": "https://api.exa.ai/search",
        },
        "result": {
          "capability": "searchKeywords",
          "inputs": [
            "hello",
          ],
          "providerId": "exa",
          "query": "hello",
          "results": [
            {
              "content": "Exa Content",
              "sourceInput": "hello",
              "title": "Exa Title",
              "url": "https://exa.example/result",
            },
          ],
        },
      }
    `)
  })

  it('sends an Exa Contents request and normalizes the fetched page', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('exa-contents-response.json')))

    const provider = createProviderDriver(
      ExaProvider,
      createProvider({
        id: 'exa',
        name: 'Exa',
        apiKeys: ['exa-key'],
        capabilities: [
          { feature: 'searchKeywords', apiHost: 'https://api.exa.ai' },
          { feature: 'fetchUrls', apiHost: 'https://api.exa.ai' }
        ]
      })
    )

    const result = await provider.fetchUrls('https://exa.example/article', runtimeConfig)
    const request = toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])

    expect(request.url).toBe('https://api.exa.ai/contents')
    expect(request.method).toBe('POST')
    expect(request.headers['x-api-key']).toBe('exa-key')
    expect(request.body).toEqual({ urls: ['https://exa.example/article'], text: true })
    expect(result).toEqual({
      query: 'https://exa.example/article',
      providerId: 'exa',
      capability: 'fetchUrls',
      inputs: ['https://exa.example/article'],
      results: [
        {
          title: 'Exa Article',
          content: 'Exa crawled article body.',
          url: 'https://exa.example/article',
          sourceInput: 'https://exa.example/article'
        }
      ]
    })
  })

  it('matches Tavily request and normalized response snapshots from fixtures', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('tavily-response.json')))

    const provider = createProviderDriver(
      TavilyProvider,
      createProvider({
        id: 'tavily',
        name: 'Tavily',
        apiKeys: ['tavily-key'],
        apiHost: 'https://api.tavily.com'
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect({
      request: toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "request": {
          "body": {
            "max_results": 4,
            "query": "hello",
          },
          "headers": {
            "authorization": "Bearer tavily-key",
            "content-type": "application/json",
          },
          "method": "POST",
          "url": "https://api.tavily.com/search",
        },
        "result": {
          "capability": "searchKeywords",
          "inputs": [
            "hello",
          ],
          "providerId": "tavily",
          "query": "hello",
          "results": [
            {
              "content": "Tavily Content",
              "sourceInput": "hello",
              "title": "Tavily Title",
              "url": "https://tavily.example/result",
            },
          ],
        },
      }
    `)
  })

  it('matches the Parallel GA search request and normalizes fixture excerpts', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('parallel-response.json')))

    const provider = createProviderDriver(
      ParallelProvider,
      createProvider({
        id: 'parallel',
        name: 'Parallel',
        apiKeys: ['parallel-key'],
        apiHost: 'https://api.parallel.ai'
      })
    )

    const abortController = new AbortController()
    const result = await provider.searchKeywords('latest web research', runtimeConfig, {
      signal: abortController.signal
    })

    expect(fetchMock.mock.lastCall?.[1]?.signal).toBe(abortController.signal)
    expect(toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])).toEqual({
      body: {
        advanced_settings: { max_results: 4 },
        objective: 'latest web research',
        search_queries: ['latest web research']
      },
      headers: {
        'content-type': 'application/json',

        'x-api-key': 'parallel-key'
      },
      method: 'POST',
      url: 'https://api.parallel.ai/v1/search'
    })
    expect(result).toEqual({
      capability: 'searchKeywords',
      inputs: ['latest web research'],
      providerId: 'parallel',
      query: 'latest web research',
      results: [
        {
          content: 'First excerpt.\n\nSecond excerpt.',
          sourceInput: 'latest web research',
          title: 'Parallel Title',
          url: 'https://parallel.example/result'
        }
      ]
    })
  })

  it('supports a custom Parallel API host without forwarding Cherry blacklist match patterns', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('parallel-response.json')))

    const provider = createProviderDriver(
      ParallelProvider,
      createProvider({
        id: 'parallel',
        name: 'Parallel',
        apiKeys: ['parallel-key'],
        apiHost: 'https://parallel-proxy.example'
      })
    )

    await provider.searchKeywords('hello', {
      ...runtimeConfig,
      excludeDomains: ['*://*.example.com/*', '/blocked\\.example/']
    })

    const request = toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])

    expect(request.url).toBe('https://parallel-proxy.example/v1/search')
    expect(request.body).toEqual({
      advanced_settings: { max_results: 4 },
      objective: 'hello',
      search_queries: ['hello']
    })
  })

  it('sends Serply search parameters and normalizes fixture results', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('serply-response.json')))

    const provider = createProviderDriver(
      SerplyProvider,
      createProvider({
        id: 'serply',
        name: 'Serply',
        apiKeys: ['serply-key'],
        apiHost: 'https://api.serply.io'
      })
    )

    const abortController = new AbortController()
    const result = await provider.searchKeywords('latest web research', runtimeConfig, {
      signal: abortController.signal
    })

    expect(fetchMock.mock.lastCall?.[1]?.signal).toBe(abortController.signal)
    expect(toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])).toEqual({
      body: null,
      headers: {
        accept: 'application/json',
        'x-api-key': 'serply-key'
      },
      method: 'GET',
      url: 'https://api.serply.io/v1/search/?q=latest+web+research&num=4'
    })
    expect(result).toEqual({
      capability: 'searchKeywords',
      inputs: ['latest web research'],
      providerId: 'serply',
      query: 'latest web research',
      results: [
        {
          content: 'Serply Description',
          sourceInput: 'latest web research',
          title: 'Serply Title',
          url: 'https://serply.example/result'
        }
      ]
    })
  })

  it('uses the saved SerpApi engine and selected API key in a desktop search', async () => {
    fetchMock.mockResolvedValue(createJsonResponse({ organic_results: [{ link: 'https://example.com/result' }] }))
    const provider = createWebSearchProvider(
      createProvider({
        id: 'serpapi',
        apiKeys: ['test-key'],
        capabilities: [{ feature: 'searchKeywords', requiresApiKey: true, requiresApiHost: false }],
        engines: ['bing']
      }),
      new ApiKeyRotationState()
    )

    const response = await provider.searchKeywords!('web search', runtimeConfig)

    const url = new URL(fetchMock.mock.calls[0][0])
    expect(`${url.origin}${url.pathname}`).toBe('https://serpapi.com/search')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ engine: 'bing', api_key: 'test-key' })
    expect(response.results).toMatchObject([{ url: 'https://example.com/result', sourceInput: 'web search' }])
  })

  it('matches the SerpKite search request and normalizes fixture results', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('serpkite-response.json')))

    const provider = createProviderDriver(
      SerpKiteProvider,
      createProvider({
        id: 'serpkite',
        name: 'SerpKite',
        apiKeys: ['serpkite-key'],
        apiHost: 'https://api.serpkite.com'
      })
    )

    const abortController = new AbortController()
    const result = await provider.searchKeywords('latest web research', runtimeConfig, {
      signal: abortController.signal
    })

    expect(fetchMock.mock.lastCall?.[1]?.signal).toBe(abortController.signal)
    expect(toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])).toEqual({
      body: null,
      headers: {
        accept: 'application/json',
        authorization: 'Bearer serpkite-key'
      },
      method: 'GET',
      url: 'https://api.serpkite.com/v1/search?q=latest+web+research&num=4'
    })
    expect(result).toEqual({
      capability: 'searchKeywords',
      inputs: ['latest web research'],
      providerId: 'serpkite',
      query: 'latest web research',
      results: [
        {
          content: 'SerpKite Snippet',
          sourceInput: 'latest web research',
          title: 'SerpKite Title',
          url: 'https://serpkite.example/result'
        }
      ]
    })
  })

  it('matches the Olostep search request and normalizes fixture links', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('olostep-search-response.json')))

    const provider = createProviderDriver(
      OlostepProvider,
      createProvider({
        id: 'olostep',
        name: 'Olostep',
        apiKeys: ['olostep-key'],
        capabilities: [
          { feature: 'searchKeywords', apiHost: 'https://api.olostep.com' },
          { feature: 'fetchUrls', apiHost: 'https://api.olostep.com' }
        ]
      })
    )

    const abortController = new AbortController()
    const result = await provider.searchKeywords('latest web research', runtimeConfig, {
      signal: abortController.signal
    })

    expect(fetchMock.mock.lastCall?.[1]?.signal).toBe(abortController.signal)
    expect(toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])).toEqual({
      body: { query: 'latest web research', limit: 4 },
      headers: {
        accept: 'application/json',
        authorization: 'Bearer olostep-key',
        'content-type': 'application/json'
      },
      method: 'POST',
      url: 'https://api.olostep.com/v1/searches'
    })
    expect(result).toEqual({
      capability: 'searchKeywords',
      inputs: ['latest web research'],
      providerId: 'olostep',
      query: 'latest web research',
      results: [
        {
          content: 'Olostep Description',
          sourceInput: 'latest web research',
          title: 'Olostep Title',
          url: 'https://olostep.example/result'
        },
        { content: '', sourceInput: 'latest web research', title: '', url: 'https://olostep.example/second' }
      ]
    })
  })

  it('matches the Olostep scrape request and uses the URL as title', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('olostep-scrape-response.json')))

    const provider = createProviderDriver(
      OlostepProvider,
      createProvider({
        id: 'olostep',
        name: 'Olostep',
        apiKeys: ['olostep-key'],
        capabilities: [
          { feature: 'searchKeywords', apiHost: 'https://api.olostep.com' },
          { feature: 'fetchUrls', apiHost: 'https://api.olostep.com' }
        ]
      })
    )

    const result = await provider.fetchUrls(' https://example.com ', runtimeConfig)

    expect(toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])).toEqual({
      body: { url_to_scrape: 'https://example.com', formats: ['markdown'] },
      headers: {
        accept: 'application/json',
        authorization: 'Bearer olostep-key',
        'content-type': 'application/json'
      },
      method: 'POST',
      url: 'https://api.olostep.com/v1/scrapes'
    })
    expect(result.results).toEqual([
      {
        content: 'Example Domain\n\nThis domain is for use in documentation examples.',
        sourceInput: 'https://example.com',
        title: 'https://example.com',
        url: 'https://example.com'
      }
    ])
  })

  it('matches the DeepSeek search request and prefers the model-facing summary', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('deepseek-search-response.json')))

    const provider = createProviderDriver(
      DeepSeekProvider,
      createProvider({
        id: 'deepseek',
        name: 'DeepSeek',
        apiKeys: ['deepseek-key'],
        capabilities: [
          { feature: 'searchKeywords', apiHost: 'https://api.deepseek.com' },
          { feature: 'fetchUrls', apiHost: 'https://api.deepseek.com' }
        ]
      })
    )

    const result = await provider.searchKeywords('Cherry Studio', runtimeConfig)

    expect(toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])).toEqual({
      body: { query: 'Cherry Studio', count: 4 },
      headers: {
        accept: 'application/json',
        authorization: 'Bearer deepseek-key',
        'content-type': 'application/json'
      },
      method: 'POST',
      url: 'https://api.deepseek.com/v1/tools/search'
    })
    expect(result).toEqual({
      capability: 'searchKeywords',
      inputs: ['Cherry Studio'],
      providerId: 'deepseek',
      query: 'Cherry Studio',
      results: [
        {
          content: 'DeepSeek Summary',
          sourceInput: 'Cherry Studio',
          title: 'DeepSeek Result Title',
          url: 'https://example.com/deepseek-result'
        },
        {
          content: 'DeepSeek Snippet',
          sourceInput: 'Cherry Studio',
          title: 'DeepSeek Snippet Only',
          url: 'https://snippet.example/page'
        }
      ]
    })
  })

  it('matches the DeepSeek fetch request and falls back to the URL as title', async () => {
    fetchMock.mockResolvedValue(createJsonResponse({ content: 'Fetched Markdown body' }))

    const provider = createProviderDriver(
      DeepSeekProvider,
      createProvider({
        id: 'deepseek',
        name: 'DeepSeek',
        apiKeys: ['deepseek-key'],
        capabilities: [
          { feature: 'searchKeywords', apiHost: 'https://api.deepseek.com' },
          { feature: 'fetchUrls', apiHost: 'https://api.deepseek.com' }
        ]
      })
    )

    const result = await provider.fetchUrls('https://example.com/article', runtimeConfig)

    expect(toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])).toEqual({
      body: { url: 'https://example.com/article' },
      headers: {
        accept: 'application/json',
        authorization: 'Bearer deepseek-key',
        'content-type': 'application/json'
      },
      method: 'POST',
      url: 'https://api.deepseek.com/v1/tools/fetch'
    })
    expect(result.results[0]).toEqual({
      content: 'Fetched Markdown body',
      sourceInput: 'https://example.com/article',
      title: 'https://example.com/article',
      url: 'https://example.com/article'
    })
  })

  it('surfaces DeepSeek HTTP failures with the provider message', async () => {
    fetchMock.mockResolvedValue(createJsonResponse({ error: { message: 'Not Enough Credits' } }, 402))

    const provider = createProviderDriver(
      DeepSeekProvider,
      createProvider({
        id: 'deepseek',
        name: 'DeepSeek',
        apiKeys: ['deepseek-key'],
        capabilities: [{ feature: 'searchKeywords', apiHost: 'https://api.deepseek.com' }]
      })
    )

    await expect(provider.searchKeywords('Cherry Studio', runtimeConfig)).rejects.toThrow(
      /deepseek request failed: HTTP 402 Not Enough Credits/
    )
  })

  it('matches the Desearch web search request and normalizes fixture results', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('desearch-response.json')))

    const provider = createProviderDriver(
      DesearchProvider,
      createProvider({
        id: 'desearch',
        name: 'Desearch',
        apiKeys: ['desearch-key'],
        apiHost: 'https://api.desearch.ai'
      })
    )

    const result = await provider.searchKeywords('latest web research', runtimeConfig)

    expect(toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])).toEqual({
      body: null,
      headers: {
        accept: 'application/json',
        authorization: 'desearch-key'
      },
      method: 'GET',
      url: 'https://api.desearch.ai/web?query=latest%20web%20research'
    })
    expect(result.results).toEqual([
      {
        content: 'Desearch Snippet',
        sourceInput: 'latest web research',
        title: 'Desearch Title',
        url: 'https://desearch.example/result'
      },
      { content: '', sourceInput: 'latest web research', title: '', url: 'https://desearch.example/second' }
    ])
  })

  it('fetches a URL without API key or API host', async () => {
    fetchPageHtmlMock.mockResolvedValue(loadFixtureText('searxng-page.html'))

    const provider = createProviderDriver(
      FetchProvider,
      createProvider({
        id: 'fetch',
        name: 'fetch',
        apiKeys: [],
        apiHost: ''
      })
    )

    const result = await provider.fetchUrls('https://example.com/article', runtimeConfig)

    expect({
      request: toRequestSnapshot(fetchPageHtmlMock.mock.lastCall as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "request": {
          "body": null,
          "headers": {},
          "method": "GET",
          "url": "https://example.com/article",
        },
        "result": {
          "capability": "fetchUrls",
          "inputs": [
            "https://example.com/article",
          ],
          "providerId": "fetch",
          "query": "https://example.com/article",
          "results": [
            {
              "content": "Resolved content from the target page.",
              "sourceInput": "https://example.com/article",
              "title": "Resolved Page Title",
              "url": "https://example.com/article",
            },
          ],
        },
      }
    `)
  })

  it('matches Jina fetch URL request and normalized response snapshot', async () => {
    fetchMock.mockResolvedValue(
      createJsonResponse({
        code: 200,
        data: {
          title: 'Reader Title',
          content: 'Reader Content',
          url: 'https://example.com/article'
        }
      })
    )

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://r.jina.ai'
      })
    )

    const result = await provider.fetchUrls('https://example.com/article', runtimeConfig)

    expect({
      request: toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "request": {
          "body": null,
          "headers": {
            "accept": "application/json",
            "authorization": "Bearer jina-key",
            "x-retain-images": "none",
          },
          "method": "GET",
          "url": "https://r.jina.ai/https://example.com/article",
        },
        "result": {
          "capability": "fetchUrls",
          "inputs": [
            "https://example.com/article",
          ],
          "providerId": "jina",
          "query": "https://example.com/article",
          "results": [
            {
              "content": "Reader Content",
              "sourceInput": "https://example.com/article",
              "title": "Reader Title",
              "url": "https://example.com/article",
            },
          ],
        },
      }
    `)
  })

  it('fetches via Jina Reader without an Authorization header when no API key is configured', async () => {
    fetchMock.mockResolvedValue(
      createJsonResponse({
        code: 200,
        data: {
          title: 'Reader Title',
          content: 'Reader Content',
          url: 'https://example.com/article'
        }
      })
    )

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: [],
        apiHost: 'https://r.jina.ai'
      })
    )

    const result = await provider.fetchUrls('https://example.com/article', runtimeConfig)

    const [, init] = fetchMock.mock.lastCall as [string, RequestInit | undefined]
    const headers = new Headers(init?.headers)
    expect(headers.has('authorization')).toBe(false)
    expect(result.results[0]?.content).toBe('Reader Content')
  })

  it('retries a failed China Jina Reader request through the global host', async () => {
    mocks.isInChina.mockResolvedValue(true)
    fetchMock.mockResolvedValueOnce(createTextResponse('mirror unavailable', 'text/plain', 503)).mockResolvedValueOnce(
      createJsonResponse({
        code: 200,
        data: {
          title: 'Reader Title',
          content: 'Reader Content',
          url: 'https://example.com/article'
        }
      })
    )

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://r.jina.ai'
      })
    )

    const result = await provider.fetchUrls('https://example.com/article', runtimeConfig)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://r.jinaai.cn/https://example.com/article',
      'https://r.jina.ai/https://example.com/article'
    ])
    expect(result.results[0]?.content).toBe('Reader Content')
  })

  it('retries a failed global Jina Reader request through the China mirror', async () => {
    mocks.isInChina.mockResolvedValue(false)
    fetchMock.mockResolvedValueOnce(createTextResponse('global unavailable', 'text/plain', 403)).mockResolvedValueOnce(
      createJsonResponse({
        code: 200,
        data: {
          title: 'Reader Title',
          content: 'Reader Content',
          url: 'https://example.com/article'
        }
      })
    )

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://r.jina.ai'
      })
    )

    const result = await provider.fetchUrls('https://example.com/article', runtimeConfig)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://r.jina.ai/https://example.com/article',
      'https://r.jinaai.cn/https://example.com/article'
    ])
    expect(result.results[0]?.content).toBe('Reader Content')
  })

  it('retries empty China Jina Reader content through the global host', async () => {
    mocks.isInChina.mockResolvedValue(true)
    fetchMock.mockResolvedValueOnce(createJsonResponse({ code: 200, data: { content: '  ' } })).mockResolvedValueOnce(
      createJsonResponse({
        code: 200,
        data: {
          title: 'Reader Title',
          content: 'Reader Content',
          url: 'https://example.com/article'
        }
      })
    )

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://r.jina.ai'
      })
    )

    const result = await provider.fetchUrls('https://example.com/article', runtimeConfig)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://r.jinaai.cn/https://example.com/article',
      'https://r.jina.ai/https://example.com/article'
    ])
    expect(result.results[0]?.content).toBe('Reader Content')
  })

  it('falls back to the global Jina host when region detection rejects', async () => {
    mocks.isInChina.mockRejectedValue(new Error('region lookup failed'))
    fetchMock.mockResolvedValue(
      createJsonResponse({
        code: 200,
        data: {
          title: 'Reader Title',
          content: 'Reader Content',
          url: 'https://example.com/article'
        }
      })
    )

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://r.jina.ai'
      })
    )

    const result = await provider.fetchUrls('https://example.com/article', runtimeConfig)

    const [url] = fetchMock.mock.lastCall as [string, RequestInit | undefined]
    expect(url).toBe('https://r.jina.ai/https://example.com/article')
    expect(result.results[0]?.content).toBe('Reader Content')
  })

  it('keeps a custom Jina apiHost even when the user is in mainland China', async () => {
    mocks.isInChina.mockResolvedValue(true)
    fetchMock.mockResolvedValue(
      createJsonResponse({
        code: 200,
        data: {
          title: 'Reader Title',
          content: 'Reader Content',
          url: 'https://example.com/article'
        }
      })
    )

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://reader.example.com'
      })
    )

    await provider.fetchUrls('https://example.com/article', runtimeConfig)

    const [url] = fetchMock.mock.lastCall as [string, RequestInit | undefined]
    expect(url).toBe('https://reader.example.com/https://example.com/article')
  })

  it('does not retry a failed custom Jina Reader host through the global host', async () => {
    mocks.isInChina.mockResolvedValue(true)
    fetchMock.mockRejectedValue(new Error('custom reader failed'))

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://reader.example.com'
      })
    )

    await expect(provider.fetchUrls('https://example.com/article', runtimeConfig)).rejects.toMatchObject({
      kind: 'network',
      providerId: 'jina'
    })

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://reader.example.com/https://example.com/article'])
  })

  it('does not retry a caller-aborted China Jina Reader request through the global host', async () => {
    mocks.isInChina.mockResolvedValue(true)
    const abortController = new AbortController()
    const abortError = new DOMException('The operation was aborted', 'AbortError')
    fetchMock.mockImplementation(
      (_url: string, options?: RequestInit) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
        })
    )

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://r.jina.ai'
      })
    )
    const request = provider.fetchUrls('https://example.com/article', runtimeConfig, { signal: abortController.signal })

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    abortController.abort(abortError)

    await expect(request).rejects.toMatchObject({ kind: 'cancelled', name: 'AbortError', cause: abortError })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://r.jinaai.cn/https://example.com/article'])
  })

  it('throws when Jina Reader returns empty content', async () => {
    const emptyResponse = () =>
      createJsonResponse({
        code: 200,
        data: {
          title: 'Reader Title',
          content: '   ',
          text: '\n'
        }
      })
    fetchMock.mockResolvedValueOnce(emptyResponse()).mockResolvedValueOnce(emptyResponse())

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://r.jina.ai'
      })
    )

    await expect(provider.fetchUrls('https://example.com/article', runtimeConfig)).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'empty_content',
      providerId: 'jina'
    })
  })

  it('preserves Jina Reader HTTP status without exposing raw error bodies', async () => {
    fetchMock
      .mockResolvedValueOnce(createTextResponse('unauthorized reader token', 'text/plain', 401))
      .mockResolvedValueOnce(createTextResponse('unauthorized reader token', 'text/plain', 401))

    const provider = createProviderDriver(
      JinaProvider,
      createProvider({
        id: 'jina',
        name: 'Jina',
        apiKeys: ['jina-key'],
        apiHost: 'https://r.jina.ai'
      })
    )

    await expect(provider.fetchUrls('https://example.com/article', runtimeConfig)).rejects.toMatchObject({
      kind: 'http',
      status: 401,
      providerId: 'jina'
    })
  })

  it('matches Searxng search requests and parsed content snapshots from fixtures', async () => {
    fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('searxng-search-response.json')))
    fetchPageHtmlMock.mockResolvedValueOnce(loadFixtureText('searxng-page.html'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing'],
        basicAuthUsername: 'alice',
        basicAuthPassword: 'secret'
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect({
      searchRequest: toRequestSnapshot(fetchMock.mock.calls[0] as [string, RequestInit | undefined]),
      contentRequest: toRequestSnapshot(fetchPageHtmlMock.mock.calls[0] as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "contentRequest": {
          "body": null,
          "headers": {},
          "method": "GET",
          "url": "https://searx.example/result",
        },
        "result": {
          "capability": "searchKeywords",
          "inputs": [
            "hello",
          ],
          "providerId": "searxng",
          "query": "hello",
          "results": [
            {
              "content": "Resolved content from the target page.",
              "sourceInput": "hello",
              "title": "Resolved Page Title",
              "url": "https://searx.example/result",
            },
          ],
        },
        "searchRequest": {
          "body": null,
          "headers": {
            "authorization": "Basic YWxpY2U6c2VjcmV0",
          },
          "method": "GET",
          "url": "https://searx.example/search?q=hello&language=auto&format=json&engines=google%2Cbing",
        },
      }
    `)
  })

  it('matches Searxng auto-discovery requests from fixtures', async () => {
    fetchMock
      .mockResolvedValueOnce(createJsonResponse(loadFixtureJson('searxng-config-response.json')))
      .mockResolvedValueOnce(createJsonResponse(loadFixtureJson('searxng-search-response.json')))
    fetchPageHtmlMock.mockResolvedValueOnce(loadFixtureText('searxng-page.html'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: []
      })
    )

    await provider.searchKeywords('hello', runtimeConfig)

    expect({
      configRequest: toRequestSnapshot(fetchMock.mock.calls[0] as [string, RequestInit | undefined]),
      searchRequest: toRequestSnapshot(fetchMock.mock.calls[1] as [string, RequestInit | undefined])
    }).toMatchInlineSnapshot(`
      {
        "configRequest": {
          "body": null,
          "headers": {},
          "method": "GET",
          "url": "https://searx.example/config",
        },
        "searchRequest": {
          "body": null,
          "headers": {},
          "method": "GET",
          "url": "https://searx.example/search?q=hello&language=auto&format=json&engines=duckduckgo",
        },
      }
    `)
  })

  it('selects enabled Searxng engines whose categories are general only', async () => {
    fetchMock
      .mockResolvedValueOnce(
        createJsonResponse({
          engines: [
            { categories: ['general'], enabled: true, name: 'wikipedia' },
            { categories: ['images'], enabled: true, name: 'google_images' }
          ]
        })
      )
      .mockResolvedValueOnce(createJsonResponse(loadFixtureJson('searxng-search-response.json')))
    fetchPageHtmlMock.mockResolvedValueOnce(loadFixtureText('searxng-page.html'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: []
      })
    )

    await provider.searchKeywords('hello', runtimeConfig)

    expect(toRequestSnapshot(fetchMock.mock.calls[1] as [string, RequestInit | undefined]).url).toBe(
      'https://searx.example/search?q=hello&language=auto&format=json&engines=wikipedia'
    )
  })

  it('prefers enabled dual general+web Searxng engines and excludes specialized engines', async () => {
    fetchMock
      .mockResolvedValueOnce(
        createJsonResponse({
          engines: [
            { categories: ['images'], enabled: true, name: 'google_images' },
            { categories: ['general'], enabled: true, name: 'wikipedia' },
            { categories: ['science'], enabled: true, name: 'arxiv' },
            { categories: ['general', 'web'], enabled: true, name: 'duckduckgo' },
            { categories: ['general', 'web'], enabled: false, name: 'google' }
          ]
        })
      )
      .mockResolvedValueOnce(createJsonResponse(loadFixtureJson('searxng-search-response.json')))
    fetchPageHtmlMock.mockResolvedValueOnce(loadFixtureText('searxng-page.html'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: []
      })
    )

    await provider.searchKeywords('hello', runtimeConfig)

    expect(toRequestSnapshot(fetchMock.mock.calls[1] as [string, RequestInit | undefined]).url).toBe(
      'https://searx.example/search?q=hello&language=auto&format=json&engines=duckduckgo%2Cwikipedia'
    )
  })

  it('throws when Searxng config has no enabled general search engines', async () => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({
        engines: [
          { categories: ['images'], enabled: true, name: 'google_images' },
          { categories: ['science'], enabled: true, name: 'arxiv' },
          { categories: ['general'], enabled: false, name: 'google' }
        ]
      })
    )

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: []
      })
    )

    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toThrow(
      'No enabled general web search engines found in Searxng configuration'
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to the Searxng snippet when the result page yields no readable content', async () => {
    fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('searxng-search-response.json')))
    fetchPageHtmlMock.mockResolvedValueOnce('<html><body><div></div></body></html>')

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing']
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect(result).toEqual({
      query: 'hello',
      providerId: 'searxng',
      capability: 'searchKeywords',
      inputs: ['hello'],
      results: [
        {
          title: 'Searxng Title',
          content: 'Searxng Content',
          url: 'https://searx.example/result',
          sourceInput: 'hello'
        }
      ]
    })
  })

  it('falls back to the Searxng snippet when the result page cannot be fetched', async () => {
    fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('searxng-search-response.json')))
    fetchPageHtmlMock.mockRejectedValueOnce(new Error('HTTP error: 403'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing']
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect(result.results).toEqual([
      {
        title: 'Searxng Title',
        content: 'Searxng Content',
        url: 'https://searx.example/result',
        sourceInput: 'hello'
      }
    ])
  })

  it.each(['', '   '])('falls back to the Searxng snippet when the content field is %j', async (content) => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({
        query: 'hello',
        results: [
          {
            title: 'Searxng Title',
            content,
            snippet: 'Searxng Snippet',
            url: 'https://searx.example/result'
          }
        ]
      })
    )
    fetchPageHtmlMock.mockRejectedValueOnce(new Error('HTTP error: 403'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing']
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect(result.results).toEqual([
      {
        title: 'Searxng Title',
        content: 'Searxng Snippet',
        url: 'https://searx.example/result',
        sourceInput: 'hello'
      }
    ])
  })

  it('keeps fetched pages and snippet fallbacks in search-result order', async () => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({
        results: [
          { title: 'Invalid result', content: 'Invalid summary', url: 'not a url' },
          { title: 'First result', content: 'First summary', url: 'https://searx.example/first' },
          { title: 'Second result', snippet: 'Second summary', url: 'https://searx.example/second' }
        ]
      })
    )
    fetchPageHtmlMock
      .mockResolvedValueOnce(loadFixtureText('searxng-page.html'))
      .mockRejectedValueOnce(new Error('HTTP error: 403'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({ id: 'searxng', apiHost: 'https://searx.example', engines: ['google'] })
    )

    const result = await provider.searchKeywords('hello', { ...runtimeConfig, maxResults: 2 })

    expect(result.results).toEqual([
      {
        title: 'Resolved Page Title',
        content: 'Resolved content from the target page.',
        url: 'https://searx.example/first',
        sourceInput: 'hello'
      },
      {
        title: 'Second result',
        content: 'Second summary',
        url: 'https://searx.example/second',
        sourceInput: 'hello'
      }
    ])
  })

  it('drops Searxng hits with neither readable page content nor a summary', async () => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({ results: [{ url: 'https://searx.example/empty', content: '   ', snippet: '' }] })
    )
    fetchPageHtmlMock.mockResolvedValueOnce('<html><body><div></div></body></html>')

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({ id: 'searxng', apiHost: 'https://searx.example', engines: ['google'] })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect(result.results).toEqual([])
  })

  it('drops invalid Searxng citations before attempting to download pages', async () => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({
        query: 'hello',
        results: [
          {
            title: 'Invalid result',
            url: 'not a url'
          }
        ]
      })
    )

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing']
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect(result.results).toEqual([])
    expect(fetchPageHtmlMock).not.toHaveBeenCalled()
  })

  it('keeps successful Searxng content fetches when some results fail', async () => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({
        query: 'hello',
        results: [
          {
            title: 'First result',
            url: 'https://searx.example/first'
          },
          {
            title: 'Second result',
            url: 'https://searx.example/second'
          }
        ]
      })
    )
    fetchPageHtmlMock
      .mockResolvedValueOnce(loadFixtureText('searxng-page.html'))
      .mockRejectedValueOnce(new Error('HTTP error: 500'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing']
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect(result).toEqual({
      query: 'hello',
      providerId: 'searxng',
      capability: 'searchKeywords',
      inputs: ['hello'],
      results: [
        {
          title: 'Resolved Page Title',
          content: 'Resolved content from the target page.',
          url: 'https://searx.example/first',
          sourceInput: 'hello'
        }
      ]
    })
  })

  it('keeps successful Searxng content fetches when one result reports an abort-like failure without caller cancellation', async () => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({
        query: 'hello',
        results: [
          {
            title: 'First result',
            url: 'https://searx.example/first'
          },
          {
            title: 'Second result',
            url: 'https://searx.example/second'
          }
        ]
      })
    )
    const abortLikeError = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    fetchPageHtmlMock.mockResolvedValueOnce(loadFixtureText('searxng-page.html')).mockRejectedValueOnce(abortLikeError)

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing']
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect(result.results).toEqual([
      {
        title: 'Resolved Page Title',
        content: 'Resolved content from the target page.',
        url: 'https://searx.example/first',
        sourceInput: 'hello'
      }
    ])
  })

  it('throws Searxng content abort errors when the caller has cancelled the search', async () => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({
        query: 'hello',
        results: [
          {
            title: 'First result',
            url: 'https://searx.example/first'
          },
          {
            title: 'Second result',
            snippet: 'A summary must not override caller cancellation',
            url: 'https://searx.example/second'
          }
        ]
      })
    )
    const controller = new AbortController()
    const abortError = Object.assign(new Error('Search cancelled'), { name: 'AbortError' })
    fetchPageHtmlMock.mockResolvedValueOnce(loadFixtureText('searxng-page.html')).mockRejectedValueOnce(abortError)

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing']
      })
    )

    controller.abort(abortError)

    await expect(provider.searchKeywords('hello', runtimeConfig, { signal: controller.signal })).rejects.toMatchObject({
      kind: 'cancelled',
      name: 'AbortError'
    })
  })

  it('throws when every Searxng content fetch fails', async () => {
    fetchMock.mockResolvedValueOnce(
      createJsonResponse({
        query: 'hello',
        results: [
          {
            title: 'Broken result',
            url: 'https://searx.example/broken'
          }
        ]
      })
    )
    fetchPageHtmlMock.mockRejectedValueOnce(new Error('HTTP error: 500'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: ['google', 'bing']
      })
    )

    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toThrow('HTTP error: 500')
  })

  it('accepts nullable Bocha fields and normalizes content fallbacks from fixtures', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('bocha-response.json')))

    const provider = createProviderDriver(
      BochaProvider,
      createProvider({
        id: 'bocha',
        name: 'Bocha',
        apiKeys: ['bocha-key'],
        apiHost: 'https://api.bochaai.com'
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect({
      request: toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "request": {
          "body": {
            "count": 4,
            "exclude": "example.com",
            "query": "hello",
            "summary": true,
          },
          "headers": {
            "authorization": "Bearer bocha-key",
            "content-type": "application/json",
          },
          "method": "POST",
          "url": "https://api.bochaai.com/v1/web-search",
        },
        "result": {
          "capability": "searchKeywords",
          "inputs": [
            "hello",
          ],
          "providerId": "bocha",
          "query": "hello",
          "results": [
            {
              "content": "Bocha Content",
              "sourceInput": "hello",
              "title": "Bocha Title",
              "url": "https://bocha.example/result",
            },
            {
              "content": "Bocha Summary Content",
              "sourceInput": "hello",
              "title": "Bocha Summary Title",
              "url": "https://bocha.example/summary-result",
            },
            {
              "content": "Bocha Preferred Summary Content",
              "sourceInput": "hello",
              "title": "Bocha Preferred Summary Title",
              "url": "https://bocha.example/preferred-summary-result",
            },
            {
              "content": "",
              "sourceInput": "hello",
              "title": "Bocha Empty Content Title",
              "url": "https://bocha.example/empty-content-result",
            },
          ],
        },
      }
    `)
  })

  it('matches Querit request and normalized response snapshots from fixtures', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('querit-response.json')))

    const provider = createProviderDriver(
      QueritProvider,
      createProvider({
        id: 'querit',
        name: 'Querit',
        apiKeys: ['querit-key'],
        apiHost: 'https://api.querit.ai'
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect({
      request: toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "request": {
          "body": {
            "count": 4,
            "filters": {
              "sites": {
                "exclude": [
                  "example.com",
                ],
              },
            },
            "query": "hello",
          },
          "headers": {
            "authorization": "Bearer querit-key",
            "content-type": "application/json",
          },
          "method": "POST",
          "url": "https://api.querit.ai/v1/search",
        },
        "result": {
          "capability": "searchKeywords",
          "inputs": [
            "hello",
          ],
          "providerId": "querit",
          "query": "hello",
          "results": [
            {
              "content": "Querit Content",
              "sourceInput": "hello",
              "title": "Querit Title",
              "url": "https://querit.example/result",
            },
          ],
        },
      }
    `)
  })

  it('keeps usable Querit results when individual items omit optional fields', async () => {
    fetchMock.mockResolvedValue(
      createJsonResponse({
        error_code: 200,
        error_msg: '',
        query_context: { query: 'hello' },
        results: {
          result: [
            {
              title: 'Complete result',
              snippet: 'Complete content',
              url: 'https://querit.example/complete'
            },
            {
              site_name: 'Querit fallback title',
              snippet: 'Partial content',
              url: 'https://querit.example/partial'
            },
            {
              title: 'Missing URL',
              snippet: 'This item cannot be opened'
            }
          ]
        }
      })
    )

    const provider = createProviderDriver(
      QueritProvider,
      createProvider({
        id: 'querit',
        name: 'Querit',
        apiKeys: ['querit-key'],
        apiHost: 'https://api.querit.ai'
      })
    )

    await expect(provider.searchKeywords('hello', runtimeConfig)).resolves.toMatchObject({
      results: [
        {
          title: 'Complete result',
          content: 'Complete content',
          url: 'https://querit.example/complete'
        },
        {
          title: 'Querit fallback title',
          content: 'Partial content',
          url: 'https://querit.example/partial'
        }
      ]
    })
  })

  it('sends a markdown contents request and normalizes the crawled page', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('querit-contents-response.json')))

    const provider = createProviderDriver(
      QueritProvider,
      createProvider({
        id: 'querit',
        name: 'Querit',
        apiKeys: ['querit-key'],
        capabilities: [{ feature: 'fetchUrls', apiHost: 'https://api.querit.ai' }]
      })
    )

    const result = await provider.fetchUrls('https://querit.example/article', runtimeConfig)
    const request = toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined])

    expect(request.url).toBe('https://api.querit.ai/v1/contents')
    expect(request.method).toBe('POST')
    expect(request.headers.authorization).toBe('Bearer querit-key')
    expect(request.body).toEqual({
      urls: ['https://querit.example/article'],
      format: 'markdown',
      extrasMeta: true
    })
    expect(result).toEqual({
      query: 'https://querit.example/article',
      providerId: 'querit',
      capability: 'fetchUrls',
      inputs: ['https://querit.example/article'],
      results: [
        {
          title: 'Querit Article',
          content: '# Querit Article\n\nQuerit crawled markdown content.',
          url: 'https://querit.example/article',
          sourceInput: 'https://querit.example/article'
        }
      ]
    })
  })

  it.each(['https://api.querit.ai/v1', 'https://api.querit.ai/v1/'])(
    'does not duplicate the /v1 segment when the Querit API host %s already includes it',
    async (apiHost) => {
      fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('querit-contents-response.json')))
      const provider = createProviderDriver(
        QueritProvider,
        createProvider({
          id: 'querit',
          name: 'Querit',
          apiKeys: ['querit-key'],
          capabilities: [{ feature: 'fetchUrls', apiHost }]
        })
      )

      await provider.fetchUrls('https://querit.example/article', runtimeConfig)

      expect(fetchMock.mock.lastCall?.[0]).toBe('https://api.querit.ai/v1/contents')
    }
  )

  it.each([
    ['failed page with empty content', [{ id: '1', url: 'https://example.com', content: '' }]],
    ['failed crawl omitted from results', []]
  ])('preserves the Querit page failure through the real adapter: %s', async (_reason, results) => {
    fetchMock.mockResolvedValue(
      createJsonResponse({ error_code: 200, error_msg: '', results, statuses: [{ id: '1', status: 'failed' }] })
    )
    const provider = createProviderDriver(
      QueritProvider,
      createProvider({
        id: 'querit',
        name: 'Querit',
        apiKeys: ['querit-key'],
        capabilities: [{ feature: 'fetchUrls', apiHost: 'https://api.querit.ai' }]
      })
    )

    await expect(provider.fetchUrls('https://example.com', runtimeConfig)).rejects.toMatchObject({
      kind: 'provider',
      code: 'page_fetch_failed',
      message: 'Querit could not fetch page content for https://example.com',
      providerId: 'querit',
      capability: 'fetchUrls'
    })
  })

  it.each(['searchKeywords', 'fetchUrls'] as const)(
    'rejects hexadecimal Querit success codes for %s',
    async (capability) => {
      const url = 'https://querit.example/article'
      const results =
        capability === 'searchKeywords' ? { result: [{ url, snippet: 'Summary' }] } : [{ url, content: 'Body' }]
      fetchMock.mockResolvedValue(createJsonResponse({ error_code: '0xC8', results }))
      const provider = createProviderDriver(
        QueritProvider,
        createProvider({ id: 'querit', capabilities: [{ feature: capability, apiHost: 'https://api.querit.ai' }] })
      )

      await expect(
        provider[capability](capability === 'searchKeywords' ? 'hello' : url, runtimeConfig)
      ).rejects.toMatchObject({
        kind: 'invalid_response',
        code: 'schema_mismatch',
        capability
      })
    }
  )

  it('accepts Querit responses whose error_code is a numeric string', async () => {
    fetchMock.mockResolvedValue(
      createJsonResponse({
        error_code: '200',
        error_msg: '',
        results: [{ url: 'https://querit.example/article', content: 'Body' }]
      })
    )
    const provider = createProviderDriver(
      QueritProvider,
      createProvider({
        id: 'querit',
        name: 'Querit',
        apiKeys: ['querit-key'],
        capabilities: [{ feature: 'fetchUrls', apiHost: 'https://api.querit.ai' }]
      })
    )

    await expect(provider.fetchUrls('https://querit.example/article', runtimeConfig)).resolves.toMatchObject({
      results: [{ content: 'Body' }]
    })
  })

  it('rejects Querit contents responses that report an error or return no content', async () => {
    fetchMock
      .mockResolvedValueOnce(createJsonResponse({ error_code: 429, error_msg: 'Rate limit exceeded', results: [] }))
      .mockResolvedValueOnce(
        createJsonResponse({
          error_code: 200,
          error_msg: '',
          results: [{ url: 'https://querit.example/article', content: '  ' }]
        })
      )

    const provider = createProviderDriver(
      QueritProvider,
      createProvider({
        id: 'querit',
        name: 'Querit',
        apiKeys: ['querit-key'],
        capabilities: [{ feature: 'fetchUrls', apiHost: 'https://api.querit.ai' }]
      })
    )

    await expect(provider.fetchUrls('https://querit.example/article', runtimeConfig)).rejects.toMatchObject({
      kind: 'provider',
      providerCode: '429',
      message: 'Rate limit exceeded'
    })
    await expect(provider.fetchUrls('https://querit.example/article', runtimeConfig)).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'empty_content',
      providerId: 'querit'
    })
  })

  it('matches Zhipu request and normalized response snapshots from fixtures', async () => {
    fetchMock.mockResolvedValue(createJsonResponse(loadFixtureJson('zhipu-response.json')))

    const provider = createProviderDriver(
      ZhipuProvider,
      createProvider({
        id: 'zhipu',
        name: 'Zhipu',
        apiKeys: ['zhipu-key'],
        apiHost: 'https://open.bigmodel.cn/api/paas/v4/tools'
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect({
      request: toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "request": {
          "body": {
            "search_engine": "search_std",
            "search_intent": false,
            "search_query": "hello",
          },
          "headers": {
            "authorization": "Bearer zhipu-key",
            "content-type": "application/json",
          },
          "method": "POST",
          "url": "https://open.bigmodel.cn/api/paas/v4/tools",
        },
        "result": {
          "capability": "searchKeywords",
          "inputs": [
            "hello",
          ],
          "providerId": "zhipu",
          "query": "hello",
          "results": [
            {
              "content": "Zhipu Content",
              "sourceInput": "hello",
              "title": "Zhipu Title",
              "url": "https://zhipu.example/result",
            },
          ],
        },
      }
    `)
  })

  it('adds provider context when API response validation fails', async () => {
    fetchMock.mockResolvedValue(createJsonResponse({ results: 'invalid' }))

    const provider = createProviderDriver(
      ExaProvider,
      createProvider({
        id: 'exa',
        name: 'Exa',
        apiKeys: ['exa-key'],
        apiHost: 'https://api.exa.ai'
      })
    )

    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'schema_mismatch',
      providerId: 'exa',
      capability: 'searchKeywords'
    })
  })

  it('adds provider context when API response body is invalid JSON', async () => {
    fetchMock.mockResolvedValue(createTextResponse('{invalid-json', 'application/json'))

    const provider = createProviderDriver(
      SearxngProvider,
      createProvider({
        id: 'searxng',
        name: 'Searxng',
        apiHost: 'https://searx.example',
        engines: []
      })
    )

    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'invalid_json',
      providerId: 'searxng',
      capability: 'searchKeywords'
    })
  })

  it('omits oversized plain-text upstream bodies from structured HTTP errors', async () => {
    fetchMock.mockResolvedValue(createTextResponse('x'.repeat(600), 'text/plain', 502))

    const provider = createProviderDriver(
      ExaProvider,
      createProvider({
        id: 'exa',
        name: 'Exa',
        apiKeys: ['exa-key'],
        apiHost: 'https://api.exa.ai'
      })
    )

    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toMatchObject({
      kind: 'http',
      status: 502,
      providerId: 'exa',
      message: 'exa request failed: HTTP 502'
    })
  })

  it('matches Exa MCP request and normalized response snapshots from fixtures', async () => {
    fetchMock.mockResolvedValue(createTextResponse(loadFixtureText('exa-mcp-response.txt'), 'text/event-stream'))

    const provider = createProviderDriver(
      ExaMcpProvider,
      createProvider({
        id: 'exa-mcp',
        name: 'Exa MCP',
        type: 'mcp',
        apiHost: 'https://mcp.exa.ai/mcp'
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect({
      request: toRequestSnapshot(fetchMock.mock.lastCall as [string, RequestInit | undefined]),
      result
    }).toMatchInlineSnapshot(`
      {
        "request": {
          "body": {
            "id": 1,
            "jsonrpc": "2.0",
            "method": "tools/call",
            "params": {
              "arguments": {
                "livecrawl": "fallback",
                "numResults": 4,
                "query": "hello",
                "type": "auto",
              },
              "name": "web_search_exa",
            },
          },
          "headers": {
            "accept": "application/json, text/event-stream",
            "content-type": "application/json",
            "x-api-key": "test-key",
          },
          "method": "POST",
          "url": "https://mcp.exa.ai/mcp",
        },
        "result": {
          "capability": "searchKeywords",
          "inputs": [
            "hello",
          ],
          "providerId": "exa-mcp",
          "query": "hello",
          "results": [
            {
              "content": "Exa MCP Content",
              "sourceInput": "hello",
              "title": "Exa MCP Title",
              "url": "https://mcp.exa.ai/result",
            },
          ],
        },
      }
    `)
  })

  it('sends the Exa API key as an x-api-key header when configured', async () => {
    fetchMock.mockResolvedValue(createTextResponse(loadFixtureText('exa-mcp-response.txt'), 'text/event-stream'))

    const provider = createProviderDriver(
      ExaMcpProvider,
      createProvider({
        id: 'exa-mcp',
        name: 'Exa MCP',
        type: 'mcp',
        apiKeys: ['exa-mcp-key'],
        apiHost: 'https://mcp.exa.ai/mcp'
      })
    )

    await provider.searchKeywords('hello', runtimeConfig)

    const [, init] = fetchMock.mock.lastCall as [string, RequestInit]
    expect(new Headers(init.headers).get('x-api-key')).toBe('exa-mcp-key')
  })

  it('omits the x-api-key header when no API key is configured', async () => {
    fetchMock.mockResolvedValue(createTextResponse(loadFixtureText('exa-mcp-response.txt'), 'text/event-stream'))

    const provider = createProviderDriver(
      ExaMcpProvider,
      createProvider({
        id: 'exa-mcp',
        name: 'Exa MCP',
        type: 'mcp',
        apiKeys: [],
        apiHost: 'https://mcp.exa.ai/mcp'
      })
    )

    await provider.searchKeywords('hello', runtimeConfig)

    const [, init] = fetchMock.mock.lastCall as [string, RequestInit]
    expect(new Headers(init.headers).get('x-api-key')).toBeNull()
  })

  it.each([
    { apiHost: '', code: 'api_host_missing' },
    { apiHost: 'not-a-url', code: 'api_host_invalid' }
  ])('rejects Exa MCP API Host configuration before fetching: $code', async ({ apiHost, code }) => {
    const provider = createProviderDriver(
      ExaMcpProvider,
      createProvider({
        id: 'exa-mcp',
        name: 'Exa MCP',
        type: 'mcp',
        apiHost
      })
    )

    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toMatchObject({
      name: 'WebSearchConfigError',
      code
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('skips malformed Exa MCP SSE frames and keeps parsing later frames', async () => {
    fetchMock.mockResolvedValue(
      createTextResponse(
        [
          'data: [DONE]',
          'data: {"invalid": true}',
          'data: {"result":{"content":[{"type":"text","text":"Title: Exa MCP Title\\nURL: https://mcp.exa.ai/result\\nText: Exa MCP Content"}]}}'
        ].join('\n'),
        'text/event-stream'
      )
    )

    const provider = createProviderDriver(
      ExaMcpProvider,
      createProvider({
        id: 'exa-mcp',
        name: 'Exa MCP',
        type: 'mcp',
        apiHost: 'https://mcp.exa.ai/mcp'
      })
    )

    const result = await provider.searchKeywords('hello', runtimeConfig)

    expect(result).toEqual({
      query: 'hello',
      providerId: 'exa-mcp',
      capability: 'searchKeywords',
      inputs: ['hello'],
      results: [
        {
          title: 'Exa MCP Title',
          content: 'Exa MCP Content',
          url: 'https://mcp.exa.ai/result',
          sourceInput: 'hello'
        }
      ]
    })
  })

  it('throws when Exa MCP response is non-empty but contains no parseable payloads', async () => {
    fetchMock.mockResolvedValue(createTextResponse('data: {"invalid": true}', 'text/event-stream'))

    const provider = createProviderDriver(
      ExaMcpProvider,
      createProvider({
        id: 'exa-mcp',
        name: 'Exa MCP',
        type: 'mcp',
        apiHost: 'https://mcp.exa.ai/mcp'
      })
    )

    await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toThrow(
      'Exa MCP response parsing failed: no parseable content found'
    )
  })

  it('surfaces Exa MCP internal timeout as TimeoutError instead of AbortError', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation((_, init) => {
      const signal = init?.signal as AbortSignal | undefined

      return new Promise((_, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
          },
          { once: true }
        )
      })
    })

    const provider = createProviderDriver(
      ExaMcpProvider,
      createProvider({
        id: 'exa-mcp',
        name: 'Exa MCP',
        type: 'mcp',
        apiHost: 'https://mcp.exa.ai/mcp'
      })
    )

    const searchPromise = provider.searchKeywords('hello', runtimeConfig)
    const timeoutAssertion = expect(searchPromise).rejects.toMatchObject({
      name: 'TimeoutError',
      kind: 'timeout',
      code: 'request_timeout'
    })

    await vi.advanceTimersByTimeAsync(25000)
    await timeoutAssertion
  })

  it('normalizes missing provider titles to empty strings', async () => {
    fetchMock
      .mockResolvedValueOnce(
        createJsonResponse({
          results: [{ title: null, text: 'Exa Content', url: 'https://exa.example/result' }],
          autopromptString: 'refined query'
        })
      )
      .mockResolvedValueOnce(
        createJsonResponse({
          query: 'hello',
          request_id: 'req',
          response_time: 10,
          results: [{ content: 'Tavily Content', url: 'https://tavily.example/result' }]
        })
      )
      .mockResolvedValueOnce(
        createJsonResponse({
          search_result: [{ content: 'Zhipu Content', link: 'https://zhipu.example/result' }]
        })
      )
      .mockResolvedValueOnce(
        createTextResponse(
          'data: {"result":{"content":[{"type":"text","text":"Title: \\nURL: https://mcp.exa.ai/result\\nText: Exa MCP Content"}]}}',
          'text/event-stream'
        )
      )

    const exaProvider = createProviderDriver(
      ExaProvider,
      createProvider({
        id: 'exa',
        name: 'Exa',
        apiKeys: ['exa-key'],
        apiHost: 'https://api.exa.ai'
      })
    )
    const tavilyProvider = createProviderDriver(
      TavilyProvider,
      createProvider({
        id: 'tavily',
        name: 'Tavily',
        apiKeys: ['tavily-key'],
        apiHost: 'https://api.tavily.com'
      })
    )
    const zhipuProvider = createProviderDriver(
      ZhipuProvider,
      createProvider({
        id: 'zhipu',
        name: 'Zhipu',
        apiKeys: ['zhipu-key'],
        apiHost: 'https://open.bigmodel.cn/api/paas/v4/tools'
      })
    )
    const exaMcpProvider = createProviderDriver(
      ExaMcpProvider,
      createProvider({
        id: 'exa-mcp',
        name: 'Exa MCP',
        type: 'mcp',
        apiHost: 'https://mcp.exa.ai/mcp'
      })
    )

    const exaResult = await exaProvider.searchKeywords('hello', runtimeConfig)
    const tavilyResult = await tavilyProvider.searchKeywords('hello', runtimeConfig)
    const zhipuResult = await zhipuProvider.searchKeywords('hello', runtimeConfig)
    const exaMcpResult = await exaMcpProvider.searchKeywords('hello', runtimeConfig)

    expect(exaResult.results[0]?.title).toBe('')
    expect(tavilyResult.results[0]?.title).toBe('')
    expect(zhipuResult.results[0]?.title).toBe('')
    expect(exaMcpResult.results[0]?.title).toBe('')
  })

  describe('Crawl4AIProvider', () => {
    function crawl4ai(apiKeys: string[] = []) {
      return createProviderDriver(
        Crawl4AIProvider,
        createProvider({
          id: 'crawl4ai',
          apiKeys,
          capabilities: [{ feature: 'fetchUrls', apiHost: 'http://localhost:11235/proxy/' }]
        })
      )
    }

    it('fetches fit Markdown through a self-hosted endpoint without requiring a token', async () => {
      const url = 'https://example.org/page'
      fetchMock.mockResolvedValueOnce(createJsonResponse({ url, markdown: '  # Rendered page  ', success: true }))
      const signal = new AbortController().signal

      const result = await crawl4ai().fetchUrls(` ${url} `, runtimeConfig, { signal })

      expect(result.results).toEqual([{ title: url, content: '# Rendered page', url, sourceInput: url }])
      expect(result).toMatchObject({ capability: 'fetchUrls', providerId: 'crawl4ai', inputs: [url] })
      const [requestUrl, request] = fetchMock.mock.calls[0]
      expect(requestUrl).toBe('http://localhost:11235/proxy/md')
      expect(JSON.parse(request.body)).toEqual({ url, f: 'fit' })
      expect(request.signal).toBe(signal)
      expect(new Headers(request.headers).has('Authorization')).toBe(false)
    })

    it('uses the configured bearer token for authenticated deployments', async () => {
      fetchMock.mockResolvedValueOnce(
        createJsonResponse({
          url: 'https://example.org',
          markdown: 'Page',
          success: true
        })
      )
      await crawl4ai(['private-token']).fetchUrls('https://example.org', runtimeConfig)
      expect(new Headers(fetchMock.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer private-token')
    })

    it.each([
      { url: 'https://example.org', markdown: '', success: true },
      { url: 'https://example.org', markdown: 'Failed', success: false },
      { url: 'https://example.org', markdown: { raw_markdown: 'Wrong endpoint shape' }, success: true }
    ])('rejects unsuccessful, empty, or invalid Markdown responses: %j', async (payload) => {
      fetchMock.mockResolvedValueOnce(createJsonResponse(payload))
      await expect(crawl4ai().fetchUrls('https://example.org', runtimeConfig)).rejects.toThrow()
    })

    function crawl4aiCloud(apiKeys: string[] = ['sk_live_test']) {
      return createProviderDriver(
        Crawl4AIProvider,
        createProvider({
          id: 'crawl4ai',
          apiKeys,
          capabilities: [{ feature: 'fetchUrls', apiHost: 'https://api.crawl4ai.com' }]
        })
      )
    }

    it('fetches Markdown through the hosted Crawl4AI Cloud /scrape endpoint', async () => {
      const url = 'https://example.com'
      fetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, markdown: '  # Example Domain  ', ms: 312 }))

      const result = await crawl4aiCloud().fetchUrls(url, runtimeConfig)

      expect(result.results).toEqual([{ title: url, content: '# Example Domain', url, sourceInput: url }])
      const [requestUrl, request] = fetchMock.mock.calls[0]
      expect(requestUrl).toBe('https://api.crawl4ai.com/scrape')
      expect(JSON.parse(request.body)).toEqual({ url, format: 'md' })
      expect(new Headers(request.headers).get('Authorization')).toBe('Bearer sk_live_test')
    })

    it.each([{ ok: false }, { ok: true, markdown: '   ' }])(
      'rejects unsuccessful or empty Crawl4AI Cloud responses: %j',
      async (payload) => {
        fetchMock.mockResolvedValueOnce(createJsonResponse(payload))
        await expect(crawl4aiCloud().fetchUrls('https://example.com', runtimeConfig)).rejects.toThrow()
      }
    )

    it('reports server HTTP failures rather than producing a page result', async () => {
      fetchMock.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      await expect(crawl4ai().fetchUrls('https://example.org', runtimeConfig)).rejects.toMatchObject({
        kind: 'http',
        status: 401
      })
    })
  })

  describe('FirecrawlProvider', () => {
    it('matches Firecrawl search requests and parsed content snapshots', async () => {
      fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('firecrawl-response.json')))

      const provider = createProviderDriver(
        FirecrawlProvider,
        createProvider({
          id: 'firecrawl',
          name: 'Firecrawl',
          apiKeys: ['firecrawl-key'],
          apiHost: 'https://api.firecrawl.example'
        })
      )

      const result = await provider.searchKeywords('hello', runtimeConfig)

      expect({
        searchRequest: toRequestSnapshot(fetchMock.mock.calls[0] as [string, RequestInit | undefined]),
        result
      }).toMatchInlineSnapshot(`
        {
          "result": {
            "capability": "searchKeywords",
            "inputs": [
              "hello",
            ],
            "providerId": "firecrawl",
            "query": "hello",
            "results": [
              {
                "content": "Scraped Markdown Content",
                "sourceInput": "hello",
                "title": "Firecrawl Title",
                "url": "https://firecrawl.example/result",
              },
            ],
          },
          "searchRequest": {
            "body": {
              "limit": 4,
              "query": "hello",
              "scrapeOptions": {
                "formats": [
                  "markdown",
                ],
              },
            },
            "headers": {
              "authorization": "Bearer firecrawl-key",
              "content-type": "application/json",
            },
            "method": "POST",
            "url": "https://api.firecrawl.example/v2/search",
          },
        }
      `)
    })

    it('allows empty api key to use the free quota', async () => {
      fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('firecrawl-response.json')))

      const provider = createProviderDriver(
        FirecrawlProvider,
        createProvider({
          id: 'firecrawl',
          name: 'Firecrawl',
          apiKeys: [],
          apiHost: 'http://localhost:3002'
        })
      )

      const result = await provider.searchKeywords('hello', runtimeConfig)

      expect(result.results[0].content).toBe('Scraped Markdown Content')
      const request = toRequestSnapshot(fetchMock.mock.calls[0] as [string, RequestInit | undefined])
      expect(request.headers.authorization).toBeUndefined()
    })

    it('handles API errors when success is false', async () => {
      fetchMock.mockResolvedValueOnce(
        createJsonResponse({
          success: false,
          error: 'Rate limit exceeded'
        })
      )

      const provider = createProviderDriver(
        FirecrawlProvider,
        createProvider({
          id: 'firecrawl',
          name: 'Firecrawl',
          apiKeys: ['test-key'],
          apiHost: 'https://api.firecrawl.example'
        })
      )

      await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toMatchObject({
        kind: 'provider',
        message: 'Rate limit exceeded',
        providerId: 'firecrawl'
      })
    })

    it('falls back to description when markdown is missing, and to empty string if both missing', async () => {
      fetchMock.mockResolvedValueOnce(
        createJsonResponse({
          success: true,
          data: {
            web: [
              {
                title: 'Result with description',
                url: 'https://example.com/desc',
                description: 'Fallback Description'
              },
              {
                title: 'Result with nothing',
                url: 'https://example.com/nothing'
              }
            ]
          }
        })
      )

      const provider = createProviderDriver(
        FirecrawlProvider,
        createProvider({
          id: 'firecrawl',
          name: 'Firecrawl',
          apiKeys: ['test-key'],
          apiHost: 'https://api.firecrawl.example'
        })
      )

      const result = await provider.searchKeywords('hello', runtimeConfig)
      expect(result.results).toHaveLength(2)
      expect(result.results[0].content).toBe('Fallback Description')
      expect(result.results[1].content).toBe('')
    })

    it('matches Firecrawl scrape requests and parsed content snapshots', async () => {
      fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('firecrawl-scrape-response.json')))

      const provider = createProviderDriver(
        FirecrawlProvider,
        createProvider({
          id: 'firecrawl',
          name: 'Firecrawl',
          apiKeys: ['firecrawl-key'],
          capabilities: [{ feature: 'fetchUrls', apiHost: 'https://api.firecrawl.example' }]
        })
      )

      const result = await provider.fetchUrls('https://example.com', runtimeConfig)

      expect({
        fetchRequest: toRequestSnapshot(fetchMock.mock.calls[0] as [string, RequestInit | undefined]),
        result
      }).toMatchInlineSnapshot(`
        {
          "fetchRequest": {
            "body": {
              "formats": [
                "markdown",
              ],
              "url": "https://example.com",
            },
            "headers": {
              "authorization": "Bearer firecrawl-key",
              "content-type": "application/json",
            },
            "method": "POST",
            "url": "https://api.firecrawl.example/v2/scrape",
          },
          "result": {
            "capability": "fetchUrls",
            "inputs": [
              "https://example.com",
            ],
            "providerId": "firecrawl",
            "query": "https://example.com",
            "results": [
              {
                "content": "# Example Domain

        This domain is for use in documentation examples without needing permission. Avoid use in operations.

        [Learn more](https://iana.org/domains/example)",
                "sourceInput": "https://example.com",
                "title": "Example Domain",
                "url": "https://example.com",
              },
            ],
          },
        }
      `)
    })

    it('scrapes without an api key using the free quota', async () => {
      fetchMock.mockResolvedValueOnce(createJsonResponse(loadFixtureJson('firecrawl-scrape-response.json')))

      const provider = createProviderDriver(
        FirecrawlProvider,
        createProvider({
          id: 'firecrawl',
          name: 'Firecrawl',
          apiKeys: [],
          capabilities: [{ feature: 'fetchUrls', apiHost: 'https://api.firecrawl.dev' }]
        })
      )

      const result = await provider.fetchUrls('https://example.com', runtimeConfig)

      expect(result.results[0].title).toBe('Example Domain')
      const request = toRequestSnapshot(fetchMock.mock.calls[0] as [string, RequestInit | undefined])
      expect(request.headers.authorization).toBeUndefined()
    })

    it('rejects scrape responses that report failure or return no markdown', async () => {
      fetchMock
        .mockResolvedValueOnce(createJsonResponse({ success: false, error: 'Rate limit exceeded' }))
        .mockResolvedValueOnce(createJsonResponse({ success: true, data: { markdown: '   ' } }))

      const provider = createProviderDriver(
        FirecrawlProvider,
        createProvider({
          id: 'firecrawl',
          name: 'Firecrawl',
          apiKeys: ['test-key'],
          capabilities: [{ feature: 'fetchUrls', apiHost: 'https://api.firecrawl.example' }]
        })
      )

      await expect(provider.fetchUrls('https://example.com/article', runtimeConfig)).rejects.toMatchObject({
        kind: 'provider',
        message: 'Rate limit exceeded',
        providerId: 'firecrawl'
      })
      await expect(provider.fetchUrls('https://example.com/article', runtimeConfig)).rejects.toMatchObject({
        kind: 'invalid_response',
        code: 'empty_content',
        providerId: 'firecrawl'
      })
    })
  })

  describe('DuckduckgoProvider', () => {
    it('decodes redirect URLs, skips ads and non-http links, and fetches content per result', async () => {
      fetchMock.mockResolvedValueOnce(createTextResponse(loadFixtureText('duckduckgo-search.html'), 'text/html'))
      fetchPageHtmlMock.mockResolvedValue(loadFixtureText('searxng-page.html'))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      const result = await provider.searchKeywords('hello', runtimeConfig)

      expect(fetchMock.mock.calls[0][0]).toBe('https://html.duckduckgo.com/html/?q=hello')
      expect(fetchPageHtmlMock.mock.calls.map(([url]) => url)).toEqual([
        'https://example.com/hello',
        'https://example.org/direct'
      ])
      expect(result.providerId).toBe('duckduckgo')
      expect(result.capability).toBe('searchKeywords')
      expect(result.results).toEqual([
        {
          title: 'Resolved Page Title',
          url: 'https://example.com/hello',
          content: 'Resolved content from the target page.',
          sourceInput: 'hello'
        },
        {
          title: 'Resolved Page Title',
          url: 'https://example.org/direct',
          content: 'Resolved content from the target page.',
          sourceInput: 'hello'
        }
      ])
    })

    it('percent-decodes redirect targets exactly once', async () => {
      fetchMock.mockResolvedValueOnce(
        createTextResponse(
          `<div class="result"><h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Ffile%2520name&amp;rut=r1">Encoded Target</a></h2></div>`,
          'text/html'
        )
      )
      fetchPageHtmlMock.mockResolvedValue(loadFixtureText('searxng-page.html'))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      const result = await provider.searchKeywords('hello', runtimeConfig)

      expect(result.results[0].url).toBe('https://example.com/file%20name')
    })

    it('throws when the search page is a bot-detection challenge instead of returning empty results', async () => {
      fetchMock.mockResolvedValueOnce(
        createTextResponse(
          '<div class="anomaly-modal">Unusual traffic detected</div><form id="challenge-form" action="/anomaly.js"></form>',
          'text/html',
          200
        )
      )

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toThrow(/bot-detection challenge/)
      expect(fetchPageHtmlMock).not.toHaveBeenCalled()
    })

    it('treats a 202 response as a bot-detection challenge even without anomaly markers', async () => {
      fetchMock.mockResolvedValueOnce(createTextResponse('', 'text/html', 202))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toThrow(/bot-detection challenge/)
      expect(fetchPageHtmlMock).not.toHaveBeenCalled()
    })

    it('returns empty results for a legitimate no-hit search instead of throwing', async () => {
      fetchMock.mockResolvedValueOnce(createTextResponse('<html><body>No results.</body></html>', 'text/html', 200))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      const result = await provider.searchKeywords('asdfqwerty', runtimeConfig)

      expect(result.results).toEqual([])
      expect(mocks.loggerWarn).toHaveBeenCalled()
    })

    it('decodes redirect targets with uppercase schemes', async () => {
      fetchMock.mockResolvedValueOnce(
        createTextResponse(
          `<div class="result"><h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=HTTP%3A%2F%2Fexample.com%2Fupper&amp;rut=r1">Uppercase Scheme</a></h2></div>`,
          'text/html'
        )
      )
      fetchPageHtmlMock.mockResolvedValue(loadFixtureText('searxng-page.html'))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      const result = await provider.searchKeywords('hello', runtimeConfig)

      expect(result.results[0].url).toBe('HTTP://example.com/upper')
    })

    it('does not mistake results mentioning the anomaly markers for a challenge page', async () => {
      fetchMock.mockResolvedValueOnce(
        createTextResponse(
          `<div class="result"><h2 class="result__title"><a class="result__a" href="https://example.org/anomaly-modal">Anomaly modal docs</a></h2></div>`,
          'text/html'
        )
      )
      fetchPageHtmlMock.mockResolvedValue(loadFixtureText('searxng-page.html'))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      const result = await provider.searchKeywords('anomaly modal', runtimeConfig)

      expect(result.results).toHaveLength(1)
      expect(result.results[0].url).toBe('https://example.org/anomaly-modal')
    })

    it('caps parsed results at the configured max results', async () => {
      fetchMock.mockResolvedValueOnce(createTextResponse(loadFixtureText('duckduckgo-search.html'), 'text/html'))
      fetchPageHtmlMock.mockResolvedValue(loadFixtureText('searxng-page.html'))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      const result = await provider.searchKeywords('hello', { ...runtimeConfig, maxResults: 1 })

      expect(fetchPageHtmlMock).toHaveBeenCalledOnce()
      expect(result.results).toHaveLength(1)
      expect(result.results[0].url).toBe('https://example.com/hello')
    })

    it('keeps successful content fetches when some result pages fail', async () => {
      fetchMock.mockResolvedValueOnce(createTextResponse(loadFixtureText('duckduckgo-search.html'), 'text/html'))
      fetchPageHtmlMock
        .mockResolvedValueOnce(loadFixtureText('searxng-page.html'))
        .mockRejectedValueOnce(new Error('connection reset'))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      const result = await provider.searchKeywords('hello', runtimeConfig)

      expect(result.results).toHaveLength(1)
      expect(result.results[0].url).toBe('https://example.com/hello')
      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        'Some Duckduckgo content fetches failed',
        expect.objectContaining({ failedCount: 1, totalCount: 2 })
      )
    })

    it('throws when the search page request fails', async () => {
      fetchMock.mockResolvedValueOnce(createTextResponse('challenge page', 'text/html', 403))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toThrow(
        'Duckduckgo search failed: HTTP 403 challenge page'
      )
    })

    it('keeps surrogate pairs intact when truncating a long HTTP error body', async () => {
      const body = `${'a'.repeat(499)}🚀${'b'.repeat(50)}`
      fetchMock.mockResolvedValueOnce(createTextResponse(body, 'text/plain', 500))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      const error = await provider.searchKeywords('hello', runtimeConfig).then(
        () => {
          throw new Error('expected searchKeywords to reject')
        },
        (reason: unknown) => reason as Error
      )

      expect(error.message).toBe(`Duckduckgo search failed: HTTP 500 ${'a'.repeat(499)}... [truncated]`)
      expect(error.message.isWellFormed()).toBe(true)
    })

    it('throws when every result content fetch fails', async () => {
      fetchMock.mockResolvedValueOnce(createTextResponse(loadFixtureText('duckduckgo-search.html'), 'text/html'))
      fetchPageHtmlMock.mockRejectedValue(new Error('connection reset'))

      const provider = createProviderDriver(
        DuckduckgoProvider,
        createProvider({ id: 'duckduckgo', name: 'DuckDuckGo', apiKeys: [], apiHost: '' })
      )

      await expect(provider.searchKeywords('hello', runtimeConfig)).rejects.toThrow('connection reset')
    })
  })
})
