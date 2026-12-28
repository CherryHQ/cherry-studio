// Brave Search MCP Server
// port https://github.com/modelcontextprotocol/servers/blob/main/src/brave-search/index.ts

import { McpServer } from '@modelcontextprotocol/server'
import { net } from 'electron'
import * as z from 'zod'

const WEB_SEARCH_DESCRIPTION =
  'Search the web with Brave for news, current events, and broad research. Up to 20 results per call.'

const WebSearchArgsSchema = z.object({
  query: z.string().describe('Search query (max 400 chars, 50 words)'),
  count: z.number().default(10).describe('Number of results (1-20, default 10)'),
  offset: z.number().default(0).describe('Pagination offset (max 9, default 0)')
})

const LOCAL_SEARCH_DESCRIPTION =
  'Search local businesses and places (name, address, rating, hours). Falls back to web search when empty.'

const LocalSearchArgsSchema = z.object({
  query: z.string().describe("Local search query (e.g. 'pizza near Central Park')"),
  count: z.number().default(5).describe('Number of results (1-20, default 5)')
})

const RATE_LIMIT = {
  perSecond: 1,
  perMonth: 15000
}

const requestCount = {
  second: 0,
  month: 0,
  lastReset: Date.now()
}

function checkRateLimit() {
  const now = Date.now()
  if (now - requestCount.lastReset > 1000) {
    requestCount.second = 0
    requestCount.lastReset = now
  }
  if (requestCount.second >= RATE_LIMIT.perSecond || requestCount.month >= RATE_LIMIT.perMonth) {
    throw new Error('Rate limit exceeded')
  }
  requestCount.second++
  requestCount.month++
}

interface BraveSearchResults {
  web?: { results?: Array<{ title?: string; description?: string; url?: string }> }
  locations?: { results?: BraveLocation[] }
}

interface OpeningHoursEntry {
  full_name: string
  opens: string
  closes: string
}

interface BraveLocation {
  title: string
  description?: string
  postal_address?: {
    displayAddress?: string
    streetAddress?: string
    addressLocality?: string
    addressRegion?: string
    postalCode?: string
  }
  contact?: { telephone?: string }
  rating?: { ratingValue?: number; reviewCount?: number }
  price_range?: string
  opening_hours?: { days?: OpeningHoursEntry[][]; current_day?: OpeningHoursEntry[] }
}

async function fetchSearchResults(
  apiKey: string,
  query: string,
  count: number,
  params: Record<string, string>
): Promise<BraveSearchResults> {
  checkRateLimit()
  const url = new URL('https://api.search.brave.com/res/v1/web/search')
  url.search = new URLSearchParams({ q: query, count: String(Math.min(count, 20)), ...params }).toString()
  const response = await net.fetch(url.toString(), {
    headers: {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip',
      'X-Subscription-Token': apiKey
    }
  })
  if (!response.ok) {
    throw new Error(`Brave API error: ${response.status} ${response.statusText}\n${await response.text()}`)
  }
  return response.json()
}

function formatWebResults(data: BraveSearchResults): string {
  return (data.web?.results ?? [])
    .map((r) => `Title: ${r.title || ''}\nDescription: ${r.description || ''}\nURL: ${r.url || ''}`)
    .join('\n\n')
}

function formatLocation(poi: BraveLocation): string {
  const address = poi.postal_address
  const addressText =
    address?.displayAddress ||
    [address?.streetAddress, address?.addressLocality, address?.addressRegion, address?.postalCode]
      .filter(Boolean)
      .join(', ')
  const week = poi.opening_hours?.days?.flat()
  const hours = week?.length ? week : poi.opening_hours?.current_day

  return `Name: ${poi.title}
Address: ${addressText || 'N/A'}
Phone: ${poi.contact?.telephone || 'N/A'}
Rating: ${poi.rating?.ratingValue ?? 'N/A'} (${poi.rating?.reviewCount ?? 0} reviews)
Price Range: ${poi.price_range || 'N/A'}
Hours: ${hours?.map((day) => `${day.full_name} ${day.opens}-${day.closes}`).join(', ') || 'N/A'}
Description: ${poi.description || 'No description available'}`
}

export function createBraveSearchServer(apiKey: string): McpServer {
  if (!apiKey) throw new Error('BRAVE_API_KEY is required for Brave Search MCP server')
  const server = new McpServer({ name: 'brave-search-server', version: '0.1.0' })

  server.registerTool(
    'brave_web_search',
    { title: 'Search the web with Brave', description: WEB_SEARCH_DESCRIPTION, inputSchema: WebSearchArgsSchema },
    async ({ query, count, offset }) => {
      const results = await fetchSearchResults(apiKey, query, count, { offset: String(offset) })
      return { content: [{ type: 'text', text: formatWebResults(results) }] }
    }
  )

  server.registerTool(
    'brave_local_search',
    {
      title: 'Search nearby places with Brave',
      description: LOCAL_SEARCH_DESCRIPTION,
      inputSchema: LocalSearchArgsSchema
    },
    async ({ query, count }) => {
      const results = await fetchSearchResults(apiKey, query, count, {
        search_lang: 'en',
        result_filter: 'locations,web'
      })
      const locations = results.locations?.results?.slice(0, Math.min(count, 20))
      const text = locations?.length ? locations.map(formatLocation).join('\n---\n') : formatWebResults(results)
      return { content: [{ type: 'text', text }] }
    }
  )
  return server
}
