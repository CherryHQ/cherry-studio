import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'

import { describe, expect, it } from 'vitest'

import { createWebSearchClient } from '../createWebSearchClient'
import { scrapedo } from '../providers/scrapedo'
import type { WebSearchFetchUrlsCall, WebSearchHttpRequest, WebSearchKeywordsCall } from '../types'
import { WebSearchError, WebSearchTransportError } from '../WebSearchError'

const API_KEY = 'scrapedo-test-key &+/=%'
const KEY_FORMS = [API_KEY, encodeURIComponent(API_KEY), new URLSearchParams({ '': API_KEY }).toString().slice(1)]
const PAGE_URL = 'https://example.com/article?a=1&b=2'

const searchCall: WebSearchKeywordsCall = {
  providerId: 'scrapedo',
  capability: 'searchKeywords',
  input: 'a&b c',
  config: { apiHost: 'https://service.example/proxy', maxResults: 4 },
  credentials: { apiKey: API_KEY }
}
const fetchCall: WebSearchFetchUrlsCall = {
  providerId: 'scrapedo',
  capability: 'fetchUrls',
  input: PAGE_URL,
  config: { apiHost: 'https://service.example/proxy' },
  credentials: { apiKey: API_KEY }
}

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
}

type FakeResponse = { body: string; status?: number; contentType?: string; converted?: boolean }

function setup(respond: (request: WebSearchHttpRequest) => FakeResponse) {
  const requests: WebSearchHttpRequest[] = []
  const client = createWebSearchClient({
    providers: [{ provider: scrapedo, capabilities: ['searchKeywords', 'fetchUrls'] }],
    transport: {
      async request(request) {
        requests.push(request)
        const { body, status = 200, contentType, converted } = respond(request)
        const headers: Record<string, string> = contentType ? { 'content-type': contentType } : {}
        if (converted) headers['scrape.do-output'] = 'markdown'
        return { status, headers, bodyText: body }
      }
    }
  })
  return { client, requests }
}

async function fetchPage(body: string, contentType = 'text/markdown', converted = contentType === 'text/markdown') {
  const { results } = await setup(() => ({ body, contentType, converted })).client.execute(fetchCall)
  return results[0]
}

function expectNoKey(error: unknown) {
  expect(error).toBeInstanceOf(WebSearchError)
  const exposed = [String(error), JSON.stringify(error), inspect(error, { depth: null, showHidden: true })].join('\n')
  for (const form of KEY_FORMS) expect(exposed).not.toContain(form)
}

describe('Scrape.do search', () => {
  it('sends the key and query as URL parameters and maps results to page URLs', async () => {
    const { client, requests } = setup(() => ({ body: fixture('scrapedo-search-response.json') }))
    const { results } = await client.execute(searchCall)
    const url = new URL(requests[0].url)
    expect(url.origin + url.pathname).toBe('https://service.example/proxy/plugin/google/search/light')
    expect(Object.fromEntries(url.searchParams)).toEqual({ token: API_KEY, q: 'a&b c' })
    expect(requests[0]).toMatchObject({ method: 'GET', headers: { Accept: 'application/json' } })
    expect(requests[0].body).toBeUndefined()
    expect(results.map((item) => item.url)).toEqual([
      'https://cherryai.com/',
      'https://github.com/cherryhq/cherry-studio',
      'https://docs.cherryai.com.cn/docs/en-us'
    ])
    expect(results[0]).toEqual({
      title: 'Cherry Studio - Open Source AI Desktop Workspace',
      url: 'https://cherryai.com/',
      content: expect.stringMatching(/^“An excellent AI studio offering numerous possibilities/),
      sourceInput: 'a&b c'
    })
  })

  it('skips results without a usable URL before applying maxResults', async () => {
    const body = JSON.stringify({
      results: [
        { title: 'No URL', content: 'x' },
        { title: 'Bad URL', url: 'https://', content: 'x' },
        { title: 'Other scheme', url: 'javascript:alert(1)', content: 'x' },
        { url: ' https://example.com/one ', description: ' Page summary ' },
        { title: ' Two ', url: 'https://example.com/two', content: null },
        { title: 'Three', url: 'https://example.com/three', content: 'x' }
      ]
    })
    const { client } = setup(() => ({ body }))
    const { results } = await client.execute({ ...searchCall, config: { ...searchCall.config, maxResults: 2 } })
    expect(results).toEqual([
      { title: '', url: 'https://example.com/one', content: 'Page summary', sourceInput: 'a&b c' },
      { title: 'Two', url: 'https://example.com/two', content: '', sourceInput: 'a&b c' }
    ])
  })

  it('accepts an empty result list and rejects a payload without one', async () => {
    const empty = setup(() => ({ body: JSON.stringify({ query: 'x', credits_used: 10, results: [] }) }))
    expect((await empty.client.execute(searchCall)).results).toEqual([])
    const unknown = setup(() => ({ body: JSON.stringify({ query: 'x' }) }))
    await expect(unknown.client.execute(searchCall)).rejects.toMatchObject({
      kind: 'invalid_response',
      code: 'schema_mismatch'
    })
  })
})

