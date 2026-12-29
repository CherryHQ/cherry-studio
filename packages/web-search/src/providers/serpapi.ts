import * as z from 'zod'

import { WEB_SEARCH_PROVIDER_CATALOG } from '../catalog'
import { protocolError, requestJson } from '../protocols/http'
import type { WebSearchProviderModule, WebSearchResult } from '../types'

const SerpApiErrorResponseSchema = z.object({
  search_metadata: z.object({ status: z.string() }).optional(),
  error: z.string()
})

const SerpApiSearchResponseSchema = z.union([
  SerpApiErrorResponseSchema,
  z.object({
    error: z.undefined().optional(),
    organic_results: z
      .array(
        z.object({
          title: z.string().nullish(),
          snippet: z.string().nullish(),
          link: z.string().nullish()
        })
      )
      .default([])
  })
])

export const serpapi: WebSearchProviderModule = {
  metadata: WEB_SEARCH_PROVIDER_CATALOG.serpapi,
  async execute(context) {
    const { call } = context
    if (call.capability !== 'searchKeywords') throw new TypeError('Expected keyword search')
    const params = new URLSearchParams({
      engine: call.config.engine?.trim() || 'google',
      q: call.input,
      source: 'cherry-studio',
      api_key: call.credentials?.apiKey?.trim() ?? ''
    })
    const payload = await requestJson(
      context,
      { url: `${context.apiHost}?${params}`, method: 'GET' },
      SerpApiSearchResponseSchema
    )
    if (payload.error !== undefined) {
      if (payload.search_metadata?.status === 'Success') return []
      throw protocolError(context, 'serpapi_error', 'SerpApi reported a search error')
    }
    const results: WebSearchResult[] = []
    for (const item of payload.organic_results) {
      if (!item.link) continue
      results.push({
        title: item.title?.trim() || '',
        content: item.snippet?.trim() || '',
        url: item.link,
        sourceInput: call.input
      })
      if (results.length === call.config.maxResults) break
    }
    return results
  }
}
