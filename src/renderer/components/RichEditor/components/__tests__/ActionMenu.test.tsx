// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ActionMenu, type ActionMenuItem } from '../ActionMenu'

const items: ActionMenuItem[] = [
  { key: 'insert-above', label: 'Insert row above', onClick: vi.fn() },
  { key: 'insert-below', label: 'Insert row below', onClick: vi.fn() },
  { key: 'delete', label: 'Delete row', danger: true, onClick: vi.fn() }
]

describe('ActionMenu', () => {
  it('announces a menu and focuses the first item when shown', () => {
    render(<ActionMenu show position={{ x: 10, y: 10 }} items={items} onClose={() => {}} />)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    const menuitems = screen.getAllByRole('menuitem')
    expect(menuitems).toHaveLength(3)
    for (const item of menuitems) expect(item).toHaveAttribute('tabindex', '-1')
  })

  it('closes on Escape', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<ActionMenu show position={{ x: 10, y: 10 }} items={items} onClose={onClose} />)
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes on Tab so the portaled menu is not left open behind the focus move', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<ActionMenu show position={{ x: 10, y: 10 }} items={items} onClose={onClose} />)
    await user.keyboard('{Tab}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not let Escape reach an enclosing dialog or find bar', async () => {
    const user = userEvent.setup()
    const outer = vi.fn()
    const onClose = vi.fn()
    render(
      <div onKeyDown={outer}>
        <ActionMenu show position={{ x: 10, y: 10 }} items={items} onClose={onClose} />
      </div>
    )
    const outerListener = vi.fn()
    document.addEventListener('keydown', outerListener)
    await user.keyboard('{Escape}')
    document.removeEventListener('keydown', outerListener)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(outerListener).not.toHaveBeenCalled()
  })

  it('calls onEscape instead of onClose on Escape when provided', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onEscape = vi.fn()
    render(<ActionMenu show position={{ x: 10, y: 10 }} items={items} onClose={onClose} onEscape={onEscape} />)
    await user.keyboard('{Escape}')
    // the caller restores focus (e.g. to the editor) and closes the menu itself
    expect(onEscape).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('runs the item action and closes on click', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<ActionMenu show position={{ x: 10, y: 10 }} items={items} onClose={onClose} />)
    await user.click(screen.getByRole('menuitem', { name: 'Delete row' }))
    expect(items[2].onClick).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('renders nothing when hidden', () => {
    render(<ActionMenu show={false} position={{ x: 10, y: 10 }} items={items} onClose={() => {}} />)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})
