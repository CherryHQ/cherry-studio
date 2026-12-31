import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { OpenClawStartupErrorAlert } from '../OpenClawStartupErrorAlert'

const openDetail = vi.hoisted(() => vi.fn())

vi.mock('@renderer/services/appErrorDetailOpen', () => ({
  openLoadedErrorDetail: openDetail,
  showDetailOpenFailed: vi.fn()
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

describe('OpenClaw startup error alert', () => {
  it('keeps failure details visible with copy and dismiss actions', async () => {
    const user = userEvent.setup()
    const onCopy = vi.fn()
    const onDismiss = vi.fn()

    render(
      <OpenClawStartupErrorAlert
        startupError={{ operation: 'Start OpenClaw gateway', message: 'Gateway startup timed out' }}
        onCopy={onCopy}
        onDismiss={onDismiss}
      />
    )

    expect(screen.getByRole('alert')).toHaveTextContent('Gateway startup timed out')

    await user.click(screen.getByRole('button', { name: 'common.copy' }))
    await user.click(screen.getByRole('button', { name: 'common.close' }))

    expect(onCopy).toHaveBeenCalledOnce()
    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('opens Details on the failed step, and reopening keeps the same occurrence', async () => {
    const user = userEvent.setup()
    render(
      <OpenClawStartupErrorAlert
        startupError={{
          operation: 'Open OpenClaw dashboard',
          message: 'Invalid URL',
          cause: { name: 'TypeError', message: 'Invalid URL', stack: 'TypeError: Invalid URL\n    at openDashboard' }
        }}
        onCopy={vi.fn()}
        onDismiss={vi.fn()}
      />
    )

    await user.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() => expect(openDetail).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() => expect(openDetail).toHaveBeenCalledTimes(2))

    const [[first], [reopened]] = openDetail.mock.calls
    expect(first.context).toMatchObject({
      source: 'code.openclaw',
      operation: 'openclaw.open_dashboard',
      message: 'Invalid URL',
      stack: expect.stringContaining('at openDashboard')
    })
    expect(reopened.context).toEqual(first.context)
  })
})
