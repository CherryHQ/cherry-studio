import * as z from 'zod'

import { WEB_SEARCH_PROVIDER_CATALOG } from '../catalog'
import { apiUrl, invalidResponse, protocolError, requestJson } from '../protocols/http'
import type { WebSearchProviderModule } from '../types'

const TinyFishSearchResponseSchema = z.object({
  results: z
    .array(
      z.looseObject({
        title: z.string().nullish(),
        snippet: z.string().nullish(),
        url: z.string().nullish(),
        site_name: z.string().nullish()
      })
    )
    .default([])
})

const TinyFishFetchResponseSchema = z.object({
  results: z
    .array(
      z.looseObject({
        url: z.string().nullish(),
        final_url: z.string().nullish(),
        title: z.string().nullish(),
        text: z.string().nullish()
      })
    )
    .default([]),
  errors: z
    .array(
      z.looseObject({
        url: z.string().nullish(),
        error: z.string().nullish(),
        status: z.number().nullish()
      })
    )
    .default([])
})

const DomainSchema = z.string().regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)

// TinyFish's exclude_domains takes bare domains (the host maps blocklist rules to them first)
// and answers 400 when the comma-separated list is longer than 1,000 characters.
const MAX_EXCLUDE_DOMAINS_LENGTH = 1000

function toExcludeDomainsParam(domains: readonly string[] | undefined): string | undefined {
  const accepted: string[] = []
  let length = 0
  for (const raw of domains ?? []) {
    const domain = raw.trim().toLowerCase()
    if (!DomainSchema.safeParse(domain).success || accepted.includes(domain)) continue
    const next = length + (accepted.length ? 1 : 0) + domain.length
    // Stop at a whole-domain boundary; the host still filters the full list locally.
    if (next > MAX_EXCLUDE_DOMAINS_LENGTH) break
    accepted.push(domain)
    length = next
  }
  return accepted.length ? accepted.join(',') : undefined
}

// X-TF-Client-Name tells TinyFish which app sent the call; it carries no user data.
function tinyfishHeaders(apiKey: string | undefined): Record<string, string> {
  return {
    Accept: 'application/json',
    'X-TF-Client-Name': 'cherry-studio',
    ...(apiKey ? { 'X-API-Key': apiKey } : {})
  }
}

export const tinyfish: WebSearchProviderModule = {
  metadata: WEB_SEARCH_PROVIDER_CATALOG.tinyfish,
  async execute(context) {
    const { call } = context
    const headers = tinyfishHeaders(call.credentials?.apiKey)
    if (call.capability === 'searchKeywords') {
      const url = new URL(apiUrl(context.apiHost, '/'))
      url.searchParams.set('query', call.input)
      const excludeDomains = toExcludeDomainsParam(call.config.excludeDomains)
      if (excludeDomains) url.searchParams.set('exclude_domains', excludeDomains)
      const payload = await requestJson(
        context,
        { url: url.toString(), method: 'GET', headers },
        TinyFishSearchResponseSchema
      )
      return payload.results.slice(0, call.config.maxResults).flatMap((item) => {
        const resultUrl = item.url?.trim()
        return resultUrl
          ? [
              {
                title: item.title?.trim() || item.site_name?.trim() || resultUrl,
                content: item.snippet?.trim() || '',
                url: resultUrl,
                sourceInput: call.input
              }
            ]
          : []
      })
    }
    const target = call.input.trim()
    const payload = await requestJson(
      context,
      {
        url: apiUrl(context.apiHost, '/'),
        method: 'POST',
        headers,
        body: { urls: [target], format: 'markdown' }
      },
      TinyFishFetchResponseSchema
    )
    // Fetch answers 200 for the request and reports a page that could not be read in errors[].
    const failure = payload.errors[0]
    if (!payload.results.length && failure) {
      throw protocolError(
        context,
        'page_fetch_failed',
        `TinyFish could not fetch page content for ${target}`,
        failure.error ?? undefined
      )
    }
    const page = payload.results[0]
    const content = page?.text?.trim()
    if (!content) throw invalidResponse(context, 'empty_content', 'TinyFish fetch returned empty content')
    return [
      {
        title: page.title?.trim() || target,
        content,
        url: page.final_url || page.url || target,
        sourceInput: call.input
      }
    ]
  }
}
