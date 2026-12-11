import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import { ConversationModeSwitch } from '../ConversationModeSwitch'

describe('ConversationModeSwitch', () => {
  it('renders Chat and Work options inside an accessible control and emits mode switches', () => {
    const onValueChange = vi.fn()
    render(<ConversationModeSwitch value="chat" onValueChange={onValueChange} />)

    const control = screen.getByTestId('segmented-control')
    expect(control).toHaveAttribute('aria-label', 'agent.session.group.conversation')
    expect(control).toHaveAttribute('data-value', 'chat')

    expect(screen.getByRole('button', { name: 'common.chat' })).toBeInTheDocument()
    const workButton = screen.getByRole('button', { name: 'title.work' })

    fireEvent.click(workButton)
    expect(onValueChange).toHaveBeenCalledWith('work')
  })
})
