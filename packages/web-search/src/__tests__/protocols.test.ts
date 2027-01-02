import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { createWebSearchClient } from '../createWebSearchClient'
import { bocha } from '../providers/bocha'
import { crawl4ai } from '../providers/crawl4ai'
import { deepseek } from '../providers/deepseek'
import { desearch } from '../providers/desearch'
import { exa } from '../providers/exa'
import { exaMcp } from '../providers/exaMcp'
import { firecrawl } from '../providers/firecrawl'
import { getJinaHostCandidates, jina } from '../providers/jina'
import { olostep } from '../providers/olostep'
import { parallel } from '../providers/parallel'
import { querit } from '../providers/querit'
import { searchapi } from '../providers/searchapi'
import { discoverSearxngEngines, searxng } from '../providers/searxng'
import { serpkite } from '../providers/serpkite'
import { serply } from '../providers/serply'
import { tavily } from '../providers/tavily'
import { yuanbao } from '../providers/yuanbao'
import { zhipu } from '../providers/zhipu'
import type {
  WebSearchCall,
  WebSearchHttpRequest,
  WebSearchKeywordsCall,
  WebSearchProviderModule,
  WebSearchTransport
} from '../types'
import { WebSearchTransportError } from '../WebSearchError'

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
}

function setup(provider: WebSearchProviderModule, body: string, status = 200) {
  const requests: WebSearchHttpRequest[] = []
  const transport: WebSearchTransport = {
    async request(request) {
      requests.push(request)
      return { status, headers: { 'retry-after': '12' }, bodyText: body }
    }
  }
  return {
    requests,
    transport,
    client: createWebSearchClient({
      transport,
      providers: [{ provider, capabilities: provider.metadata.capabilities.map((item) => item.capability) }]
    })
  }
}

function search(providerId: WebSearchCall['providerId']): WebSearchKeywordsCall {
  return {
    providerId,
    capability: 'searchKeywords',
    input: 'hello',
    config: { apiHost: 'https://service.example/proxy', maxResults: 4 },
    credentials: { apiKey: 'test-key' }
  }
}

