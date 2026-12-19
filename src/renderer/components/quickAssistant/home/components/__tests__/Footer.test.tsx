import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import Footer from '../Footer'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key === 'chat.message.read_aloud.label' ? 'Read aloud' : key)
  })
}))

describe('Quick Assistant Footer', () => {
  const requiredProps = {
    route: 'chat',
    onEsc: vi.fn(),
    setIsPinned: vi.fn(),
    isPinned: false
  }

  it('enables the copy hint and C together only when the route can copy', async () => {
    const user = userEvent.setup()
    const onCopy = vi.fn()
    const copy = { name: 'quickAssistant.footer.copy_last_message' }
    const view = render(<Footer {...requiredProps} route="translate" />)
    expect(screen.queryByRole('button', copy)).toBeNull()
    await user.keyboard('c')
    expect(onCopy).not.toHaveBeenCalled()

    view.rerender(<Footer {...requiredProps} route="translate" onCopy={onCopy} />)
    await user.keyboard('c')
    expect(onCopy).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', copy))
    expect(onCopy).toHaveBeenCalledTimes(2)

    view.rerender(<Footer {...requiredProps} loading onCopy={onCopy} />)
    expect(screen.queryByRole('button', copy)).toBeNull()
    await user.keyboard('c')
    expect(onCopy).toHaveBeenCalledTimes(2)

    view.rerender(<Footer {...requiredProps} route="home" onCopy={onCopy} />)
    expect(screen.queryByRole('button', copy)).toBeNull()
    await user.keyboard('c')
    expect(onCopy).toHaveBeenCalledTimes(2)
  })

  it('offers manual playback only when a completed result is available and the window is idle', async () => {
    const user = userEvent.setup()
    const onReadAloud = vi.fn()
    const view = render(<Footer {...requiredProps} onReadAloud={onReadAloud} />)

    await user.click(screen.getByRole('button', { name: 'Read aloud' }))
    expect(onReadAloud).toHaveBeenCalledOnce()

    view.rerender(<Footer {...requiredProps} loading onReadAloud={onReadAloud} />)
    expect(screen.queryByRole('button', { name: 'Read aloud' })).not.toBeInTheDocument()
  })
})
