// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import en from '../../locales/en-us.json'
import type { PullRequestCheck } from '../../server/rpcContract'
import { GitHubPrChecksTab } from '../GitHubPrChecksPopover'

afterEach(cleanup)

it('shows only running checks after filtering a literal __other__ workflow alongside unnamed checks', async () => {
  const user = userEvent.setup()
  const labels: Record<string, string> = en
  const common = { detailsUrl: null, runId: null, status: 'COMPLETED', conclusion: null }
  const checks: PullRequestCheck[] = [
    { ...common, id: '1', name: 'Lint', workflowName: '__other__', normalizedState: 'FAILURE' },
    { ...common, id: '2', name: 'Compile', workflowName: 'Build', status: 'IN_PROGRESS', normalizedState: 'PENDING' },
    { ...common, id: '3', name: 'Unit tests', workflowName: null, normalizedState: 'SUCCESS' }
  ]
  render(<GitHubPrChecksTab checks={checks} onOpenUrl={vi.fn()} t={(key) => labels[key]} />)

  expect(screen.getByText('Lint')).toBeTruthy()
  expect(screen.getByText('Unit tests')).toBeTruthy()

  await user.click(screen.getByRole('button', { name: /Running/ }))

  expect(screen.getByText('Compile')).toBeTruthy()
  expect(screen.queryByText('Lint')).toBeNull()
  expect(screen.queryByText('Unit tests')).toBeNull()
})
