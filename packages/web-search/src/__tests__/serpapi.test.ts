import { inspect } from 'node:util'

import { describe, expect, it, vi } from 'vitest'

import { createWebSearchClient } from '../createWebSearchClient'
import { serpapi } from '../providers/serpapi'
import type { WebSearchHttpRequest, WebSearchKeywordsCall, WebSearchTransport } from '../types'
import { WebSearchError, WebSearchTransportError } from '../WebSearchError'

const apiKey = 'test-key &+/=%'
const encodedKey = new URLSearchParams({ api_key: apiKey }).toString().slice('api_key='.length)
const echoedKey = `${apiKey} ${encodedKey} ${encodeURIComponent(apiKey)}`
const call = {
  providerId: 'serpapi',
  capability: 'searchKeywords',
  input: 'C# & cherry studio',
  config: { maxResults: 1 },
  credentials: { apiKey }
} satisfies WebSearchKeywordsCall

function setup(request: WebSearchTransport['request']) {
  const transport = { request: vi.fn(request) }
  const client = createWebSearchClient({
    transport,
    providers: [{ provider: serpapi, capabilities: ['searchKeywords'] }]
  })
  return { client, transport }
}

function withResponse(payload: unknown, status = 200) {
  return setup(async () => ({
    status,
    headers: { 'retry-after': '10', 'x-request-id': echoedKey },
    bodyText: JSON.stringify(payload)
  }))
}

function expectSafeError(error: unknown) {
  expect(error).toBeInstanceOf(WebSearchError)
  const searchError = error as WebSearchError
  expect(searchError.cause).toBeUndefined()
  const diagnostics = `${searchError.message}\n${searchError.stack}\n${inspect(searchError)}\n${JSON.stringify(searchError)}`
  for (const secret of [apiKey, encodedKey, encodeURIComponent(apiKey)]) {
    expect(diagnostics).not.toContain(secret)
  }
}

describe('SerpApi keyword search', () => {
  it('sends a GET to SerpApi with Google, attribution, and the query key, then maps and caps organic results', async () => {
    const { client, transport } = withResponse({
      search_metadata: { status: 'Success' },
      organic_results: [
        { title: 'No link' },
        { title: ' Cherry Studio ', link: 'https://example.com/cherry', snippet: ' A search snippet ' },
        { title: 'Extra', link: 'https://example.com/extra' }
      ]
    })

    const result = await client.execute(call)
    const request = transport.request.mock.calls[0][0]
    const url = new URL(request.url)
    expect(`${url.origin}${url.pathname}`).toBe('https://serpapi.com/search')
    expect(request.method).toBe('GET')
    expect(request.body).toBeUndefined()
    expect(new Headers(request.headers).has('authorization')).toBe(false)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      engine: 'google',
      q: call.input,
      source: 'cherry-studio',
      api_key: apiKey
    })
    expect(result.results).toEqual([
      {
        title: 'Cherry Studio',
        url: 'https://example.com/cherry',
        content: 'A search snippet',
        sourceInput: call.input
      }
    ])
  })

  it('uses the configured engine without forwarding the key to an endpoint override', async () => {
    const { client, transport } = withResponse({ organic_results: [] })
    await client.execute({
      ...call,
      config: { ...call.config, engine: ' bing ', apiHost: 'https://elsewhere.invalid' }
    })
    const url = new URL(transport.request.mock.calls[0][0].url)
    expect(`${url.origin}${url.pathname}`).toBe('https://serpapi.com/search')
    expect(url.searchParams.get('engine')).toBe('bing')
  })

  it('returns an empty result set when a successful response reports no results', async () => {
    const { client } = withResponse({
      search_metadata: { status: 'Success' },
      error: "Google hasn't returned any results for this query."
    })
    await expect(client.execute(call)).resolves.toMatchObject({ results: [] })
  })

  it.each([401, 429])('preserves HTTP %i without exposing reflected credentials', async (status) => {
    const { client } = withResponse({ error: echoedKey, code: encodedKey }, status)
    const error = await client.execute(call).catch((error: unknown) => error)
    expect(error).toMatchObject({ kind: 'http', status })
    expectSafeError(error)
  })

  it('reports non-success provider errors instead of swallowing them as empty results', async () => {
    const { client } = withResponse({ search_metadata: { status: 'Error' }, error: echoedKey })
    const error = await client.execute(call).catch((error: unknown) => error)
    expect(error).toMatchObject({ kind: 'provider', code: 'serpapi_error' })
    expectSafeError(error)
  })

  it('preserves a timeout without attaching the credential-bearing transport error', async () => {
    const { client, transport } = setup(async (request: WebSearchHttpRequest) => {
      throw new WebSearchTransportError('timeout', `Timed out requesting ${request.url}`, {
        cause: new Error(echoedKey)
      })
    })
    const error = await client.execute({ ...call, timeoutMs: 1200 }).catch((error: unknown) => error)
    expect(transport.request.mock.calls[0][0].timeoutMs).toBe(1200)
    expect(error).toMatchObject({ kind: 'timeout', code: 'request_timeout' })
    expectSafeError(error)
  })

  it('does not propagate a credential-bearing cancellation reason', async () => {
    const { client, transport } = withResponse({})
    const error = await client
      .execute({ ...call, signal: AbortSignal.abort(new Error(echoedKey)) })
      .catch((error: unknown) => error)
    expect(transport.request).not.toHaveBeenCalled()
    expect(error).toMatchObject({ kind: 'cancelled', code: 'request_cancelled' })
    expectSafeError(error)
  })
})
