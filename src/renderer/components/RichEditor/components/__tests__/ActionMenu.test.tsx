// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { Dialog, DialogContent, DialogTitle } from '@cherrystudio/ui'

import { ActionMenu, type ActionMenuItem } from '../ActionMenu'

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false
  }
  if (!HTMLElement.prototype.releasePointerCapture) {
    HTMLElement.prototype.releasePointerCapture = () => {}
  }
  if (!HTMLElement.prototype.setPointerCapture) {
    HTMLElement.prototype.setPointerCapture = () => {}
  }
  HTMLElement.prototype.scrollIntoView = () => {}
})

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

  it.each([
    ['Ctrl+Tab', '{Control>}{Tab}{/Control}'],
    ['Ctrl+Shift+Tab', '{Control>}{Shift>}{Tab}{/Shift}{/Control}'],
    ['Meta+Tab', '{Meta>}{Tab}{/Meta}']
  ])('leaves the %s application chord alone', async (_name, keys) => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const commandListener = vi.fn()
    document.addEventListener('keydown', commandListener)
    render(<EditorWithMenu onClose={onClose} />)
    await user.keyboard(keys)
    document.removeEventListener('keydown', commandListener)
    // Not a focus handoff: the menu stays open and the chord reaches the window command listener.
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(commandListener).toHaveBeenCalled()
  })

  it('portals into the dialog focus scope so arrow keys reach the menu', async () => {
    const user = userEvent.setup()
    render(<DialogWithEditorMenu show onClose={() => {}} />)
    const dialog = await screen.findByRole('dialog')
    const menu = await screen.findByRole('menu')
    expect(dialog.contains(menu)).toBe(true)
    expect(screen.getByRole('menuitem', { name: 'Insert row above' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Insert row below' })).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('menuitem', { name: 'Insert row above' })).toHaveFocus()
  })

  it('converts viewport coordinates to the dialog content box when portaled into a dialog', async () => {
    const { rerender } = render(<DialogWithEditorMenu show={false} onClose={() => {}} />)
    const dialog = await screen.findByRole('dialog')
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 40,
      right: 500,
      bottom: 340,
      width: 400,
      height: 300,
      x: 100,
      y: 40,
      toJSON: () => ({})
    })
    rerender(<DialogWithEditorMenu show onClose={() => {}} />)
    const menu = await screen.findByRole('menu')
    // The styled wrapper is the menu's parent; role="menu" sits on the inner list.
    const popup = menu.parentElement as HTMLElement
    expect(popup.parentElement).toBe(dialog)
    // position { x: 120, y: 90 } against the dialog box at (100, 40): absolute offsets (20, 50).
    expect(popup).toHaveStyle({ position: 'absolute', left: '20px', top: '50px' })
  })
})

function DialogWithEditorMenu({ show, onClose }: { show: boolean; onClose: () => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  return (
    <Dialog open>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>Create note</DialogTitle>
        <div ref={setAnchor} tabIndex={0}>
          <button type="button">Inside editor</button>
        </div>
        <ActionMenu show={show} position={{ x: 120, y: 90 }} items={items} onClose={onClose} anchor={anchor} />
      </DialogContent>
    </Dialog>
  )
}