describe('Scrape.do page fetch', () => {
  it('requests Markdown for the encoded page URL and lifts the title out of the header block', async () => {
    const { client, requests } = setup(() => ({
      body: fixture('scrapedo-fetch-response.md'),
      contentType: 'text/markdown',
      converted: true
    }))
    const { results } = await client.execute(fetchCall)
    const url = new URL(requests[0].url)
    expect(url.origin + url.pathname).toBe('https://service.example/proxy/')
    expect(Object.fromEntries(url.searchParams)).toEqual({ token: API_KEY, url: PAGE_URL, output: 'markdown' })
    expect(requests[0].method).toBe('GET')
    expect(results).toEqual([
      {
        title: 'Example Domain',
        content:
          'This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.',
        url: PAGE_URL,
        sourceInput: PAGE_URL
      }
    ])
  })

  it.each([
    [
      'CRLF line ends and a BOM',
      '\uFEFF- Meta: name: a, content: b\r\n- Title: T\r\n\r\ntext\r\nmore',
      'T',
      'text\nmore'
    ],
    ['escaped title', '- Title: \\[A\\] \\| B\\_c\n\ntext', '[A] | B_c', 'text'],
    [
      'title between meta lines',
      '- Meta: charset: utf-8\n- Title: T\n- Meta: name: a, content: b\n\ntext',
      'T',
      'text'
    ],
    ['meta value with a line break', '- Meta: name: a, content: one\ntwo\n- Title: T\n\ntext', 'T', 'text']
  ])('reads a header block with %s', async (_name, body, title, content) => {
    expect(await fetchPage(body)).toMatchObject({ title, content })
  })

  it.each([
    ['no header block', '# Heading\n\ntext'],
    ['an ordinary list first', '- one\n- two\n\ntext'],
    ['a title line later in the page', 'text\n\n- Title: T\n\nmore']
  ])('keeps the whole text and falls back to the URL as title with %s', async (_name, body) => {
    expect(await fetchPage(body)).toMatchObject({ title: PAGE_URL, content: body })
  })

  it.each([
    ['starts with a title entry', '- Title: Engineer\n- Salary: 100k\n\nApply now', undefined],
    ['follows the header block', '- Title: T\n\n- Title: Engineer\n- Meta: free text\n\nmore', '- Title: T\n\n'],
    [
      'follows a block without a title',
      '- Meta: charset: utf-8\n\nIntro\n\n- Title: Engineer\n\nmore',
      '- Meta: charset: utf-8\n\n'
    ],
    ['looks like a meta line', '- Title: T\n\nIntro\n\n- Meta: name: description\n\nmore', '- Title: T\n\n']
  ])('does not drop a list of the page that %s', async (_name, body, header) => {
    expect((await fetchPage(body)).content).toBe(body.slice(header?.length ?? 0))
  })

  it('keeps the text after the first blank line even when a meta value holds that blank line', async () => {
    const { content } = await fetchPage('- Meta: name: a, content: one\n\ntwo\n- Title: T\n\ntext')
    expect(content).toBe('two\n- Title: T\n\ntext')
  })

  it.each(['', ' \n', '- Meta: name: a, content: b\n- Title: App', '- Title: App\n\n'])(
    'reports a page without text as an error: %j',
    async (body) => {
      await expect(fetchPage(body)).rejects.toMatchObject({ kind: 'invalid_response', code: 'empty_content' })
    }
  )

  it.each(['application/pdf; qs=0.001', 'image/png', 'application/octet-stream'])(
    'rejects %s files instead of returning their bytes as text',
    async (contentType) => {
      await expect(fetchPage('%PDF-1.4 bytes', contentType)).rejects.toMatchObject({
        kind: 'invalid_response',
        code: 'unsupported_content_type'
      })
    }
  )

  it.each(['text/plain; charset=utf-8', 'application/json', 'application/atom+xml'])(
    'returns %s responses as text',
    async (contentType) => {
      expect((await fetchPage('{"a":1}', contentType)).content).toBe('{"a":1}')
    }
  )

  it.each([
    [
      'entries that look like a header block',
      '- Title: Engineer\n- Meta: salary: USD 100k\n- Apply now\n\nDeadline tomorrow'
    ],
    ['a single title line', '- Title: Engineer']
  ])('keeps the whole text of a file that was not converted from HTML with %s', async (_name, body) => {
    for (const contentType of ['text/plain; charset=utf-8', 'text/markdown']) {
      expect(await fetchPage(body, contentType, false)).toMatchObject({ title: PAGE_URL, content: body })
    }
  })
})