describe('portable provider contracts', () => {
  it.each([
    [exa, 'exa-response.json', '/search', { query: 'hello', numResults: 4, contents: { text: true } }, 'Exa Content'],
    [tavily, 'tavily-response.json', '/search', { query: 'hello', max_results: 4 }, 'Tavily Content'],
    [bocha, 'bocha-response.json', '/v1/web-search', { query: 'hello', count: 4, summary: true }, 'Bocha Content'],
    [
      parallel,
      'parallel-response.json',
      '/v1/search',
      { objective: 'hello', search_queries: ['hello'], advanced_settings: { max_results: 4 } },
      'First excerpt.\n\nSecond excerpt.'
    ],
    [querit, 'querit-response.json', '/v1/search', { query: 'hello', count: 4 }, 'Querit Content'],
    [
      firecrawl,
      'firecrawl-response.json',
      '/v2/search',
      { query: 'hello', limit: 4, scrapeOptions: { formats: ['markdown'] } },
      'Scraped Markdown Content'
    ]
  ] as const)('constructs %s requests and preserves provider content', async (provider, name, path, body, content) => {
    const { client, requests } = setup(provider, fixture(name))
    const result = await client.execute(search(provider.metadata.id))
    expect(requests[0].url).toBe(`https://service.example/proxy${path}`)
    expect(requests[0].method).toBe('POST')
    expect(JSON.parse(requests[0].body!)).toEqual(body)
    const auth = new Headers(requests[0].headers)
    expect(auth.get(['exa', 'parallel'].includes(provider.metadata.id) ? 'x-api-key' : 'authorization')).toBe(
      ['exa', 'parallel'].includes(provider.metadata.id) ? 'test-key' : 'Bearer test-key'
    )
    expect(result.results[0]).toMatchObject({ content, sourceInput: 'hello' })
  })

  it.each([
    [deepseek, 'deepseek-search-response.json', '/v1', '/v1/tools/search'],
    [firecrawl, 'firecrawl-response.json', '/v2/', '/v2/search'],
    [serpkite, 'serpkite-response.json', '/v1/', '/v1/search?q=hello&num=4'],
    [searchapi, 'searchapi-response.json', '/api/v1', '/api/v1/search?engine=google&q=hello'],
    [deepseek, 'deepseek-search-response.json', '/v10', '/v10/v1/tools/search']
  ] as const)('joins versioned proxy routes for %s (%s, %s)', async (provider, name, suffix, expected) => {
    const { client, requests } = setup(provider, fixture(name))
    const proxy = 'https://service.example/proxy'
    await client.execute({ ...search(provider.metadata.id), config: { apiHost: proxy + suffix, maxResults: 4 } })
    expect(requests[0].url).toBe(proxy + expected)
  })

  it('uses the configured version once when fetching a page through Firecrawl', async () => {
    const { client, requests } = setup(firecrawl, fixture('firecrawl-scrape-response.json'))
    await client.execute({
      providerId: 'firecrawl',
      capability: 'fetchUrls',
      input: 'https://example.com',
      config: { apiHost: 'https://service.example/v2' }
    })
    expect(requests[0].url).toBe('https://service.example/v2/scrape')
  })

  it('uses the full Zhipu endpoint without appending a route', async () => {
    const { client, requests } = setup(zhipu, fixture('zhipu-response.json'))
    const result = await client.execute(search('zhipu'))
    expect(requests[0].url).toBe('https://service.example/proxy')
    expect(JSON.parse(requests[0].body!)).toEqual({
      search_query: 'hello',
      search_engine: 'search_std',
      search_intent: false
    })
    expect(result.results[0]).toMatchObject({ url: 'https://zhipu.example/result', content: 'Zhipu Content' })
  })

  it.each(['C# tutorial', 'why 50%?', 'a&b/c + 中文'])('sends %j as a Serply query parameter', async (input) => {
    const { client, requests } = setup(serply, fixture('serply-response.json'))
    const result = await client.execute({ ...search('serply'), input })
    const url = new URL(requests[0].url)
    expect(url.pathname).toBe('/proxy/v1/search/')
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: input, num: '4' })
    expect(requests[0].body).toBeUndefined()
    expect(new Headers(requests[0].headers).get('x-api-key')).toBe('test-key')
    expect(result.results[0].content).toBe('Serply Description')
  })

  it('sends SearchApi keys as a bearer header and keeps only the requested organic results', async () => {
    const { client, requests } = setup(searchapi, fixture('searchapi-response.json'))
    const result = await client.execute({
      ...search('searchapi'),
      capability: 'searchKeywords',
      input: 'a&b',
      config: { apiHost: 'https://service.example/proxy', maxResults: 1 }
    })
    expect(requests[0].url).toBe('https://service.example/proxy/api/v1/search?engine=google&q=a%26b')
    expect(new Headers(requests[0].headers).get('authorization')).toBe('Bearer test-key')
    expect(result.results).toEqual([
      {
        title: 'SearchApi Title',
        content: 'SearchApi Snippet',
        url: 'https://searchapi.example/result',
        sourceInput: 'a&b'
      }
    ])
  })

  it('sends SerpKite searches as a Bearer GET and trims results', async () => {
    const { client, requests } = setup(serpkite, fixture('serpkite-response.json'))
    const result = await client.execute({ ...search('serpkite'), input: 'a&b/c' })
    expect(requests[0].url).toBe('https://service.example/proxy/v1/search?q=a%26b%2Fc&num=4')
    expect(requests[0].method).toBe('GET')
    expect(requests[0].body).toBeUndefined()
    expect(new Headers(requests[0].headers).get('authorization')).toBe('Bearer test-key')
    expect(result.results).toEqual([
      {
        title: 'SerpKite Title',
        content: 'SerpKite Snippet',
        url: 'https://serpkite.example/result',
        sourceInput: 'a&b/c'
      }
    ])
  })

  it('posts Olostep searches with a Bearer key and keeps results without a snippet', async () => {
    const { client, requests } = setup(olostep, fixture('olostep-search-response.json'))
    const result = await client.execute(search('olostep'))
    expect(requests[0].url).toBe('https://service.example/proxy/v1/searches')
    expect(requests[0].method).toBe('POST')
    expect(JSON.parse(requests[0].body!)).toEqual({ query: 'hello', limit: 4 })
    expect(new Headers(requests[0].headers).get('authorization')).toBe('Bearer test-key')
    expect(result.results).toEqual([
      {
        title: 'Olostep Title',
        content: 'Olostep Description',
        url: 'https://olostep.example/result',
        sourceInput: 'hello'
      },
      { title: '', content: '', url: 'https://olostep.example/second', sourceInput: 'hello' }
    ])
  })

  it('caps the Olostep search limit at 25 and the results at maxResults', async () => {
    const { client, requests } = setup(olostep, fixture('olostep-search-response.json'))
    await client.execute({
      providerId: 'olostep',
      capability: 'searchKeywords',
      input: 'hello',
      config: { apiHost: 'https://service.example/proxy', maxResults: 50 },
      credentials: { apiKey: 'test-key' }
    })
    expect(JSON.parse(requests[0].body!)).toEqual({ query: 'hello', limit: 25 })

    const single = setup(olostep, fixture('olostep-search-response.json'))
    const result = await single.client.execute({
      providerId: 'olostep',
      capability: 'searchKeywords',
      input: 'hello',
      config: { apiHost: 'https://service.example/proxy', maxResults: 1 },
      credentials: { apiKey: 'test-key' }
    })
    expect(result.results.map((item) => item.url)).toEqual(['https://olostep.example/result'])
  })

  it('posts DeepSeek search calls and prefers the model-facing summary', async () => {
    const { client, requests } = setup(deepseek, fixture('deepseek-search-response.json'))
    const result = await client.execute(search('deepseek'))
    expect(requests[0].url).toBe('https://service.example/proxy/v1/tools/search')
    expect(requests[0].method).toBe('POST')
    expect(JSON.parse(requests[0].body!)).toEqual({ query: 'hello', count: 4 })
    expect(new Headers(requests[0].headers).get('authorization')).toBe('Bearer test-key')
    expect(result.results).toEqual([
      {
        title: 'DeepSeek Result Title',
        url: 'https://example.com/deepseek-result',
        content: 'DeepSeek Summary',
        sourceInput: 'hello'
      },
      {
        title: 'DeepSeek Snippet Only',
        url: 'https://snippet.example/page',
        content: 'DeepSeek Snippet',
        sourceInput: 'hello'
      }
    ])
  })

  it('clamps DeepSeek search parameters to the documented API limits', async () => {
    const { client, requests } = setup(deepseek, fixture('deepseek-search-response.json'))
    await client.execute({
      providerId: 'deepseek',
      capability: 'searchKeywords',
      input: `x${'y'.repeat(200)}`,
      config: { apiHost: 'https://service.example/proxy', maxResults: 500 },
      credentials: { apiKey: 'test-key' }
    })
    expect(JSON.parse(requests[0].body!)).toEqual({ query: `x${'y'.repeat(127)}`, count: 50 })
  })

  it.each([
    ['preserves a supplementary character at the limit', `${'a'.repeat(127)}🚀`, `${'a'.repeat(127)}🚀`],
    ['truncates after a supplementary character', `${'a'.repeat(127)}𠮷extra`, `${'a'.repeat(127)}𠮷`],
    ['counts supplementary characters as single code points', '🚀'.repeat(129), '🚀'.repeat(128)]
  ])('DeepSeek %s', async (_name, input, expectedQuery) => {
    const { client, requests } = setup(deepseek, fixture('deepseek-search-response.json'))
    await client.execute({ ...search('deepseek'), input })
    expect(JSON.parse(requests[0].body!).query).toBe(expectedQuery)
  })

  it('fetches pages through the DeepSeek Fetch API and tolerates a missing title', async () => {
    const { client, requests } = setup(deepseek, fixture('deepseek-fetch-response.json'))
    const result = await client.execute({
      providerId: 'deepseek',
      capability: 'fetchUrls',
      input: 'https://example.com/article',
      config: { apiHost: 'https://service.example/proxy' },
      credentials: { apiKey: 'test-key' }
    })
    expect(requests[0].url).toBe('https://service.example/proxy/v1/tools/fetch')
    expect(requests[0].method).toBe('POST')
    expect(JSON.parse(requests[0].body!)).toEqual({ url: 'https://example.com/article' })
    expect(result.results[0]).toEqual({
      title: 'DeepSeek Fetched Page',
      content: 'Fetched page content in Markdown.',
      url: 'https://example.com/article',
      sourceInput: 'https://example.com/article'
    })

    const untitled = setup(deepseek, JSON.stringify({ content: 'Markdown body only' }))
    const untitledResult = await untitled.client.execute({
      providerId: 'deepseek',
      capability: 'fetchUrls',
      input: 'https://example.com/article',
      config: { apiHost: 'https://service.example/proxy' },
      credentials: { apiKey: 'test-key' }
    })
    expect(untitledResult.results[0].title).toBe('https://example.com/article')
  })

  it('sends the raw Desearch key and encodes the query exactly once', async () => {
    const { client, requests } = setup(desearch, fixture('desearch-response.json'))
    const result = await client.execute({ ...search('desearch'), input: 'a&b c' })
    expect(requests[0].url).toBe('https://service.example/proxy/web?query=a%26b%20c')
    expect(requests[0].method).toBe('GET')
    expect(requests[0].body).toBeUndefined()
    expect(new Headers(requests[0].headers).get('authorization')).toBe('test-key')
    expect(result.results).toEqual([
      {
        title: 'Desearch Title',
        content: 'Desearch Snippet',
        url: 'https://desearch.example/result',
        sourceInput: 'a&b c'
      },
      { title: '', content: '', url: 'https://desearch.example/second', sourceInput: 'a&b c' }
    ])
  })

  it('caps Desearch results at maxResults', async () => {
    const { client } = setup(desearch, fixture('desearch-response.json'))
    const result = await client.execute({
      providerId: 'desearch',
      capability: 'searchKeywords',
      input: 'hello',
      config: { apiHost: 'https://service.example/proxy', maxResults: 1 },
      credentials: { apiKey: 'test-key' }
    })
    expect(result.results.map((item) => item.url)).toEqual(['https://desearch.example/result'])
  })

  it('caps Bocha results at maxResults', async () => {
    const { client } = setup(bocha, fixture('bocha-response.json'))
    const result = await client.execute({
      ...search('bocha'),
      config: { apiHost: 'https://service.example/proxy', maxResults: 2 }
    })
    expect(result.results.map((item) => item.url)).toEqual([
      'https://bocha.example/result',
      'https://bocha.example/summary-result'
    ])
  })

  it('caps Querit results at maxResults', async () => {
    const body = JSON.stringify({
      error_code: 200,
      error_msg: '',
      results: {
        result: [
          { title: 'Missing URL', snippet: 'Not a usable result' },
          { title: 'Blank URL', url: '   ' },
          { title: 'First', url: 'https://querit.example/first', snippet: 'First snippet' },
          { title: 'Second', url: 'https://querit.example/second', snippet: 'Second snippet' }
        ]
      }
    })
    const { client } = setup(querit, body)
    const result = await client.execute({
      ...search('querit'),
      config: { apiHost: 'https://service.example/proxy', maxResults: 1 }
    })
    expect(result.results.map((item) => item.url)).toEqual(['https://querit.example/first'])
  })

  it('reports a rejected Desearch key as an HTTP error without echoing the key', async () => {
    const { client } = setup(desearch, JSON.stringify({ detail: 'Forbidden' }), 403)
    const error = await client.execute(search('desearch')).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'http', status: 403 })
    expect(JSON.stringify(error)).not.toContain('test-key')
  })

  it('keeps SearXNG search separate from discovery and retains hits needing host enrichment', async () => {
    const { client, requests } = setup(
      searxng,
      JSON.stringify({
        results: [
          { title: 'Page without a snippet', url: 'https://example.com/page' },
          { title: 'Unsafe citation', url: 'javascript:alert(1)' }
        ]
      })
    )
    const result = await client.execute({
      ...search('searxng'),
      credentials: { basicAuth: { username: 'user', password: 'pass' } }
    })
    expect(requests.map((request) => request.url)).toEqual([
      'https://service.example/proxy/search?q=hello&language=auto&format=json'
    ])
    expect(new Headers(requests[0].headers).get('authorization')).toBe('Basic dXNlcjpwYXNz')
    expect(result.results).toEqual([
      { title: 'Page without a snippet', url: 'https://example.com/page', content: '', sourceInput: 'hello' }
    ])
  })

  it('discovers only enabled general SearXNG engines with web-capable engines first', async () => {
    const { transport, requests } = setup(
      searxng,
      JSON.stringify({
        engines: [
          { name: 'general', categories: ['general'], enabled: true },
          { name: 'web', categories: ['general', 'web'], enabled: true },
          { name: 'images', categories: ['images'], enabled: true },
          { name: 'disabled', categories: ['general'], enabled: false }
        ]
      })
    )
    expect(await discoverSearxngEngines({ config: { apiHost: 'https://search.example/base' }, transport })).toEqual([
      'web',
      'general'
    ])
    expect(requests[0].url).toBe('https://search.example/base/config')
  })

  it('uses raw Jina Reader URLs without requiring a key or selecting mirrors', async () => {
    const { client, requests } = setup(jina, JSON.stringify({ data: { title: 'Page', content: 'Readable page' } }))
    const url = 'https://example.com/page?a=1&b=2'
    const result = await client.execute({ providerId: 'jina', capability: 'fetchUrls', input: url, config: {} })
    expect(requests[0].url).toBe(`https://r.jina.ai/${url}`)
    expect(new Headers(requests[0].headers).has('authorization')).toBe(false)
    expect(result.results[0]).toMatchObject({ content: 'Readable page', sourceInput: url })
    expect(getJinaHostCandidates('https://r.jina.ai', 'mainland-china')).toEqual([
      'https://r.jinaai.cn',
      'https://r.jina.ai'
    ])
    expect(getJinaHostCandidates('https://custom.example', 'mainland-china')).toEqual(['https://custom.example'])
  })

  it.each([
    [exa, 'exa-contents-response.json', '/contents', { urls: ['https://example.com'], text: true }, 'Exa Article'],
    [
      querit,
      'querit-contents-response.json',
      '/v1/contents',
      { urls: ['https://example.com'], format: 'markdown', extrasMeta: true },
      'Querit Article'
    ],
    [
      firecrawl,
      'firecrawl-scrape-response.json',
      '/v2/scrape',
      { url: 'https://example.com', formats: ['markdown'] },
      'Example Domain'
    ],
    [
      olostep,
      'olostep-scrape-response.json',
      '/v1/scrapes',
      { url_to_scrape: 'https://example.com', formats: ['markdown'] },
      'https://example.com'
    ],
    [crawl4ai, undefined, '/md', { url: 'https://example.com', f: 'fit' }, 'https://example.com']
  ] as const)('fetches readable content through %s', async (provider, name, path, body, title) => {
    const { client, requests } = setup(
      provider,
      name ? fixture(name) : JSON.stringify({ url: 'https://example.com', markdown: 'Article', success: true })
    )
    const result = await client.execute({
      providerId: provider.metadata.id,
      capability: 'fetchUrls',
      input: 'https://example.com',
      config: { apiHost: 'https://service.example' },
      credentials: { apiKey: 'test-key' }
    })
    expect(requests[0].url).toBe(`https://service.example${path}`)
    expect(JSON.parse(requests[0].body!)).toEqual(body)
    expect(result.results[0].title).toBe(title)
    expect(result.results[0].content.length).toBeGreaterThan(0)
  })

  it.each([
    ['uses the page title', { status_code: 200, title: ' Example Domain ' }, 'Example Domain'],
    ['falls back to the URL for an empty title', { status_code: 200, title: '' }, 'https://example.com'],
    ['falls back to the URL without page metadata', null, 'https://example.com']
  ])('%s for Olostep scrapes', async (_name, page_metadata, title) => {
    const { client } = setup(olostep, JSON.stringify({ result: { markdown_content: 'Page body', page_metadata } }))
    const result = await client.execute({
      providerId: 'olostep',
      capability: 'fetchUrls',
      input: 'https://example.com',
      config: { apiHost: 'https://service.example' },
      credentials: { apiKey: 'test-key' }
    })
    expect(result.results[0]).toEqual({
      title,
      content: 'Page body',
      url: 'https://example.com',
      sourceInput: 'https://example.com'
    })
  })

  it('sends the Exa API key on contents requests and falls back to the URL as title', async () => {
    const { client, requests } = setup(
      exa,
      JSON.stringify({ results: [{ url: 'https://example.com', text: 'Page body' }] })
    )
    const result = await client.execute({
      providerId: 'exa',
      capability: 'fetchUrls',
      input: 'https://example.com',
      config: { apiHost: 'https://service.example/proxy' },
      credentials: { apiKey: 'test-key' }
    })
    expect(new Headers(requests[0].headers).get('x-api-key')).toBe('test-key')
    expect(result.results[0]).toMatchObject({
      title: 'https://example.com',
      content: 'Page body',
      url: 'https://example.com',
      sourceInput: 'https://example.com'
    })
  })

  it.each([
    ['no results', { results: [] }],
    ['blank text', { results: [{ title: 'Exa Article', url: 'https://example.com', text: '  \n ' }] }]
  ])('requires usable Exa Contents content: %s', async (_reason, payload) => {
    const { client } = setup(exa, JSON.stringify(payload))
    await expect(
      client.execute({
        providerId: 'exa',
        capability: 'fetchUrls',
        input: 'https://example.com',
        config: { apiHost: 'https://service.example/proxy' },
        credentials: { apiKey: 'test-key' }
      })
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'empty_content',
      message: 'Exa Contents returned empty content',
      providerId: 'exa',
      capability: 'fetchUrls'
    })
  })

  it.each([
    ['blank markdown', { result: { markdown_content: '  \n ' } }],
    ['missing markdown', { result: { markdown_content: null } }]
  ])('requires usable Olostep scrape content: %s', async (_reason, payload) => {
    const { client } = setup(olostep, JSON.stringify(payload))
    await expect(
      client.execute({
        providerId: 'olostep',
        capability: 'fetchUrls',
        input: 'https://example.com',
        config: { apiHost: 'https://service.example/proxy' },
        credentials: { apiKey: 'test-key' }
      })
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'empty_content',
      message: 'Olostep scrape returned empty content',
      providerId: 'olostep',
      capability: 'fetchUrls'
    })
  })
})

