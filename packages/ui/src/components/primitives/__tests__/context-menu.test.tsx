// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuItemContent,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger
} from '../context-menu'
import { PortalContainerProvider } from '../portal-container'

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
})

// Helper: open the menu by firing a contextmenu event on the trigger.
function openMenu(trigger: Element) {
  act(() => {
    fireEvent.contextMenu(trigger, { button: 2 })
  })
}

describe('ContextMenu primitive', () => {
  it.each(['{Shift>}{F10}{/Shift}', '{ContextMenu}'])(
    'opens with %s and accepts the first pointer selection',
    async (keys) => {
      const user = userEvent.setup()
      const select = vi.fn()
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Options</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onSelect={select}>Run</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )
      screen.getByRole('button', { name: 'Options' }).focus()
      await user.keyboard(keys)
      await user.click(screen.getByRole('menuitem', { name: 'Run' }))
      expect(select).toHaveBeenCalledTimes(1)
    }
  )

  it.each(['disabled', 'prevented'])('does not open a %s keyboard trigger', async (mode) => {
    const user = userEvent.setup()
    render(
      <ContextMenu>
        <ContextMenuTrigger
          asChild
          disabled={mode === 'disabled'}
          onKeyDown={(event) => {
            if (mode === 'prevented') event.preventDefault()
          }}>
          <button type="button">Options</button>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>Run</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    )
    screen.getByRole('button', { name: 'Options' }).focus()
    await user.keyboard('{Shift>}{F10}{/Shift}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  describe('asChild trigger preserves consumer handlers', () => {
    it('left-click fires the consumer onClick on an asChild button', () => {
      const handleClick = vi.fn()
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button" onClick={handleClick}>
              Trigger
            </button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Item</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )
      fireEvent.click(screen.getByText('Trigger'))
      expect(handleClick).toHaveBeenCalledTimes(1)
    })

    it('pointerdown reaches the consumer handler (drag-handler regression guard)', () => {
      const handlePointerDown = vi.fn()
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button" onPointerDown={handlePointerDown}>
              Trigger
            </button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Item</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )
      fireEvent.pointerDown(screen.getByText('Trigger'))
      expect(handlePointerDown).toHaveBeenCalledTimes(1)
    })
  })

  describe('item selection', () => {
    it('fires onSelect exactly once when the user clicks a menu item', () => {
      const handleSelect = vi.fn()
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onSelect={handleSelect}>Delete</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )

      openMenu(screen.getByText('Trigger'))
      const item = screen.getByText('Delete')
      fireEvent.click(item)

      expect(handleSelect).toHaveBeenCalledTimes(1)
    })

    it('does not select the item under the pointer when opening with right click', () => {
      const handleSelect = vi.fn()
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onSelect={handleSelect}>Delete</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )

      openMenu(screen.getByText('Trigger'))
      fireEvent(screen.getByText('Delete'), new MouseEvent('pointerup', { bubbles: true, button: 2, cancelable: true }))

      expect(handleSelect).not.toHaveBeenCalled()
    })

    it('does not select the item under the pointer when the context menu opens from a primary-button gesture', () => {
      const handleSelect = vi.fn()
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onSelect={handleSelect}>Delete</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )

      openMenu(screen.getByText('Trigger'))
      fireEvent(screen.getByText('Delete'), new MouseEvent('pointerup', { bubbles: true, button: 0, cancelable: true }))

      expect(handleSelect).not.toHaveBeenCalled()

      fireEvent.click(screen.getByText('Delete'))

      expect(handleSelect).toHaveBeenCalledTimes(1)
    })

    it('clears the opening pointerup guard when the opening release happens outside the menu content', () => {
      let openingPointerUpListener: ((event: Event) => void) | null = null
      const addEventListener = vi.spyOn(window, 'addEventListener').mockImplementation(((type, listener, _options) => {
        if (type === 'pointerup' && typeof listener === 'function') {
          openingPointerUpListener = listener as (event: Event) => void
        }
        return undefined
      }) as Window['addEventListener'])

      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Delete</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )

      try {
        openMenu(screen.getByText('Trigger'))
      } finally {
        addEventListener.mockRestore()
      }
      const listener = openingPointerUpListener as ((event: Event) => void) | null
      expect(listener).not.toBeNull()
      listener?.(new MouseEvent('pointerup', { bubbles: true, button: 0, cancelable: true }))

      const itemPointerUp = new MouseEvent('pointerup', { bubbles: true, button: 0, cancelable: true })
      fireEvent(screen.getByText('Delete'), itemPointerUp)

      expect(itemPointerUp.defaultPrevented).toBe(false)
    })

    it('does not fire onSelect on disabled items', () => {
      const handleSelect = vi.fn()
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem disabled onSelect={handleSelect}>
              Delete
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )

      openMenu(screen.getByText('Trigger'))
      fireEvent.click(screen.getByText('Delete'))

      expect(handleSelect).not.toHaveBeenCalled()
    })
  })

  describe('Electron drag-region opt-out', () => {
    it('marks content and sub-content as no-drag so they stay clickable over titlebar drag regions', () => {
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Delete</ContextMenuItem>
            <ContextMenuSub open>
              <ContextMenuSubTrigger>More</ContextMenuSubTrigger>
              <ContextMenuSubContent>
                <ContextMenuItem>Sub item</ContextMenuItem>
              </ContextMenuSubContent>
            </ContextMenuSub>
          </ContextMenuContent>
        </ContextMenu>
      )

      openMenu(screen.getByText('Trigger'))

      expect(screen.getByText('Delete').closest('[data-slot="context-menu-content"]')).toHaveClass(
        '[-webkit-app-region:no-drag]'
      )
      expect(screen.getByText('Sub item').closest('[data-slot="context-menu-sub-content"]')).toHaveClass(
        '[-webkit-app-region:no-drag]'
      )
    })

    it('uses the z-[80] overlay layer so context menus opened inside popovers and dialogs stack above them', () => {
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Delete</ContextMenuItem>
            <ContextMenuSub open>
              <ContextMenuSubTrigger>More</ContextMenuSubTrigger>
              <ContextMenuSubContent>
                <ContextMenuItem>Sub item</ContextMenuItem>
              </ContextMenuSubContent>
            </ContextMenuSub>
          </ContextMenuContent>
        </ContextMenu>
      )

      openMenu(screen.getByText('Trigger'))

      expect(screen.getByText('Delete').closest('[data-slot="context-menu-content"]')).toHaveClass('z-[80]')
      expect(screen.getByText('Sub item').closest('[data-slot="context-menu-sub-content"]')).toHaveClass('z-[80]')
    })

    it('disables pointer events while closed so exit animations cannot intercept clicks (#31509)', () => {
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Delete</ContextMenuItem>
            <ContextMenuSub open>
              <ContextMenuSubTrigger>More</ContextMenuSubTrigger>
              <ContextMenuSubContent>
                <ContextMenuItem>Sub item</ContextMenuItem>
              </ContextMenuSubContent>
            </ContextMenuSub>
          </ContextMenuContent>
        </ContextMenu>
      )

      openMenu(screen.getByText('Trigger'))

      // Regression contract for #31509: closed-state pointer hit suppression during the fade-out animation.
      expect(screen.getByText('Delete').closest('[data-slot="context-menu-content"]')).toHaveClass(
        'data-[state=closed]:pointer-events-none'
      )
      expect(screen.getByText('Sub item').closest('[data-slot="context-menu-sub-content"]')).toHaveClass(
        'data-[state=closed]:pointer-events-none'
      )
    })
  })

  describe('item shortcuts', () => {
    it('renders the shortcut as a keycap chip that markdown kbd rules cannot restyle', () => {
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Trigger</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>
              <ContextMenuItemContent shortcut="⌘⇧Backspace">Delete permanently</ContextMenuItemContent>
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )

      openMenu(screen.getByText('Trigger'))

      // `.markdown kbd` lives in the last cascade layer, so a portaled menu inside markdown content
      // would let it override the chip utilities; the shortcut must not be a `kbd` element.
      const shortcut = screen.getByText('⌘⇧Backspace')
      expect(shortcut).toHaveAttribute('data-slot', 'context-menu-shortcut')
      expect(shortcut.tagName).not.toBe('KBD')
      expect(shortcut).toHaveClass('bg-muted')
    })
  })

  describe('portal container', () => {
    it('renders content inside the provider portal container', () => {
      const portalContainer = document.createElement('div')
      document.body.appendChild(portalContainer)

      try {
        render(
          <PortalContainerProvider container={portalContainer}>
            <ContextMenu>
              <ContextMenuTrigger asChild>
                <button type="button">Trigger</button>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem>Delete</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          </PortalContainerProvider>
        )

        openMenu(screen.getByText('Trigger'))

        expect(portalContainer).toContainElement(screen.getByText('Delete'))
      } finally {
        portalContainer.remove()
      }
    })
  })
})