describe.each([
  ['search', searchCall],
  ['fetch', fetchCall]
] as const)('Scrape.do %s failures', (_name, call) => {
  it.each([400, 401, 404, 429, 500, 502, 510])(
    'reports HTTP %d without exposing the key held by the request URL',
    async (status) => {
      const { client } = setup((request) => ({
        status,
        body: JSON.stringify({ message: `Rejected ${request.url} ${KEY_FORMS.join(' ')}`, code: API_KEY })
      }))
      const error = await client.execute(call).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ kind: 'http', status, message: expect.stringContaining('token=[redacted]') })
      expectNoKey(error)
    }
  )

  it('reports the status when a rejected key returns the Scrape.do error shape', async () => {
    const body = JSON.stringify({ StatusCode: 401, Message: ['Scrape.do API Token is inactive or incorrect.'] })
    const { client } = setup(() => ({ status: 401, body }))
    await expect(client.execute(call)).rejects.toMatchObject({ kind: 'http', status: 401 })
  })

  it.each(['network', 'timeout', 'invalid_response', 'unknown'] as const)(
    'reports a %s transport failure without exposing the key held by the request URL',
    async (kind) => {
      let sentUrl = ''
      const client = createWebSearchClient({
        providers: [{ provider: scrapedo, capabilities: ['searchKeywords', 'fetchUrls'] }],
        transport: {
          async request({ url }) {
            sentUrl = url
            throw new WebSearchTransportError(kind, `Failed to load ${url}`, { cause: new Error(url) })
          }
        }
      })
      const error = await client.execute(call).catch((caught: unknown) => caught)
      expect(sentUrl).toContain(KEY_FORMS[2])
      expect(error).toMatchObject({ kind })
      expectNoKey(error)
    }
  )

  it('does not attach a cancellation reason that holds the key', async () => {
    const { client } = setup(() => ({ body: '{}' }))
    const signal = AbortSignal.abort(new Error(KEY_FORMS.join(' ')))
    const error = await client.execute({ ...call, signal }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'cancelled' })
    expectNoKey(error)
  })

  it('requires a key before sending a request', async () => {
    const { client, requests } = setup(() => ({ body: '{}' }))
    await expect(client.execute({ ...call, credentials: undefined })).rejects.toMatchObject({ code: 'api_key_missing' })
    expect(requests).toEqual([])
  })
})