describe('Querit single-URL crawl outcomes', () => {
  const url = 'https://example.com'
  const call: WebSearchCall = {
    providerId: 'querit',
    capability: 'fetchUrls',
    input: url,
    config: {},
    credentials: { apiKey: 'test-key' }
  }
  const page = { id: '1', url, content: 'Body' }
  const failed = { id: '1', status: 'failed' }
  const success = { id: '1', status: 'success' }

  it.each([
    ['matching empty page', { results: [{ ...page, content: '' }], statuses: [failed] }],
    ['failure overrides readable content', { results: [page], statuses: [failed] }],
    ['empty results', { results: [], statuses: [failed] }],
    ['omitted results and status id', { statuses: [{ status: 'failed' }] }],
    ['missing result id', { results: [{ url, content: 'Body' }], statuses: [failed] }],
    ['missing status id', { results: [page], statuses: [{ status: 'failed' }] }],
    ['matching failure last', { results: [page], statuses: [{ id: '2', status: 'success' }, failed] }],
    ['matching failure first', { results: [page], statuses: [failed, { id: '2', status: 'success' }] }]
  ])('reports PAGE instead of empty content or false success: %s', async (_reason, evidence) => {
    const { client } = setup(querit, JSON.stringify({ error_code: 200, error_msg: '', ...evidence }))
    const error = await client.execute(call).catch((error) => error)
    expect(error).toBeInstanceOf(Error)
    expect(error.toJSON()).toEqual({
      kind: 'provider',
      code: 'page_fetch_failed',
      message: 'Querit could not fetch page content for https://example.com',
      providerId: 'querit',
      capability: 'fetchUrls'
    })
  })

  it.each([
    ['matching success', { results: [page], statuses: [success] }],
    ['success without ids', { results: [{ url, content: 'Body' }], statuses: [{ status: 'success' }] }],
    ['unrelated failure first', { results: [page], statuses: [{ id: '2', status: 'failed' }, success] }],
    ['unrelated failure last', { results: [page], statuses: [success, { id: '2', status: 'failed' }] }],
    ['sole conflicting id', { results: [page], statuses: [{ id: '2', status: 'failed' }] }],
    [
      'multiple unattributable statuses',
      { results: [{ url, content: 'Body' }], statuses: [failed, { id: '2', status: 'success' }] }
    ],
    ...[200, '200'].flatMap<[string, Record<string, unknown>]>((error_code) => [
      [`absent statuses, code ${typeof error_code}`, { error_code, results: [page] }],
      [`empty statuses, code ${typeof error_code}`, { error_code, results: [page], statuses: [] }]
    ])
  ])('keeps readable content without attributable failure: %s', async (_reason, evidence) => {
    const { client } = setup(querit, JSON.stringify({ error_code: 200, error_msg: '', ...evidence }))
    const result = await client.execute(call)
    expect(result.results).toEqual([{ title: url, url, content: 'Body', sourceInput: url }])
  })

  it.each<[string, Record<string, unknown>]>([
    ...['', '  \n ', undefined].map<[string, Record<string, unknown>]>((content) => [
      `matching success with ${JSON.stringify(content)}`,
      { results: [{ id: '1', url, content }], statuses: [success] }
    ]),
    ...[undefined, []].flatMap<[string, Record<string, unknown>]>((statuses) => [
      [`${JSON.stringify(statuses)} statuses, blank content`, { results: [{ ...page, content: '' }], statuses }],
      [
        `${JSON.stringify(statuses)} statuses, whitespace content`,
        { results: [{ ...page, content: '  \n ' }], statuses }
      ],
      [`${JSON.stringify(statuses)} statuses, empty results`, { results: [], statuses }],
      [`${JSON.stringify(statuses)} statuses, omitted results`, { statuses }]
    ]),
    ['sole conflicting failure', { results: [{ ...page, content: '' }], statuses: [{ id: '2', status: 'failed' }] }],
    [
      'multiple unattributable statuses',
      { results: [{ url, content: '' }], statuses: [failed, { id: '2', status: 'success' }] }
    ]
  ])('still requires usable content: %s', async (_reason, evidence) => {
    const { client } = setup(querit, JSON.stringify({ error_code: 200, error_msg: '', ...evidence }))
    await expect(client.execute(call)).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'empty_content',
      message: 'Querit contents returned empty content',
      providerId: 'querit',
      capability: 'fetchUrls'
    })
  })

  it.each([
    ['null statuses', { statuses: null }],
    ['non-array statuses', { statuses: {} }],
    ['unknown status', { statuses: [{ status: 'pending' }] }],
    ['missing status', { statuses: [{ id: '1' }] }],
    ['numeric status id', { statuses: [{ id: 1, status: 'failed' }] }],
    ['null status id', { statuses: [{ id: null, status: 'failed' }] }],
    ['numeric result id', { results: [{ ...page, id: 1 }] }],
    ['null result id', { results: [{ ...page, id: null }] }]
  ])('rejects malformed page evidence rather than guessing: %s', async (_reason, evidence) => {
    const { client } = setup(querit, JSON.stringify({ error_code: 200, error_msg: '', results: [page], ...evidence }))
    await expect(client.execute(call)).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'schema_mismatch',
      providerId: 'querit',
      capability: 'fetchUrls'
    })
  })

  it.each([401, '401'])('keeps request error %s ahead of failed or malformed page evidence', async (error_code) => {
    for (const statuses of [[failed], null]) {
      const { client } = setup(querit, JSON.stringify({ error_code, error_msg: 'Invalid credential', statuses }))
      await expect(client.execute(call)).rejects.toMatchObject({
        kind: 'provider',
        code: 'provider_error',
        message: 'Invalid credential',
        providerCode: '401'
      })
    }
  })

  it.each([
    [401, JSON.stringify({ error_msg: 'Invalid credential', statuses: [failed] }), 'http', 'http_error'],
    [200, 'invalid JSON', 'invalid_response', 'invalid_json']
  ])('keeps HTTP/JSON errors ahead of page interpretation (%s)', async (status, body, kind, code) => {
    const { client } = setup(querit, body, status)
    await expect(client.execute(call)).rejects.toMatchObject({ kind, code })
  })

  it('trims the requested URL in the request and PAGE diagnostic', async () => {
    const { client, requests } = setup(querit, JSON.stringify({ error_code: 200, error_msg: '', statuses: [failed] }))
    await expect(client.execute({ ...call, input: `  ${url}  ` })).rejects.toMatchObject({
      kind: 'provider',
      code: 'page_fetch_failed',
      message: 'Querit could not fetch page content for https://example.com'
    })
    expect(JSON.parse(requests[0].body!)).toEqual({ urls: [url], format: 'markdown', extrasMeta: true })
  })
})

