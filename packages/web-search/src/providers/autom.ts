import * as z from 'zod'

import { WEB_SEARCH_PROVIDER_CATALOG } from '../catalog'
import { apiUrl, protocolError, requestJson } from '../protocols/http'
import type { WebSearchProviderModule } from '../types'
import { isHttpUrl } from '../validation'

const AUTOM_ENGINES = ['google', 'bing', 'brave', 'duckduckgo', 'yahoo'] as const

const AutomSearchResponseSchema = z.object({
  organic_results: z
    .array(
      z.object({
        title: z.string().nullish(),
        snippet: z.string().nullish(),
        link: z.string().nullish()
      })
    )
    .nullish()
})

function selectEngine(engines: readonly string[] | undefined): (typeof AUTOM_ENGINES)[number] {
  const requested = engines?.map((engine) => engine.trim().toLowerCase()).find(Boolean)
  return AUTOM_ENGINES.find((engine) => engine === requested) ?? 'google'
}

export const autom: WebSearchProviderModule = {
  metadata: WEB_SEARCH_PROVIDER_CATALOG.autom,
  async execute(context) {
    const { call } = context
    if (call.capability !== 'searchKeywords') throw new TypeError('Expected keyword search')
    const engine = selectEngine(call.config.engines)
    // Only the query is sent: Bing rejects `page`, and country/language names differ per engine.
    const params = new URLSearchParams({ query: call.input })
    const payload = await requestJson(
      context,
      {
        url: `${apiUrl(context.apiHost, `/v1/${engine}/search`)}?${params}`,
        method: 'GET',
        headers: { Accept: 'application/json', 'x-api-key': call.credentials?.apiKey || '' }
      },
      AutomSearchResponseSchema,
      (body) => {
        const error = (body as { error?: unknown } | null)?.error
        if (typeof error === 'string' && error.trim()) throw protocolError(context, 'provider_error', error)
      }
    )
    return (payload.organic_results ?? [])
      .map((item) => ({ ...item, link: item.link?.trim() ?? '' }))
      .filter((item) => isHttpUrl(item.link))
      .slice(0, call.config.maxResults)
      .map((item) => ({
        title: item.title?.trim() || new URL(item.link).hostname,
        content: item.snippet?.trim() || '',
        url: item.link,
        sourceInput: call.input
      }))
  }
}
