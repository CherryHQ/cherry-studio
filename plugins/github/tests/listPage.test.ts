// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'

import { expect, it, vi } from 'vitest'

import labels from '../src/locales/en-us.json'
import html from '../src/page.html?raw'
import type { GitHubAdapter } from '../src/server/githubAdapter'
import { createReviewSurfaces } from '../src/server/surfaces'

const item = { nameWithOwner: 'demo/app', number: 31, title: '🐈 + storage & sync' }

async function open(route: 'issues' | 'inbox', list: (input: { query?: string }) => Promise<unknown>) {
  const provider = createReviewSurfaces(
    {
      getAuthStatus: async () => ({ installed: true, authenticated: true, host: 'github.com', username: 'alice' }),
      listAccountIssues: list,
      listAccountPullRequests: list
    } as unknown as GitHubAdapter,
    async () => [],
    { 'en-us': labels }
  )
  const fetch = async (url: string) => {
    const query = new URL(url, 'https://page.invalid').searchParams.get('query') ?? undefined
    const data = await provider.readPage!({ route, query, target: {}, locale: 'en-us' }, new AbortController().signal)
    return Response.json({ route, locale: 'en-us', data })
  }
  const page = new DOMParser().parseFromString(html, 'text/html')
  runInNewContext(page.querySelector('script[type=module]')!.textContent, {
    document: page,
    fetch,
    location: { reload: () => {} },
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout
  })
  await vi.waitFor(() => expect(page.querySelector('main')?.getAttribute('aria-busy')).toBe('false'))
  return page
}

it.each([{ items: [] }, { items: [item] }])(
  'distinguishes partial inbox results from an empty inbox (%#)',
  async ({ items }) => {
    const page = await open('inbox', async () => ({
      items,
      partialFailures: [{ category: 'review_requested', message: 'private diagnostic' }]
    }))
    expect(page.body.textContent).toContain(labels['inbox.category.review_requested'])
    expect(page.body.textContent).not.toContain('private diagnostic')
    expect(page.body.textContent).not.toContain(labels['inbox.empty'])
    expect(page.querySelectorAll('article')).toHaveLength(items.length)
  }
)

it.each(['issues', 'inbox'] as const)(
  'queries %s before the result limit and keeps the query on refresh',
  async (route) => {
    const first = Array.from({ length: 30 }, (_, i) => ({ ...item, number: i + 1, title: 'Other' }))
    let matches = 0
    const page = await open(route, async ({ query }) => ({
      items: query === item.title ? [{ ...item, title: item.title + ++matches }] : first
    }))
    expect(page.querySelectorAll('article')).toHaveLength(30)
    const search = page.querySelector('input')!
    search.value = item.title
    search.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(page.body.textContent).toContain(item.title + '1'))
    page.querySelector('header button')!.dispatchEvent(new MouseEvent('click'))
    await vi.waitFor(() => expect(page.body.textContent).toContain(item.title + '2'))
    expect(page.querySelector('input')!.value).toBe(item.title)
  }
)

it('retries a failed model read inside the attached page', async () => {
  let ready = false
  const page = await open('issues', async () => {
    if (!ready) throw new Error('unavailable')
    return { items: [item] }
  })
  ready = true
  page.querySelector('button')!.dispatchEvent(new MouseEvent('click'))
  await vi.waitFor(() => expect(page.body.textContent).toContain(item.title))
})

it('ignores an older search that finishes after the user clears the field', async () => {
  const earlier = Promise.withResolvers<{ items: (typeof item)[] }>()
  const started = Promise.withResolvers<void>()
  const page = await open('issues', async ({ query }) => {
    if (!query) return { items: [] }
    started.resolve()
    return earlier.promise
  })
  const search = page.querySelector('input')!
  const refresh = page.querySelector('header button')!
  search.value = 'older'
  refresh.dispatchEvent(new MouseEvent('click'))
  await started.promise
  search.value = ''
  refresh.dispatchEvent(new MouseEvent('click'))
  await vi.waitFor(() => expect(page.body.textContent).toContain(labels['issues.empty']))
  earlier.resolve({ items: [item] })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(page.body.textContent).not.toContain(item.title)
})