describe('Querit and Crawl4AI deployment contracts', () => {
  it.each(['https://api.querit.ai/v1', 'https://api.querit.ai/v1/'])(
    'accepts string success codes and an already versioned Querit API host %s',
    async (apiHost) => {
      const searchProvider = setup(
        querit,
        JSON.stringify({ ...JSON.parse(fixture('querit-response.json')), error_code: '200' })
      )
      const searchResult = await searchProvider.client.execute({
        ...search('querit'),
        capability: 'searchKeywords',
        config: { apiHost, maxResults: 4 }
      })
      expect(searchProvider.requests[0].url).toBe('https://api.querit.ai/v1/search')
      expect(searchResult.results[0].content).toBe('Querit Content')

      const fetchProvider = setup(
        querit,
        JSON.stringify({ ...JSON.parse(fixture('querit-contents-response.json')), error_code: '200' })
      )
      const fetchResult = await fetchProvider.client.execute({
        providerId: 'querit',
        capability: 'fetchUrls',
        input: 'https://querit.example/article',
        config: { apiHost },
        credentials: { apiKey: 'test-key' }
      })
      expect(fetchProvider.requests[0].url).toBe('https://api.querit.ai/v1/contents')
      expect(fetchResult.results[0].content).toBe('# Querit Article\n\nQuerit crawled markdown content.')
    }
  )

  for (const capability of ['searchKeywords', 'fetchUrls'] as const) {
    const url = 'https://querit.example/article'
    const results =
      capability === 'searchKeywords'
        ? { result: [{ url, snippet: 'Summary' }] }
        : [{ url, content: 'Readable markdown' }]

    function executeQuerit(payload: Record<string, unknown>) {
      const { client } = setup(querit, JSON.stringify({ results, ...payload }))
      return client.execute(
        capability === 'searchKeywords'
          ? search('querit')
          : { providerId: 'querit', capability, input: url, config: {}, credentials: { apiKey: 'test-key' } }
      )
    }

    it.each([200, '200'])(
      `accepts Querit error_code %j without optional metadata (${capability})`,
      async (error_code) => {
        await expect(executeQuerit({ error_code })).resolves.toMatchObject({
          results: [{ url, content: capability === 'searchKeywords' ? 'Summary' : 'Readable markdown' }]
        })
      }
    )

    it.each([401, '401', 0, '0', -1, '-1'])(
      `preserves Querit error_code %j and error_msg despite a null message (${capability})`,
      async (error_code) => {
        await expect(executeQuerit({ error_code, message: null, error_msg: 'Request denied' })).rejects.toMatchObject({
          kind: 'provider',
          code: 'provider_error',
          providerCode: String(error_code),
          message: 'Request denied'
        })
      }
    )

    it.each([
      null,
      '',
      '   ',
      'abc',
      '0xC8',
      '0xc8',
      '0b11001000',
      '0o310',
      '2e2',
      '2E2',
      '+200',
      ' 200 ',
      '200 ',
      ' 200',
      '\t200\n',
      '0200',
      '200.0',
      '-0',
      200.5,
      2 ** 53,
      '9007199254740992'
    ])(`rejects malformed Querit error_code %j as schema_mismatch (${capability})`, async (error_code) => {
      await expect(executeQuerit({ error_code })).rejects.toMatchObject({
        kind: 'invalid_response',
        code: 'schema_mismatch'
      })
    })
  }

  it.each(['searchKeywords', 'fetchUrls'] as const)(
    'preserves Querit string error codes for %s',
    async (capability) => {
      const { client } = setup(querit, JSON.stringify({ error_code: '401', error_msg: 'Invalid credential' }))
      await expect(
        client.execute(
          capability === 'searchKeywords'
            ? search('querit')
            : {
                providerId: 'querit',
                capability,
                input: 'https://querit.example/article',
                config: {},
                credentials: { apiKey: 'test-key' }
              }
        )
      ).rejects.toMatchObject({ kind: 'provider', providerCode: '401', message: 'Invalid credential' })
    }
  )

  it('defaults an omitted Crawl4AI host to the authenticated Cloud scrape protocol', async () => {
    const { client, requests } = setup(crawl4ai, JSON.stringify({ ok: true, markdown: '  # Example Domain  ' }))
    const url = 'https://example.com'
    const result = await client.execute({
      providerId: 'crawl4ai',
      capability: 'fetchUrls',
      input: url,
      config: {},
      credentials: { apiKey: 'cloud-key' }
    })
    expect(requests[0].url).toBe('https://api.crawl4ai.com/scrape')
    expect(JSON.parse(requests[0].body!)).toEqual({ url, format: 'md' })
    expect(new Headers(requests[0].headers).get('authorization')).toBe('Bearer cloud-key')
    expect(result.results).toEqual([{ title: url, content: '# Example Domain', url, sourceInput: url }])
  })

  it('rejects an omitted Crawl4AI host without a key before making a network request', async () => {
    const { client, requests } = setup(crawl4ai, '{}')
    await expect(
      client.execute({
        providerId: 'crawl4ai',
        capability: 'fetchUrls',
        input: 'https://example.com',
        config: {}
      })
    ).rejects.toMatchObject({ kind: 'configuration', code: 'api_key_missing' })
    expect(requests).toEqual([])
  })

  it.each(['https://crawl4ai.com', 'https://api.crawl4ai.com'])(
    'uses the authenticated Cloud scrape protocol for %s',
    async (apiHost) => {
      const { client, requests } = setup(crawl4ai, JSON.stringify({ ok: true, markdown: '  # Example Domain  ' }))
      const url = 'https://example.com'
      const result = await client.execute({
        providerId: 'crawl4ai',
        capability: 'fetchUrls',
        input: url,
        config: { apiHost },
        credentials: { apiKey: 'cloud-key' }
      })
      expect(requests[0].url).toBe(`${apiHost}/scrape`)
      expect(JSON.parse(requests[0].body!)).toEqual({ url, format: 'md' })
      expect(new Headers(requests[0].headers).get('authorization')).toBe('Bearer cloud-key')
      expect(result.results).toEqual([{ title: url, content: '# Example Domain', url, sourceInput: url }])
    }
  )

  it('rejects Crawl4AI Cloud requests without a key before making a network request', async () => {
    const { client, requests } = setup(crawl4ai, '{}')
    await expect(
      client.execute({
        providerId: 'crawl4ai',
        capability: 'fetchUrls',
        input: 'https://example.com',
        config: { apiHost: 'https://api.crawl4ai.com' }
      })
    ).rejects.toMatchObject({ kind: 'configuration', code: 'api_key_missing' })
    expect(requests).toEqual([])
  })

  it.each([
    [{ ok: false }, 'provider', 'provider_error'],
    [{ ok: true, markdown: '   ' }, 'invalid_response', 'empty_content'],
    [{ ok: 'true', markdown: 'Invalid success flag' }, 'invalid_response', 'schema_mismatch']
  ])('rejects unsuccessful, empty, or malformed Crawl4AI Cloud results: %j', async (payload, kind, code) => {
    const { client } = setup(crawl4ai, JSON.stringify(payload))
    await expect(
      client.execute({
        providerId: 'crawl4ai',
        capability: 'fetchUrls',
        input: 'https://example.com',
        config: { apiHost: 'https://api.crawl4ai.com' },
        credentials: { apiKey: 'cloud-key' }
      })
    ).rejects.toMatchObject({ kind, code })
  })

  it.each(['http://localhost:11235/proxy', 'https://crawl4ai.com.example.org/proxy'])(
    'keeps the token-optional self-hosted protocol for %s',
    async (apiHost) => {
      const url = 'https://example.com'
      const { client, requests } = setup(
        crawl4ai,
        JSON.stringify({ url, markdown: '  Self-hosted page  ', success: true })
      )
      const result = await client.execute({
        providerId: 'crawl4ai',
        capability: 'fetchUrls',
        input: url,
        config: { apiHost }
      })
      expect(requests[0].url).toBe(`${apiHost}/md`)
      expect(JSON.parse(requests[0].body!)).toEqual({ url, f: 'fit' })
      expect(new Headers(requests[0].headers).has('authorization')).toBe(false)
      expect(result.results).toEqual([{ title: url, content: 'Self-hosted page', url, sourceInput: url }])
    }
  )
})

