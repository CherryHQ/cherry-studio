import * as z from 'zod'

import { WEB_SEARCH_PROVIDER_CATALOG } from '../catalog'
import { apiUrl, bearer, protocolError, requestJson } from '../protocols/http'
import type { ProtocolContext, WebSearchProviderModule } from '../types'

const BowmarkFailureSchema = z.object({ ok: z.literal(false), error: z.string().nullish() })

const BowmarkSearchResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    result: z.object({
      results: z.array(
        z.object({
          title: z.string().nullish(),
          snippet: z.string().nullish(),
          url: z.string()
        })
      )
    })
  }),
  BowmarkFailureSchema
])

// Only a well-formed `ok: false` envelope is a provider error. Anything else
// falls through to the shared schema validation, which reports `invalid_response`.
function checkBowmarkError(context: ProtocolContext, value: unknown): void {
  const parsed = BowmarkFailureSchema.safeParse(value)
  if (!parsed.success) return
  throw protocolError(context, 'provider_error', parsed.data.error || 'Bowmark reported a failure')
}

export const bowmark: WebSearchProviderModule = {
  metadata: WEB_SEARCH_PROVIDER_CATALOG['bowmark'],
  async execute(context) {
    const { call } = context
    if (call.capability !== 'searchKeywords') throw new TypeError('Expected keyword search')
    const script = `return await bowmark.search.web(${JSON.stringify({
      query: call.input,
      limit: call.config.maxResults
    })})`
    const payload = await requestJson(
      context,
      {
        url: apiUrl(context.apiHost, '/v1/run'),
        method: 'POST',
        headers: bearer(context),
        body: { script }
      },
      BowmarkSearchResponseSchema,
      (value) => checkBowmarkError(context, value)
    )
    if (!payload.ok) throw protocolError(context, 'provider_error', payload.error || 'Bowmark reported a failure')
    return payload.result.results.slice(0, call.config.maxResults).map((item) => ({
      title: item.title?.trim() || '',
      content: item.snippet?.trim() || '',
      url: item.url.trim(),
      sourceInput: call.input
    }))
  }
}
