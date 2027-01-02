// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { parsePageCall } from '@cherrystudio/plugin-sdk/server'

import labels from '../src/locales/en-us.json'
import { pageContract } from '../src/server/pageContract'
import {
  makeIssueDetail,
  makePrDetail,
  makePrItem,
  toIssueOverview,
  toPrChecks,
  toPrFiles,
  toPrOverview,
  toPrTimeline
} from '../src/ui/__tests__/reviewModel'
import { openPage } from './pageFixture'

const title = '🐈 + storage & sync'
const item = (n: number, subject: string) => makePrItem(n, { title: subject })

it('accepts page reads but rejects a cache override even for an untyped caller', async () => {
  const target = { owner: 'CherryHQ', repo: 'cherry-studio', number: 42 }
  const queries = {
    'auth.status': {},
    'inbox.list': { query: 'widgets' },
    'inbox.detail': target,
    'inbox.diff': target,
    'pr.overview': target,
    'pr.timeline': target,
    'pr.checks': target,
    'pr.files': target,
    'issues.list': { query: 'bug' },
    'issues.detail': target,
    'issues.overview': target,
    'issues.comments': target,
    'pr.artifacts': { ...target, host: 'github.com', credential: 'current' }
  }
  for (const [method, input] of Object.entries(queries)) {
    await expect(parsePageCall(pageContract, { method, input })).resolves.toMatchObject({ method, input })
    await expect(parsePageCall(pageContract, { method, input: { ...input, force: true } })).rejects.toThrow()
  }
})

function listPage(
  route: 'inbox' | 'issues',
  list: (input: { query?: string }) => Promise<unknown>,
  links: () => string[] = () => [],
  avatars?: (urls: string[]) => Promise<(string | null)[]>
) {
  const viewer = { viewerLogin: 'alice', viewerAvatarUrl: null, repositories: ['CherryHQ/cherry-studio'] }
  return openPage(route, { account: 'github.com::alice' }, async (url, intent) => {
    if (url !== '/model') throw new Error('Unexpected command')
    const { method, input } = await parsePageCall(pageContract, intent)
    switch (method) {
      case 'avatar.read':
        return avatars?.(input.urls)
      case 'auth.status':
        return { installed: true, authenticated: true, host: 'github.com', username: 'alice' }
      case 'inbox.list':
      case 'issues.list':
        return {
          ...viewer,
          counts: { authored: 1, assigned: 0, mentioned: 0, review_requested: 0 },
          ...((await list(input)) as object)
        }
      case 'inbox.detail':
        return { ...makePrDetail(input.number), linkedSessionIds: links() }
      case 'pr.overview':
        return toPrOverview(makePrDetail(input.number))
      case 'pr.timeline':
        return toPrTimeline(makePrDetail(input.number))
      case 'pr.checks':
        return toPrChecks(makePrDetail(input.number))
      case 'pr.files':
        return toPrFiles(makePrDetail(input.number))
      case 'agent.sessions':
        return links()
      case 'issues.detail':
        return makeIssueDetail(input.number)
      case 'issues.overview':
        return toIssueOverview(makeIssueDetail(input.number))
      case 'issues.comments':
        return { comments: [], totalCount: 0, hasNextPage: false, endCursor: null }
      case 'list.view':
      case 'list.release':
        return null
      default:
        throw new Error('Unexpected query: ' + method)
    }
  })
}

it.each(['issues', 'inbox'] as const)('distinguishes a pending %s list from an empty result', async (route) => {
  const list = Promise.withResolvers<unknown>()
  listPage(route, () => list.promise)
  const empty = labels[route === 'issues' ? 'issues.empty' : 'inbox.empty']
  const loading = await screen.findByRole('status', { name: labels['common.loading'] })
  expect(screen.queryByText(empty)).toBeNull()
  await act(async () => list.resolve({ items: [] }))
  await screen.findByText(empty)
  expect(loading.isConnected).toBe(false)
})

