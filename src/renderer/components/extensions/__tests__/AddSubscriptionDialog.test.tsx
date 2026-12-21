import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import { AddSubscriptionDialog } from '../AddSubscriptionDialog'

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key })
  }
})

describe('AddSubscriptionDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('accepts owner/repo shorthand and submits it through skill.subscription.add', async () => {
    const user = userEvent.setup()
    const onAdded = vi.fn()
    const onClose = vi.fn()
    vi.mocked(ipcApi.request).mockResolvedValue({
      id: 'sub-1',
      url: 'https://github.com/anthropics/claude-plugins-official',
      name: 'claude-plugins-official',
      kind: 'github',
      createdAt: 1
    })

    render(<AddSubscriptionDialog open onAdded={onAdded} onClose={onClose} onReturnFocus={vi.fn()} />)

    const input = screen.getByPlaceholderText('anthropics/claude-plugins-official')
    expect(input).toHaveAttribute('type', 'text')

    await user.type(input, 'anthropics/claude-plugins-official')
    await user.click(screen.getByRole('button', { name: 'common.add' }))

    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('skill.subscription.add', {
        url: 'anthropics/claude-plugins-official'
      })
    )
    expect(onAdded).toHaveBeenCalledWith('sub-1')
    expect(onClose).toHaveBeenCalledOnce()
  })
})
