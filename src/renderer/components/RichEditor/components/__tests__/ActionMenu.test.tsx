// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { ActionMenu, type ActionMenuItem } from '../ActionMenu'

// The global @cherrystudio/ui mock supplies roles and tabIndex itself, so use the real menu primitives here.
vi.unmock('@cherrystudio/ui')

const items: ActionMenuItem[] = [
  { key: 'insert-above', label: 'Insert row above', onClick: vi.fn() },
  { key: 'insert-below', label: 'Insert row below', onClick: vi.fn() },
  { key: 'delete', label: 'Delete row', danger: true, onClick: vi.fn() }
]

function EditorWithMenu({ onClose }: { onClose: () => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  return (
    <>
      <button type="button">Before editor</button>
      <div ref={setAnchor} tabIndex={0}>
        <button type="button">Inside editor</button>
      </div>
      <button type="button">After editor</button>
      <ActionMenu show position={{ x: 10, y: 10 }} items={items} onClose={onClose} anchor={anchor} />
    </>
  )
}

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

  it('focuses the first item and moves between items with the arrow keys', async () => {
    const user = userEvent.setup()
    render(<ActionMenu show position={{ x: 10, y: 10 }} items={items} onClose={() => {}} />)
    expect(screen.getByRole('menuitem', { name: 'Insert row above' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Insert row below' })).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('menuitem', { name: 'Insert row above' })).toHaveFocus()
  })

  it.each([
    ['Tab', '{Tab}', 'After editor'],
    ['Shift+Tab', '{Shift>}{Tab}{/Shift}', 'Before editor']
  ])('moves focus to the control beside the editor on %s', async (_name, keys, expected) => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<EditorWithMenu onClose={onClose} />)
    await user.keyboard(keys)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: expected })).toHaveFocus()
  })
})