describe('Exa MCP content contracts', () => {
  it.each(['exa-mcp-response.txt', 'exa-mcp-highlights-response.txt'])(
    'retains search content from %s',
    async (name) => {
      const { client, requests } = setup(exaMcp, fixture(name))
      const result = await client.execute(search('exa-mcp'))
      expect(result.results.length).toBeGreaterThan(0)
      expect(result.results[0].content.length).toBeGreaterThan(0)
      expect(JSON.parse(requests[0].body!).params.name).toBe('web_search_exa')
      if (name === 'exa-mcp-highlights-response.txt') {
        expect(result.results.map((item) => item.url)).toEqual([
          'https://reactnative.dev/docs/network',
          'https://reactnative.dev/docs/next/network'
        ])
      }
    }
  )

  it('preserves paragraphs and recovers legacy adjacent data frames after malformed frames', async () => {
    const text = 'Title: Example\nURL: https://example.com\nText: First paragraph.\n\nSecond paragraph.'
    const { client } = setup(
      exaMcp,
      `data: [DONE]\ndata: broken\ndata: ${JSON.stringify({ result: { content: [{ type: 'text', text }] } })}`
    )
    expect((await client.execute(search('exa-mcp'))).results[0].content).toBe('First paragraph.\n\nSecond paragraph.')
  })

  it('keeps empty MCP titles from consuming the following URL line', async () => {
    const text = 'Title: \nURL: https://example.com\nText: Page content'
    const { client } = setup(exaMcp, JSON.stringify({ result: { content: [{ type: 'text', text }] } }))
    expect((await client.execute(search('exa-mcp'))).results).toEqual([
      { title: '', url: 'https://example.com', content: 'Page content', sourceInput: 'hello' }
    ])
  })

  it('decodes standard multi-line SSE JSON without losing text paragraphs', async () => {
    const text = 'Title: Example\nURL: https://example.com\nText: First paragraph.\n\nSecond paragraph.'
    const result = JSON.stringify({ content: [{ type: 'text', text }] })
    const { client } = setup(exaMcp, `event: message\ndata: {\ndata: "result": ${result}\ndata: }\n\n`)
    expect((await client.execute(search('exa-mcp'))).results[0].content).toBe('First paragraph.\n\nSecond paragraph.')
  })

  it('fetches existing MCP page content without requiring an API key', async () => {
    const { client, requests } = setup(exaMcp, fixture('exa-mcp-fetch-response.txt'))
    const result = await client.execute({
      providerId: 'exa-mcp',
      capability: 'fetchUrls',
      input: 'https://example.com',
      config: { maxCharacters: 24_000 }
    })
    expect(result.results[0].content.length).toBeGreaterThan(0)
    expect(JSON.parse(requests[0].body!).params).toEqual({
      name: 'web_fetch_exa',
      arguments: { urls: ['https://example.com'], maxCharacters: 24_000 }
    })
    expect(new Headers(requests[0].headers).has('x-api-key')).toBe(false)
  })

  it('distinguishes explicit zero search hits from unreadable pages and malformed responses', async () => {
    const { client } = setup(exaMcp, JSON.stringify({ result: { content: [] } }))
    expect((await client.execute(search('exa-mcp'))).results).toEqual([])
    await expect(
      client.execute({ providerId: 'exa-mcp', capability: 'fetchUrls', input: 'https://example.com', config: {} })
    ).rejects.toMatchObject({ kind: 'invalid_response', code: 'empty_content' })
    await expect(setup(exaMcp, 'data: broken').client.execute(search('exa-mcp'))).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'mcp_invalid_response'
    })
  })

  it.each(['exa-mcp-zero-results-response.json', 'exa-mcp-zero-results-response.txt'])(
    'accepts successful zero search hits from %s without treating them as page content',
    async (name) => {
      const { client } = setup(exaMcp, fixture(name))
      expect((await client.execute(search('exa-mcp'))).results).toEqual([])
      await expect(
        client.execute({ providerId: 'exa-mcp', capability: 'fetchUrls', input: 'https://example.com', config: {} })
      ).rejects.toMatchObject({ kind: 'invalid_response', code: 'empty_content' })
    }
  )

  it('rejects unrecognized successful MCP search text', async () => {
    const { client } = setup(
      exaMcp,
      JSON.stringify({ result: { content: [{ type: 'text', text: 'Unexpected search response' }] } })
    )
    await expect(client.execute(search('exa-mcp'))).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'mcp_invalid_response'
    })
  })

  it('preserves MCP tool failures even when their text matches the zero-hit response', async () => {
    const response = JSON.parse(fixture('exa-mcp-zero-results-response.json'))
    response.result.isError = true
    const { client } = setup(exaMcp, JSON.stringify(response))
    await expect(client.execute(search('exa-mcp'))).rejects.toMatchObject({
      kind: 'provider',
      code: 'provider_error'
    })
  })

  it('reports a keyless free-tier rate-limit rejection as missing API key configuration', async () => {
    const text = 'Free MCP rate limit reached. Sign in with OAuth or add your own Exa API key to continue.'
    const { client } = setup(exaMcp, JSON.stringify({ result: { isError: true, content: [{ type: 'text', text }] } }))
    await expect(client.execute({ ...search('exa-mcp'), credentials: undefined })).rejects.toMatchObject({
      kind: 'configuration',
      code: 'api_key_missing'
    })
  })

  it('reports a keyless free-tier rejection in the JSON-RPC error frame the same way', async () => {
    const { client } = setup(
      exaMcp,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32000, message: 'Too many requests: the free MCP quota is exhausted. Add an API key.' }
      })
    )
    await expect(client.execute({ ...search('exa-mcp'), credentials: undefined })).rejects.toMatchObject({
      kind: 'configuration',
      code: 'api_key_missing'
    })
  })

  it('keeps a rate limit retryable when the request carried an API key', async () => {
    const text = 'Rate limit exceeded for this team. Try again shortly.'
    const { client } = setup(exaMcp, JSON.stringify({ result: { isError: true, content: [{ type: 'text', text }] } }))
    await expect(client.execute(search('exa-mcp'))).rejects.toMatchObject({
      kind: 'provider',
      code: 'provider_error'
    })
  })

  it('reports a content-policy refusal separately from other provider failures', async () => {
    const text =
      "web_search_exa error (403): Sorry, we've detected unsafe content and can't process your request. Contact support@exa.ai if you believe this is a mistake.\nTimestamp: 2026-12-18T13:08:47.488Z"
    const { client } = setup(exaMcp, JSON.stringify({ result: { isError: true, content: [{ type: 'text', text }] } }))
    await expect(client.execute(search('exa-mcp'))).rejects.toMatchObject({
      kind: 'provider',
      code: 'content_rejected',
      message: text
    })
  })

  it('does not treat every 403 as a content-policy refusal', async () => {
    const text = 'web_search_exa error (403): Invalid API key'
    const { client } = setup(exaMcp, JSON.stringify({ result: { isError: true, content: [{ type: 'text', text }] } }))
    await expect(client.execute(search('exa-mcp'))).rejects.toMatchObject({
      kind: 'provider',
      code: 'provider_error'
    })
  })

  it('keeps unrelated keyless provider failures retryable', async () => {
    const { client } = setup(
      exaMcp,
      JSON.stringify({ result: { isError: true, content: [{ type: 'text', text: 'Upstream service unavailable' }] } })
    )
    await expect(client.execute({ ...search('exa-mcp'), credentials: undefined })).rejects.toMatchObject({
      kind: 'provider',
      code: 'provider_error'
    })
  })
})

