import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ActionMenu } from '../ActionMenu'

// The global setup stubs the dropdown primitives; this test needs the real menu behavior.
vi.mock('@cherrystudio/ui', async () => {
  const dropdown = await import('@cherrystudio/ui/components/primitives/dropdown-menu')
  return {
    DropdownMenu: dropdown.DropdownMenu,
    DropdownMenuContent: dropdown.DropdownMenuContent,
    DropdownMenuItem: dropdown.DropdownMenuItem,
    DropdownMenuTrigger: dropdown.DropdownMenuTrigger
  }
})

// jsdom has no checkVisibility(); production Chromium does. The stub keeps the visibility filter under test.
Element.prototype.checkVisibility ??= function (this: Element, opts?: { visibilityProperty?: boolean }) {
  const cs = this.ownerDocument.defaultView?.getComputedStyle(this)
  if (!cs || cs.display === 'none') return false
  return opts?.visibilityProperty ? cs.visibility !== 'hidden' : true
}

const renderMenu = (overrides: Partial<React.ComponentProps<typeof ActionMenu>> = {}) => {
  const onClose = vi.fn()
  const onInsert = vi.fn()
  const onDelete = vi.fn()
  render(
    <ActionMenu
      show
      position={{ x: 40, y: 60 }}
      onClose={onClose}
      items={[
        { key: 'insert', label: 'Insert row', onClick: onInsert },
        { key: 'delete', label: 'Delete row', danger: true, onClick: onDelete }
      ]}
      {...overrides}
    />
  )
  return { onClose, onInsert, onDelete }
}

describe('RichEditor ActionMenu', () => {
  afterEach(() => cleanup())

  it('renders a menu with menuitems when shown', async () => {
    renderMenu()
    expect(await screen.findByRole('menu')).toBeInTheDocument()
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['Insert row', 'Delete row'])
  })

  it('renders nothing while hidden', () => {
    renderMenu({ show: false })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('runs the item action and closes when an item is selected', async () => {
    const user = userEvent.setup()
    const { onClose, onInsert, onDelete } = renderMenu()
    await user.click(await screen.findByRole('menuitem', { name: 'Insert row' }))
    expect(onInsert).toHaveBeenCalledTimes(1)
    expect(onDelete).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('moves focus with the arrow keys and closes on Escape', async () => {
    const user = userEvent.setup()
    const { onClose, onInsert } = renderMenu()
    await screen.findByRole('menu')
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Insert row' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Delete row' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
    // Focus sits on the last item and the menu does not loop, so ArrowUp lands on the first one.
    await user.keyboard('{ArrowUp}{Enter}')
    expect(onInsert).toHaveBeenCalled()
  })

  it('returns focus to the element that had it before the menu opened', async () => {
    const user = userEvent.setup()
    const Harness = () => {
      const [show, setShow] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setShow(true)}>
            handle
          </button>
          <ActionMenu show={show} position={{ x: 0, y: 0 }} onClose={() => setShow(false)} items={[]} />
        </>
      )
    }
    render(<Harness />)
    const handle = screen.getByRole('button', { name: 'handle' })
    await user.click(handle)
    await screen.findByRole('menu')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(handle).toHaveFocus()
  })

  const tabItems = [
    { key: 'insert', label: 'Insert row', onClick: () => {} },
    { key: 'delete', label: 'Delete row', danger: true, onClick: () => {} }
  ]

  // `initiallyShown` opens the menu on mount without a click, so nothing on the page had focus before it.
  const renderTabHarness = ({ initiallyShown = false } = {}) => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const Harness = () => {
      const [show, setShow] = useState(initiallyShown)
      return (
        <>
          <button type="button">before</button>
          {initiallyShown ? null : (
            <button type="button" onClick={() => setShow(true)}>
              handle
            </button>
          )}
          <ActionMenu
            show={show}
            position={{ x: 0, y: 0 }}
            onClose={() => {
              onClose()
              setShow(false)
            }}
            items={tabItems}
          />
          {/* Invisible neighbor: Tab must skip it and land on the next visible element. */}
          <button type="button" style={{ display: 'none' }}>
            hidden
          </button>
          {/* Still tabbable, but Chromium silently ignores focus() on visibility:hidden elements. */}
          <button type="button" tabIndex={0} style={{ visibility: 'hidden' }}>
            invisible
          </button>
          <button type="button">after</button>
        </>
      )
    }
    render(<Harness />)
    return {
      user,
      onClose,
      before: screen.getByRole('button', { name: 'before' }),
      // display:none / visibility:hidden keep the buttons out of role queries.
      hidden: screen.getByText('hidden'),
      invisible: screen.getByText('invisible'),
      after: screen.getByRole('button', { name: 'after' })
    }
  }

  it('Tab closes the menu and moves focus to the next visible focusable element outside it', async () => {
    const { user, onClose, hidden, invisible, after } = renderTabHarness()
    await user.click(screen.getByRole('button', { name: 'handle' }))
    await screen.findByRole('menu')
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Insert row' })).toHaveFocus()
    await user.keyboard('{Tab}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    // Checked after unmount so the close-autofocus handler cannot have pulled focus back.
    expect(after).toHaveFocus()
    expect(hidden).not.toHaveFocus()
    expect(invisible).not.toHaveFocus()
    expect(onClose).toHaveBeenCalled()
  })

  it('Shift+Tab closes the menu and moves focus to the previous focusable element', async () => {
    const { user, onClose, before } = renderTabHarness()
    await user.click(screen.getByRole('button', { name: 'handle' }))
    await screen.findByRole('menu')
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Insert row' })).toHaveFocus()
    await user.keyboard('{Shift>}{Tab}{/Shift}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(before).toHaveFocus()
    expect(onClose).toHaveBeenCalled()
  })

  it('Tab closes the menu without moving focus when nothing was focused before it opened', async () => {
    const { user, onClose, before, after } = renderTabHarness({ initiallyShown: true })
    await screen.findByRole('menu')
    await user.keyboard('{ArrowDown}')
    // Radix removes its top-of-body focus guard together with the menu, so a transient jump there only shows up as an
    // event; the end state alone cannot tell the old fallback from the fix.
    const focused: Element[] = []
    const recordFocusIn = (event: FocusEvent) => focused.push(event.target as Element)
    document.addEventListener('focusin', recordFocusIn)
    await user.keyboard('{Tab}')
    document.removeEventListener('focusin', recordFocusIn)
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(focused.filter((el) => !el.closest('[role="menu"]'))).toEqual([])
    expect(document.body).toHaveFocus()
    expect(after).not.toHaveFocus()
    expect(before).not.toHaveFocus()
    expect(onClose).toHaveBeenCalled()
  })
})
