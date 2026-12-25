// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ToggleGroup, ToggleGroupItem } from '../toggle-group'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('ToggleGroup', () => {
  it('supports single-select pills with keyboard navigation and inverted active styling', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()

    render(
      <ToggleGroup type="single" variant="pills" size="sm" defaultValue="all" onValueChange={onValueChange}>
        <ToggleGroupItem value="all">All</ToggleGroupItem>
        <ToggleGroupItem value="chat">Chat</ToggleGroupItem>
        <ToggleGroupItem value="docs">Docs</ToggleGroupItem>
      </ToggleGroup>
    )

    const allBtn = screen.getByRole('radio', { name: 'All' })
    const chatBtn = screen.getByRole('radio', { name: 'Chat' })

    expect(allBtn).toHaveAttribute('data-state', 'on')
    expect(allBtn).toHaveAttribute('data-variant', 'pills')
    expect(allBtn).toHaveClass('rounded-full')

    await user.tab()
    expect(allBtn).toHaveFocus()
    await user.keyboard('{ArrowRight}{Enter}')

    expect(onValueChange).toHaveBeenCalledWith('chat')
    expect(chatBtn).toHaveAttribute('data-state', 'on')
  })

  it('supports multiple-select filter chips', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()

    render(
      <ToggleGroup type="multiple" variant="pills" defaultValue={['vision']} onValueChange={onValueChange}>
        <ToggleGroupItem value="vision">Vision</ToggleGroupItem>
        <ToggleGroupItem value="reasoning">Reasoning</ToggleGroupItem>
      </ToggleGroup>
    )

    await user.click(screen.getByRole('button', { name: 'Reasoning' }))

    expect(onValueChange).toHaveBeenCalledWith(['vision', 'reasoning'])
    expect(screen.getByRole('button', { name: 'Vision' })).toHaveAttribute('data-state', 'on')
    expect(screen.getByRole('button', { name: 'Reasoning' })).toHaveAttribute('data-state', 'on')
  })
})