describe('failure and capability contracts', () => {
  it('does not enable additional capabilities through a package upgrade', async () => {
    const { transport, requests } = setup(exaMcp, '{}')
    const client = createWebSearchClient({
      transport,
      providers: [{ provider: exaMcp, capabilities: ['searchKeywords'] }]
    })
    await expect(
      client.execute({ providerId: 'exa-mcp', capability: 'fetchUrls', input: 'https://example.com', config: {} })
    ).rejects.toMatchObject({ kind: 'configuration', code: 'capability_unsupported' })
    expect(requests).toEqual([])
  })

  it('rejects missing credentials and explicit empty hosts before a network request', async () => {
    const { client, requests } = setup(tavily, '{}')
    await expect(client.execute({ ...search('tavily'), credentials: undefined })).rejects.toMatchObject({
      code: 'api_key_missing'
    })
    await expect(
      client.execute({ ...search('tavily'), capability: 'searchKeywords', config: { apiHost: '', maxResults: 4 } })
    ).rejects.toMatchObject({ code: 'api_host_missing' })
    expect(requests).toEqual([])
  })

  it('preserves provider failures even when success-only fields are missing', async () => {
    await expect(
      setup(bocha, JSON.stringify({ code: 401, msg: 'Invalid credential' })).client.execute(search('bocha'))
    ).rejects.toMatchObject({ kind: 'provider', providerCode: '401' })
    await expect(
      setup(exaMcp, JSON.stringify({ error: { code: -32000, message: 'Quota exhausted' } })).client.execute(
        search('exa-mcp')
      )
    ).rejects.toMatchObject({ kind: 'provider', providerCode: '-32000' })
  })

  it('preserves HTTP retry hints while redacting configured credentials', async () => {
    const { client } = setup(tavily, JSON.stringify({ message: 'Credential test-key rejected', code: 'quota' }), 429)
    try {
      await client.execute(search('tavily'))
      throw new Error('Expected an HTTP failure')
    } catch (error) {
      expect(error).toMatchObject({ kind: 'http', status: 429, retryAfter: '12', providerCode: 'quota' })
      expect(JSON.stringify(error)).not.toContain('test-key')
    }
  })

  it('truncates provider error text without emitting half a surrogate pair', async () => {
    const bounded = 'a'.repeat(499) + '😀'
    const providerError = await setup(querit, JSON.stringify({ error_code: 401, error_msg: bounded }))
      .client.execute(search('querit'))
      .catch((error) => error)
    expect(providerError).toMatchObject({ kind: 'provider', code: 'provider_error' })
    expect(providerError.message).toBe('a'.repeat(499))

    const httpError = await setup(querit, JSON.stringify({ error_msg: bounded }), 500)
      .client.execute(search('querit'))
      .catch((error) => error)
    expect(httpError).toMatchObject({ kind: 'http', status: 500 })
    expect(httpError.message).toBe(`querit request failed: HTTP 500 ${'a'.repeat(499)}`)
  })

  it('propagates cancellation before and after transport without returning partial results', async () => {
    const controller = new AbortController()
    const { client, requests } = setup(tavily, fixture('tavily-response.json'))
    controller.abort()
    await expect(client.execute({ ...search('tavily'), signal: controller.signal })).rejects.toMatchObject({
      kind: 'cancelled',
      name: 'AbortError'
    })
    expect(requests).toEqual([])
    const after = new AbortController()
    const delayed = createWebSearchClient({
      providers: [{ provider: tavily, capabilities: ['searchKeywords'] }],
      transport: {
        async request() {
          after.abort()
          return { status: 200, headers: {}, bodyText: fixture('tavily-response.json') }
        }
      }
    })
    await expect(delayed.execute({ ...search('tavily'), signal: after.signal })).rejects.toMatchObject({
      kind: 'cancelled'
    })
  })

  it('does not mistake an internal transport abort for caller cancellation', async () => {
    const client = createWebSearchClient({
      providers: [{ provider: tavily, capabilities: ['searchKeywords'] }],
      transport: {
        async request() {
          throw new WebSearchTransportError('cancelled', 'internal request stopped')
        }
      }
    })
    await expect(client.execute(search('tavily'))).rejects.toMatchObject({ kind: 'network', name: 'WebSearchError' })
  })

  it('rejects malformed successful JSON while accepting an explicit empty result set', async () => {
    const payload = { query: 'hello', request_id: 'request', response_time: 1, results: [] }
    expect((await setup(tavily, JSON.stringify(payload)).client.execute(search('tavily'))).results).toEqual([])
    await expect(
      setup(tavily, JSON.stringify({ ...payload, results: 'invalid' })).client.execute(search('tavily'))
    ).rejects.toMatchObject({ kind: 'invalid_response', code: 'schema_mismatch' })
  })

  it('keeps transport timeouts distinct from caller cancellation', async () => {
    const client = createWebSearchClient({
      providers: [{ provider: tavily, capabilities: ['searchKeywords'] }],
      transport: {
        async request() {
          throw new WebSearchTransportError('timeout', 'deadline')
        }
      }
    })
    await expect(client.execute(search('tavily'))).rejects.toMatchObject({ kind: 'timeout', name: 'TimeoutError' })
  })
})

