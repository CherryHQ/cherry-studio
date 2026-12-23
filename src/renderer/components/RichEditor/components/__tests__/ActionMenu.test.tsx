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
    const { onClose } = renderMenu()
    await screen.findByRole('menu')
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Insert row' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Delete row' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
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
})
