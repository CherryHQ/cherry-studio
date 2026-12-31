import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import { ConversationModeSwitch } from '../ConversationModeSwitch'

describe('ConversationModeSwitch', () => {
  it('renders Chat and Work options inside an accessible control and emits mode switches', () => {
    const onValueChange = vi.fn()
    const onOpenInNewTab = vi.fn()
    render(<ConversationModeSwitch value="chat" onValueChange={onValueChange} onOpenInNewTab={onOpenInNewTab} />)

    const control = screen.getByTestId('segmented-control')
    expect(control).toHaveAttribute('aria-label', 'agent.session.group.conversation')
    expect(control).toHaveAttribute('data-value', 'chat')

    expect(screen.getByRole('button', { name: 'common.chat' })).toBeInTheDocument()
    const workButton = screen.getByRole('button', { name: 'title.work' })

    fireEvent.click(workButton)
    expect(onValueChange).toHaveBeenCalledWith('work')
    expect(onOpenInNewTab).not.toHaveBeenCalled()
  })

  it('opens the clicked mode in a new tab on Cmd/Ctrl+Click or middle-click without mutating the current tab', () => {
    const onValueChange = vi.fn()
    const onOpenInNewTab = vi.fn()
    render(<ConversationModeSwitch value="chat" onValueChange={onValueChange} onOpenInNewTab={onOpenInNewTab} />)

    const workButton = screen.getByRole('button', { name: 'title.work' })
    const chatButton = screen.getByRole('button', { name: 'common.chat' })

    fireEvent.click(workButton, { metaKey: true })
    expect(onOpenInNewTab).toHaveBeenNthCalledWith(1, 'work')
    expect(onValueChange).not.toHaveBeenCalled()

    fireEvent.click(chatButton, { ctrlKey: true })
    expect(onOpenInNewTab).toHaveBeenNthCalledWith(2, 'chat')
    expect(onValueChange).not.toHaveBeenCalled()

    fireEvent(workButton, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    expect(onOpenInNewTab).toHaveBeenNthCalledWith(3, 'work')
    expect(onValueChange).not.toHaveBeenCalled()
  })
})
