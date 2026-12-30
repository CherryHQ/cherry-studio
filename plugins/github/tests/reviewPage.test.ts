// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import labels from '../src/locales/en-us.json'
import { quoteReview } from '../src/server/reviewDraft'
import { reviewModel } from '../src/ui/__tests__/reviewModel'
import { openPage } from './pageFixture'

it('keeps the unsent review draft through a failed refresh and retry', async () => {
  const page = openPage('detail', reviewModel(), vi.fn())
  const draft = () => screen.findByPlaceholderText<HTMLTextAreaElement>(labels['pr.overview.add_comment_placeholder'])
  fireEvent.change(await draft(), { target: { value: 'Review in progress' } })
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }))
  act(() => page.invalidate())
  fireEvent.click(await screen.findByRole('button', { name: 'GitHub' }))
  await waitFor(async () => expect((await draft()).value).toBe('Review in progress'))
})

it('shows failures outside loaded checks and distinguishes row clipping from byte truncation', async () => {
  const model = reviewModel({
    checksSummary: { state: 'FAILURE', failed: 2, pending: 0, passed: 999, total: 1001, truncated: true }
  })
  openPage(
    'detail',
    { ...model, files: [{ path: 'build', previous: 'build', lines: [{ text: 'new mode 100755' }] }], rowLimit: 10000 },
    vi.fn()
  )
  await userEvent.click(await screen.findByText(labels['pr.tabs.checks']))
  await screen.findByText(/Showing 1 of 1001 checks/)
  expect(document.body.textContent).toContain('2 checks failed')
  await userEvent.click(screen.getByText(labels['inbox.tabs.code']))
  await screen.findByText('new mode 100755')
  expect(document.body.textContent).toContain('10000')
  expect(document.body.textContent).not.toContain('512 KiB')
  expect(screen.queryByRole('button', { name: / L1$/ })).toBeNull()
})

it('keeps the rollup failure visible even when none of the loaded rows failed', async () => {
  const model = reviewModel({
    checksSummary: { state: 'FAILURE', failed: 0, pending: 0, passed: 1, total: 1001, truncated: true }
  })
  openPage('detail', model, vi.fn())
  await userEvent.click(await screen.findByText(labels['pr.tabs.checks']))
  const summary = await screen.findByText(/Showing 1 of 1001 checks/)
  expect(summary.textContent).toContain(labels['pr.checks.state.failure'])
  expect(summary.textContent).not.toContain('0 checks failed')
})

it('identifies an existing pull request instead of advising another push', async () => {
  openPage('create', { owner: 'demo', repo: 'app', ready: false, existing: 42 }, vi.fn())
  await screen.findByText(/#42/)
  expect(screen.queryByText(labels['dialog.create_pr.sync'])).toBeNull()
  expect(document.querySelector('form')).toBeNull()
})

it.each(['left', 'right'] as const)('bounds the %s selection by the exact preview the host receives', async (side) => {
  const data = {
    ...reviewModel({ host: 'tenant.ghe.com', owner: 'demo', repo: 'app', number: 42 }),
    files: [
      {
        path: 'src/new.ts',
        previous: 'old "name".ts',
        lines: [' 🐈', ' text', ' '].map((text, i) => ({ left: i + 1, right: i + 1, text }))
      }
    ]
  }
  const intent = { file: 0, side, start: 1, end: 2 }
  const limit = quoteReview(data, data, intent).preview.length
  const transport = vi.fn(() => ({ status: 'done' }))
  openPage('detail', data, transport, limit)
  await userEvent.click(await screen.findByText(labels['inbox.tabs.code']))
  const button = screen.getByRole<HTMLButtonElement>('button', { name: labels['inbox.code.quote'] })
  const select = (line: number) =>
    fireEvent.click(screen.getByRole('button', { name: (side === 'left' ? '−' : '+') + ' L' + line }), {
      shiftKey: line !== 1
    })
  select(1)
  select(3)
  expect(button.disabled).toBe(true)
  expect(document.body.textContent).toContain(limit + 1 + ' / ' + limit)
  select(2)
  expect(button.disabled).toBe(false)
  fireEvent.click(button)
  await waitFor(() => expect(transport).toHaveBeenCalledExactlyOnceWith('/intent', intent))
})
