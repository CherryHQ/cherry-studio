// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import labels from '../src/locales/en-us.json'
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

it('shows failures outside loaded checks inside the hover CI popover without rendering a standalone Checks tab', async () => {
  const model = reviewModel({
    checksSummary: { state: 'FAILURE', failed: 2, pending: 0, passed: 999, total: 1001, truncated: true }
  })
  openPage('detail', model, vi.fn())
  expect(screen.queryByText(labels['pr.tabs.checks'])).toBeNull()
  await userEvent.click(await screen.findByTestId('github-pr-checks-hover-row'))
  await screen.findByText(/Showing 1 of 1001 checks/)
  expect(document.body.textContent).toContain('2 checks failed')
})

it('keeps the rollup failure visible inside the hover CI popover even when none of the loaded rows failed', async () => {
  const model = reviewModel({
    checksSummary: { state: 'FAILURE', failed: 0, pending: 0, passed: 1, total: 1001, truncated: true }
  })
  openPage('detail', model, vi.fn())
  await userEvent.click(await screen.findByTestId('github-pr-checks-hover-row'))
  const summary = await screen.findByText(/Showing 1 of 1001 checks/)
  expect(summary.parentElement?.textContent).toContain(labels['pr.checks.state.failure'])
  expect(summary.parentElement?.textContent).not.toContain('0 checks failed')
})

it('identifies an existing pull request instead of advising another push', async () => {
  openPage('create', { owner: 'demo', repo: 'app', ready: false, existing: 42 }, vi.fn())
  await screen.findByText(/#42/)
  expect(screen.queryByText(labels['dialog.create_pr.sync'])).toBeNull()
  expect(document.querySelector('form')).toBeNull()
})
