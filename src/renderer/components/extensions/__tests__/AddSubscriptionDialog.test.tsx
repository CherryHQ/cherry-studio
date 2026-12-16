import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import { AddSubscriptionDialog } from '../AddSubscriptionDialog'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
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

function renderDialog() {
  const props = { onAdded: vi.fn(), onClose: vi.fn(), onReturnFocus: vi.fn() }
  const { rerender } = render(<AddSubscriptionDialog open {...props} />)
  const reopen = () => {
    rerender(<AddSubscriptionDialog open={false} {...props} />)
    rerender(<AddSubscriptionDialog open {...props} />)
  }
  return { ...props, reopen }
}

describe('AddSubscriptionDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('submits owner/repo shorthand and reopens empty after a successful add', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockResolvedValue({
      id: 'sub-1',
      url: 'https://github.com/anthropics/claude-plugins-official',
      name: 'claude-plugins-official',
      kind: 'github',
      createdAt: 1
    })

    const { onAdded, onClose, reopen } = renderDialog()

    const input = screen.getByRole('textbox')
    expect(input).toHaveAttribute('type', 'text')
    expect(input).toHaveAttribute('placeholder', 'anthropics/claude-plugins-official')

    await user.type(input, 'anthropics/claude-plugins-official')
    await user.click(screen.getByRole('button', { name: 'common.add' }))

    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('skill.subscription.add', {
        url: 'anthropics/claude-plugins-official'
      })
    )
    expect(onAdded).toHaveBeenCalledWith('sub-1')
    expect(onClose).toHaveBeenCalledOnce()

    reopen()
    const nextInput = screen.getByRole('textbox')
    const add = screen.getByRole('button', { name: 'common.add' })
    expect(nextInput).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(add).toBeDisabled()
    await user.type(nextInput, 'owner')
    expect(add).toBeDisabled()
    await user.type(nextInput, '/repo')
    expect(add).toBeEnabled()
  })

  it.each(['cancel', 'Escape', 'close'])('clears a failed submission when reopened after %s', async (action) => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('Load failed'))
    const { onClose, reopen } = renderDialog()
    await user.type(screen.getByRole('textbox'), 'owner/repo')
    await user.click(screen.getByRole('button', { name: 'common.add' }))
    expect(await screen.findByRole('alert')).toBeVisible()

    if (action === 'Escape') await user.keyboard('{Escape}')
    else await user.click(screen.getByRole('button', { name: `common.${action}` }))
    expect(onClose).toHaveBeenCalledOnce()

    reopen()
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'false')
    expect(screen.getByRole('button', { name: 'common.add' })).toBeDisabled()
  })
})