describe('Yuanbao Search', () => {
  it('requests a supported count and decodes ranked pages with summary fallbacks and a local limit', async () => {
    const pages = [
      { title: 'Dynamic', url: 'https://example.com/1', content: 'Dynamic summary', passage: 'Standard summary' },
      { title: 'Standard', url: 'https://example.com/2', content: '', passage: 'Standard summary' },
      { title: 'No summary', url: 'https://example.com/3' },
      { title: 'Beyond limit', url: 'https://example.com/4' }
    ]
    const { client, requests } = setup(
      yuanbao,
      JSON.stringify({ Response: { Pages: pages.map((page) => JSON.stringify(page)) } })
    )
    const result = await client.execute({
      providerId: 'yuanbao',
      capability: 'searchKeywords',
      input: '元宝 & search',
      config: { maxResults: 3 },
      credentials: { apiKey: 'test-key' }
    })
    expect(requests[0]).toMatchObject({ url: 'https://api.wsa.cloud.tencent.com/SearchPro', method: 'POST' })
    expect(JSON.parse(requests[0].body!)).toEqual({ Query: '元宝 & search', Cnt: 10 })
    expect(new Headers(requests[0].headers).get('authorization')).toBe('Bearer test-key')
    expect(result.results).toEqual([
      { title: 'Dynamic', url: 'https://example.com/1', content: 'Dynamic summary', sourceInput: '元宝 & search' },
      { title: 'Standard', url: 'https://example.com/2', content: 'Standard summary', sourceInput: '元宝 & search' },
      { title: 'No summary', url: 'https://example.com/3', content: '', sourceInput: '元宝 & search' }
    ])
  })

  it.each([
    [1, 10],
    [10, 10],
    [11, 20],
    [21, 30],
    [31, 40],
    [41, 50],
    [50, 50],
    [100, 50]
  ])('maps a result limit of %i to the supported Cnt %i', async (maxResults, count) => {
    const { client, requests } = setup(yuanbao, JSON.stringify({ Response: { Pages: [] } }))
    await client.execute({ ...search('yuanbao'), capability: 'searchKeywords', config: { maxResults } })
    expect(JSON.parse(requests[0].body!)).toEqual({ Query: 'hello', Cnt: count })
  })

  it('sends at most five distinct valid exclusion domains', async () => {
    const { client, requests } = setup(yuanbao, JSON.stringify({ Response: { Pages: [] } }))
    await client.execute({
      ...search('yuanbao'),
      capability: 'searchKeywords',
      config: {
        maxResults: 12,
        excludeDomains: [
          ' QQ.COM ',
          'qq.com',
          'https://example.com/path',
          '/regex/',
          'qq.com|other.com',
          'sohu.com',
          'a.example',
          'b.example',
          'c.example',
          'd.example'
        ]
      }
    })
    expect(JSON.parse(requests[0].body!)).toEqual({
      Query: 'hello',
      Cnt: 20,
      Site: 'exclude:qq.com|sohu.com|a.example|b.example|c.example'
    })
  })

  it('can omit Cnt while retaining Site and the local result limit', async () => {
    const pages = [1, 2, 3].map((n) => JSON.stringify({ title: String(n), url: `https://example.com/${n}` }))
    const { client, requests } = setup(yuanbao, JSON.stringify({ Response: { Pages: pages } }))
    const result = await client.execute({
      ...search('yuanbao'),
      capability: 'searchKeywords',
      config: { maxResults: 2, useDefaultResultCount: true, excludeDomains: ['qq.com'] }
    })
    expect(JSON.parse(requests[0].body!)).toEqual({ Query: 'hello', Site: 'exclude:qq.com' })
    expect(result.results.map((item) => item.url)).toEqual(['https://example.com/1', 'https://example.com/2'])
  })

  it('omits Site when no exclusions can be represented as domains', async () => {
    const { client, requests } = setup(yuanbao, JSON.stringify({ Response: { Pages: [] } }))
    await client.execute({
      ...search('yuanbao'),
      capability: 'searchKeywords',
      config: { maxResults: 5, excludeDomains: ['*://*.qq.com/*', '/qq/'] }
    })
    expect(JSON.parse(requests[0].body!)).toEqual({ Query: 'hello', Cnt: 10 })
  })

  it('rejects Yuanbao-only count options for other providers before transport', async () => {
    const { client, requests } = setup(tavily, '{}')
    await expect(
      client.execute({
        ...search('tavily'),
        capability: 'searchKeywords',
        config: { maxResults: 5, useDefaultResultCount: true }
      })
    ).rejects.toMatchObject({ kind: 'configuration', code: 'option_unsupported' })
    expect(requests).toEqual([])
  })

  it.each(['UnauthorizedOperation', 'ResourceNotFound', 'ResourceUnavailable', 'RequestLimitExceeded'])(
    'surfaces %s without requiring Pages and redacts credentials',
    async (code) => {
      const { client } = setup(
        yuanbao,
        JSON.stringify({
          Response: { Error: { Code: code, Message: 'Failure for test-key' }, RequestId: 'req-test-key' }
        })
      )
      await expect(client.execute(search('yuanbao'))).rejects.toMatchObject({
        kind: 'provider',
        providerCode: code,
        requestId: 'req-[redacted]',
        message: 'Yuanbao search failed: ' + code + ': Failure for [redacted]'
      })
    }
  )

  it.each([
    ['{', 'invalid_json'],
    [JSON.stringify({ Response: {} }), 'schema_mismatch'],
    [JSON.stringify({ Response: { Pages: ['{'] } }), 'invalid_json'],
    [JSON.stringify({ Response: { Pages: [JSON.stringify({ title: 'No URL' })] } }), 'schema_mismatch']
  ])('rejects malformed responses: %s', async (body, code) => {
    await expect(setup(yuanbao, body).client.execute(search('yuanbao'))).rejects.toMatchObject({
      kind: 'invalid_response',
      code
    })
  })

  it('accepts explicit empty results and preserves proxy paths', async () => {
    const { client, requests } = setup(yuanbao, JSON.stringify({ Response: { Pages: [] } }))
    expect((await client.execute(search('yuanbao'))).results).toEqual([])
    expect(requests[0].url).toBe('https://service.example/proxy/SearchPro')
  })

  it('rejects missing credentials before sending a request', async () => {
    const { client, requests } = setup(yuanbao, JSON.stringify({ Response: { Pages: [] } }))
    await expect(client.execute({ ...search('yuanbao'), credentials: {} })).rejects.toMatchObject({
      kind: 'configuration',
      code: 'api_key_missing'
    })
    expect(requests).toEqual([])
  })

  it('keeps HTTP failures distinct from empty results', async () => {
    await expect(setup(yuanbao, '{}', 429).client.execute(search('yuanbao'))).rejects.toMatchObject({
      kind: 'http',
      status: 429
    })
  })
})
