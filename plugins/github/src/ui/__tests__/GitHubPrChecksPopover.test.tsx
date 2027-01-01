// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import en from '../../locales/en-us.json'
import type { PullRequestCheck } from '../../server/rpcContract'
import { GitHubPrChecksHoverRow } from '../GitHubPrChecksPopover'

afterEach(cleanup)

it('opens on click/hover, triggers lazy loading, filters running checks, and exposes Autofix for failed checks', async () => {
  const user = userEvent.setup()
  const labels: Record<string, string> = en
  const common = { detailsUrl: null, runId: '42', status: 'COMPLETED', conclusion: null }
  const checks: PullRequestCheck[] = [
    { ...common, id: '1', name: 'Lint', workflowName: '__other__', normalizedState: 'FAILURE' },
    { ...common, id: '2', name: 'Compile', workflowName: 'Build', status: 'IN_PROGRESS', normalizedState: 'PENDING' },
    { ...common, id: '3', name: 'Unit tests', workflowName: null, normalizedState: 'SUCCESS' }
  ]
  const onEnsureChecksLoaded = vi.fn()
  const onAutofixCheck = vi.fn()

  render(
    <GitHubPrChecksHoverRow
      checks={checks}
      checksLoaded={false}
      onEnsureChecksLoaded={onEnsureChecksLoaded}
      onAutofixCheck={onAutofixCheck}
      onOpenUrl={vi.fn()}
      t={(key, vars) => {
        let text = labels[key] ?? key
        if (vars) {
          for (const [k, v] of Object.entries(vars)) text = text.replace(`{{${k}}}`, String(v))
        }
        return text
      }}
    />
  )

  expect(screen.getByTestId('github-pr-checks-progress')).toBeTruthy()
  expect(onEnsureChecksLoaded).not.toHaveBeenCalled()

  await user.click(screen.getByTestId('github-pr-checks-hover-row'))
  expect(onEnsureChecksLoaded).toHaveBeenCalledTimes(1)
  expect(screen.getByText('Lint')).toBeTruthy()
  expect(screen.getByText('Unit tests')).toBeTruthy()

  await user.click(screen.getByRole('button', { name: labels['pr.checks.autofix'] }))
  expect(onAutofixCheck).toHaveBeenCalledWith(checks[0])

  await user.click(screen.getByRole('button', { name: /Running/ }))
  expect(screen.getByText('Compile')).toBeTruthy()
  expect(screen.queryByText('Lint')).toBeNull()
  expect(screen.queryByText('Unit tests')).toBeNull()
})
