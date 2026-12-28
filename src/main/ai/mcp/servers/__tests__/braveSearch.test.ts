import { net } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { createBraveSearchServer } from '../braveSearch'
import { callBuiltinTool, toolText } from './builtinMcpClient'

const search = (name: string, args: Record<string, unknown>) =>
  callBuiltinTool(() => createBraveSearchServer('fixture'), name, { query: 'bookshops', ...args })

let now = Date.now()
beforeEach(() => {
  // Each independent tool call starts in a fresh one-second rate window.
  now += 2000
  vi.spyOn(Date, 'now').mockReturnValue(now)
})
afterEach(() => vi.restoreAllMocks())

it('returns the requested page of web results', async () => {
  vi.spyOn(net, 'fetch').mockImplementation(async (url) => {
    const page = new URL(String(url)).searchParams.get('offset')
    return Response.json({ web: { results: [{ title: `Page ${page}`, url: 'https://example.org/books' }] } })
  })
  expect(toolText(await search('brave_web_search', { offset: 2 }))).toContain('Title: Page 2')
})

it('returns local business details within one request and respects the result count', async () => {
  const place = {
    id: 'atlas',
    title: 'Atlas Books',
    postal_address: { displayAddress: '5 Main St' },
    contact: { telephone: '555-0100' },
    rating: { ratingValue: 4.5, reviewCount: 7 },
    opening_hours: { current_day: [{ full_name: 'Monday', opens: '09:00', closes: '17:00' }] },
    price_range: '$$',
    description: 'Used books'
  }
  const fetch = vi.spyOn(net, 'fetch').mockImplementation(async (url) => {
    const filters = new URL(String(url)).searchParams.get('result_filter')?.split(',')
    return Response.json({
      locations: filters?.includes('locations') ? { results: [place, { title: 'Other shop' }] } : undefined,
      web: { results: [{ title: 'Web guide' }] }
    })
  })
  const result = toolText(await search('brave_local_search', { count: 1 }))
  expect(result).toBe(
    [
      'Name: Atlas Books',
      'Address: 5 Main St',
      'Phone: 555-0100',
      'Rating: 4.5 (7 reviews)',
      'Price Range: $$',
      'Hours: Monday 09:00-17:00',
      'Description: Used books'
    ].join('\n')
  )
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('returns web results when the query has no local matches', async () => {
  const fetch = vi.spyOn(net, 'fetch').mockImplementation(async (url) => {
    const filters = new URL(String(url)).searchParams.get('result_filter')?.split(',')
    const web = { results: [{ title: 'Bookshop guide', url: 'https://example.org/books' }] }
    return Response.json({ locations: { results: [] }, web: filters?.includes('web') ? web : undefined })
  })
  expect(toolText(await search('brave_local_search', {}))).toContain('Title: Bookshop guide')
  expect(fetch).toHaveBeenCalledTimes(1)
})
