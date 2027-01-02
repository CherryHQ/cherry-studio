import { afterEach, describe, expect, it, vi } from 'vitest'

import { WebSearchError } from '@cherrystudio/web-search'
import type * as WebSearchModule from '@main/services/webSearch'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }
}))

const { searchKeywordsMock } = vi.hoisted(() => ({
  searchKeywordsMock: vi.fn<() => Promise<{ results: Array<{ title: string; url: string; content: string }> }>>()
}))
vi.mock('@main/services/webSearch', async (importOriginal) => {
  const actual = await importOriginal<typeof WebSearchModule>()
  return {
    ...actual,
    webSearchService: { searchKeywords: searchKeywordsMock }
  }
})

import { WebSearchConfigError } from '@main/services/webSearch'

import { searchWeb, WEB_CONTENT_REJECTED_NOTE, WEB_LOOKUP_ERROR_NOTE, webLookupModelOutput } from '../webLookup'

const exaCall = { providerId: 'exa-mcp', capability: 'searchKeywords' } as const
const refusal = new WebSearchError({
  ...exaCall,
  kind: 'provider',
  code: 'content_rejected',
  message: "Sorry, we've detected unsafe content and can't process your request."
})
const unavailable = new WebSearchError({
  ...exaCall,
  kind: 'http',
  code: 'http_error',
  status: 503,
  message: 'exa-mcp request failed: HTTP 503'
})

afterEach(() => vi.restoreAllMocks())

describe('searchWeb', () => {
  it('assigns disjoint id sets across calls', async () => {
    const results = [{ title: 'a', url: 'https://a.com', content: 'A' }]
    searchKeywordsMock.mockResolvedValue({ results })
    const first = (await searchWeb('q1')) as Array<{ id: string }>
    const second = (await searchWeb('q2')) as Array<{ id: string }>
    expect(first[0].id).not.toBe(second[0].id)
  })

  it('keeps the error shape on lookup failure', async () => {
    searchKeywordsMock.mockRejectedValueOnce(new Error('provider down'))
    expect(await searchWeb('query')).toEqual({ error: 'provider down', retryable: true })
  })

  it('does not ask the model to retry a content-policy refusal', async () => {
    searchKeywordsMock.mockRejectedValueOnce(refusal)
    const output = await searchWeb('query')
    expect(output).toEqual({ error: refusal.message, retryable: false, reason: 'content_rejected' })
    expect(webLookupModelOutput(output)).toEqual({ type: 'text', value: WEB_CONTENT_REJECTED_NOTE })
  })

  it('keeps a provider outage retryable', async () => {
    searchKeywordsMock.mockRejectedValueOnce(unavailable)
    const output = await searchWeb('query')
    expect(output).toEqual({ error: unavailable.message, retryable: true })
    expect(webLookupModelOutput(output)).toEqual({ type: 'text', value: WEB_LOOKUP_ERROR_NOTE })
  })

  it('treats a refused fallback as final when the primary provider is misconfigured', async () => {
    const misconfigured = new WebSearchConfigError('api_key_missing', 'API key is required for provider tavily')
    searchKeywordsMock.mockRejectedValueOnce(new AggregateError([misconfigured, refusal], 'Web search failed'))
    expect(await searchWeb('query')).toMatchObject({ retryable: false, reason: 'content_rejected' })
  })

  it('stays retryable when the primary provider failed transiently before the refused fallback', async () => {
    searchKeywordsMock.mockRejectedValueOnce(new AggregateError([unavailable, refusal], 'Web search failed'))
    expect(await searchWeb('query')).toEqual({ error: 'Web search failed', retryable: true })
  })
})