it('shows the viewer and author through a single page read and keeps an initial if an avatar fails', async () => {
  const url = 'https://avatars.githubusercontent.com/u/1?v=4'
  const missing = 'https://avatars.githubusercontent.com/u/2?v=4'
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const load = vi.fn(async (urls: string[]) => urls.map((key) => (key === url ? png : null)))
  vi.stubGlobal(
    'Image',
    class extends EventTarget {
      src = ''
      complete = true
      get naturalWidth() {
        return this.src === png ? 16 : 0
      }
    }
  )
  listPage(
    'inbox',
    async () => ({
      viewerAvatarUrl: url,
      items: [
        makePrItem(42, { author: 'alice', authorAvatarUrl: url }),
        makePrItem(43, { author: 'bob', authorAvatarUrl: missing })
      ]
    }),
    undefined,
    load
  )
  await waitFor(() => expect(screen.getAllByRole('img', { name: 'alice' })).toHaveLength(3))
  for (const image of screen.getAllByRole('img', { name: 'alice' })) expect(image.getAttribute('src')).toBe(png)
  expect(screen.getByLabelText('bob').textContent).toBe('b')
  expect(load).toHaveBeenCalledTimes(1)
  expect(load.mock.calls[0][0].sort()).toEqual([url, missing])
})

it.each([[], [item(31, title)]].map((items) => ({ items })))(
  'keeps a partial inbox distinct from an empty one (%#)',
  async ({ items }) => {
    listPage('inbox', async () => ({
      items,
      partialFailures: [{ category: 'review_requested', message: 'private diagnostic' }]
    }))
    const warning = await screen.findByTestId('github-pr-partial-warning')
    expect(warning.textContent).toContain(labels['inbox.category.review_requested'])
    expect(document.body.textContent).not.toContain('private diagnostic')
    expect(screen.queryByText(labels['inbox.empty'])).toBeNull()
    expect(screen.queryAllByRole('button', { name: /storage & sync/ })).toHaveLength(items.length)
  }
)

it.each(['issues', 'inbox'] as const)(
  'queries %s beyond the first page and keeps the query on refresh',
  async (route) => {
    let matches = 0
    const row = (n: number, text: string) =>
      route === 'issues' ? { ...makeIssueDetail(n, { title: text }), id: 'I' + n, commentsCount: 0 } : item(n, text)
    const view = listPage(route, async ({ query }) => ({
      items:
        query === title ? [row(31, title + ++matches)] : Array.from({ length: 30 }, (_, i) => row(i + 1, 'Other ' + i)),
      totalCount: 31
    }))
    await screen.findByText('Other 29')
    const input = screen.getByPlaceholderText<HTMLInputElement>(
      labels[route === 'issues' ? 'issues.search_placeholder' : 'inbox.search_placeholder']
    )
    fireEvent.change(input, { target: { value: title } })
    await screen.findByText(title + '1')
    fireEvent.click(screen.getAllByRole('button', { name: labels['common.refresh'] })[0])
    await screen.findByText(title + '2')
    act(() => view.invalidate())
    await screen.findByText(title + '3')
    expect(input.value).toBe(title)
  }
)

it('retries a failed list read without leaving the page', async () => {
  const list = vi
    .fn()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue({ items: [item(1, title)] })
  listPage('inbox', list)
  fireEvent.click(await screen.findByText(labels['common.refresh']))
  await screen.findByText(title)
})

it('ignores an older search that finishes after the user clears the field', async () => {
  const pending = Promise.withResolvers<{ items: unknown[] }>()
  const list = vi.fn(async ({ query }: { query?: string }) => (query ? pending.promise : { items: [] }))
  listPage('issues', list)
  const search = await screen.findByPlaceholderText(labels['issues.search_placeholder'])
  await screen.findByText(labels['issues.empty'])
  fireEvent.change(search, { target: { value: 'older' } })
  await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ query: 'older' })))
  fireEvent.change(search, { target: { value: '' } })
  await screen.findByText(labels['issues.empty'])
  await act(async () => pending.resolve({ items: [{ ...makeIssueDetail(1, { title }), id: 'i', commentsCount: 0 }] }))
  expect(screen.queryByText(title)).toBeNull()
})

it('reflects a session linked in a second window after the detail is invalidated', async () => {
  const links: string[] = []
  const view = listPage(
    'inbox',
    async () => ({ items: [item(7, title)], totalCount: 1 }),
    () => [...links]
  )
  await screen.findByRole('heading', { name: 'Pull Request 7' })
  expect(screen.queryByTestId('github-pr-agent-session-count')).toBeNull()
  links.push('s')
  act(() => view.invalidate())
  expect((await screen.findByTestId('github-pr-agent-session-count')).textContent).toBe('1')
})
