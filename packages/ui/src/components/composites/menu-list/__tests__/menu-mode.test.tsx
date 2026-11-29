// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Command } from 'cmdk'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Popover, PopoverContent, PopoverTrigger } from '../../../primitives/popover'
import { MenuItem, MenuList } from '../menu-item'

describe('MenuList menu mode', () => {
  it('keeps plain list semantics by default', () => {
    render(
      <MenuList>
        <MenuItem label="Alpha" />
        <MenuItem label="Beta" />
      </MenuList>
    )
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0)
    expect(screen.getByText('Alpha')).not.toHaveAttribute('tabindex', '-1')
  })

  it('adds menu roles and removes items from the tab order when menu is set', () => {
    render(
      <MenuList menu>
        <MenuItem label="Alpha" />
        <MenuItem label="Beta" />
      </MenuList>
    )
    expect(screen.getByRole('menu')).toBeInTheDocument()
    const items = screen.getAllByRole('menuitem')
    expect(items).toHaveLength(2)
    for (const item of items) expect(item).toHaveAttribute('tabindex', '-1')
  })

  it('focuses the first item on mount', () => {
    render(
      <MenuList menu>
        <MenuItem label="Alpha" />
        <MenuItem label="Beta" />
      </MenuList>
    )
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus()
  })

  it('moves focus with ArrowDown/ArrowUp and wraps around', async () => {
    const user = userEvent.setup()
    render(
      <MenuList menu>
        <MenuItem label="Alpha" />
        <MenuItem label="Beta" />
        <MenuItem label="Gamma" />
      </MenuList>
    )
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Beta' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Gamma' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('menuitem', { name: 'Gamma' })).toHaveFocus()
  })

  it('supports Home/End and skips disabled items', async () => {
    const user = userEvent.setup()
    render(
      <MenuList menu>
        <MenuItem label="Alpha" />
        <MenuItem label="Beta" disabled />
        <MenuItem label="Gamma" />
      </MenuList>
    )
    await user.keyboard('{End}')
    expect(screen.getByRole('menuitem', { name: 'Gamma' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Gamma' })).toHaveFocus()
    await user.keyboard('{Home}')
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus()
  })

  it('focuses the matching item for single-character typeahead', async () => {
    const user = userEvent.setup()
    render(
      <MenuList menu>
        <MenuItem label="Alpha" />
        <MenuItem label="Beta" />
        <MenuItem label="Gamma" />
      </MenuList>
    )
    await user.keyboard('g')
    expect(screen.getByRole('menuitem', { name: 'Gamma' })).toHaveFocus()
  })

  it('does not intercept typing, Home or End inside an input embedded in the menu', async () => {
    const user = userEvent.setup()
    render(
      <MenuList menu>
        <input aria-label="Filter" />
        <MenuItem label="Beta" />
      </MenuList>
    )
    const input = screen.getByLabelText('Filter')
    await user.click(input)
    await user.keyboard('b{Home}{End}{ArrowDown}')
    expect(input).toHaveValue('b')
    expect(input).toHaveFocus()
  })

  it.each(['', 'true', 'plaintext-only'])(
    'does not intercept typing inside a contenteditable="%s" element in the menu',
    async (value) => {
      const user = userEvent.setup()
      render(
        <MenuList menu>
          <div aria-label="Editor" contentEditable={(value || 'true') as 'true'} data-value={value} />
          <MenuItem label="Beta" />
        </MenuList>
      )
      const editor = screen.getByLabelText<HTMLElement>('Editor')
      // jsdom does not compute isContentEditable, so mirror what a browser reports.
      Object.defineProperty(editor, 'isContentEditable', { value: true })
      editor.focus()
      await user.keyboard('b')
      expect(screen.getByRole('menuitem', { name: 'Beta' })).not.toHaveFocus()
    }
  )

  it('lets typeahead match the first item when no item is focused', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <button type="button">outside</button>
        <MenuList menu tabIndex={-1}>
          <MenuItem label="Sync" />
          <MenuItem label="Save" />
        </MenuList>
      </div>
    )
    // The list only sees keys that bubble from inside it, so focus the menu element itself.
    screen.getByRole('menu').focus()
    await user.keyboard('s')
    expect(screen.getByRole('menuitem', { name: 'Sync' })).toHaveFocus()
  })

  it('announces single-choice items as menuitemradio with aria-checked', () => {
    render(
      <MenuList menu>
        <MenuItem label="All" active={true} />
        <MenuItem label="Installed" active={false} />
        <MenuItem label="Plain action" />
      </MenuList>
    )
    const radios = screen.getAllByRole('menuitemradio')
    expect(radios).toHaveLength(2)
    expect(screen.getByRole('menuitemradio', { name: 'All', checked: true })).toBeInTheDocument()
    expect(screen.getByRole('menuitemradio', { name: 'Installed', checked: false })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Plain action' })).toBeInTheDocument()
  })

  it('keeps caller key handlers working alongside menu navigation', async () => {
    const user = userEvent.setup()
    const onKeyDown: Array<string> = []
    render(
      <MenuList menu onKeyDown={(event) => onKeyDown.push(event.key)}>
        <MenuItem label="Alpha" />
      </MenuList>
    )
    await user.keyboard('{ArrowDown}')
    expect(onKeyDown).toEqual(['ArrowDown'])
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus()
  })
})

describe('MenuList keyboard and ref boundaries', () => {
  const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollDescriptor)
    else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
  })
  it('activates a portaled menu option without selecting the enclosing Command row', async () => {
    const user = userEvent.setup()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    const onFilter = vi.fn()
    const onSelect = vi.fn()
    render(
      <Command>
        <Command.List>
          <Command.Item onSelect={onSelect}>New assistant</Command.Item>
        </Command.List>
        {createPortal(
          <MenuList menu>
            <MenuItem label="All" />
            <MenuItem label="Mine" onClick={onFilter} />
          </MenuList>,
          document.body
        )}
      </Command>
    )
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onFilter).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('cycles repeated-letter typeahead through every matching transport', async () => {
    const user = userEvent.setup()
    render(
      <MenuList menu>
        <MenuItem label="All" />
        <MenuItem label="STDIO" />
        <MenuItem label="SSE" />
        <MenuItem label="Streamable HTTP" />
      </MenuList>
    )
    await user.keyboard('s')
    expect(screen.getByRole('menuitem', { name: 'STDIO' })).toHaveFocus()
    await user.keyboard('s')
    expect(screen.getByRole('menuitem', { name: 'SSE' })).toHaveFocus()
    await user.keyboard('s')
    expect(screen.getByRole('menuitem', { name: 'Streamable HTTP' })).toHaveFocus()
  })

  it.each([false, true])('runs callback-ref disposal on detach (menu=%s)', (menu) => {
    const dispose = vi.fn()
    const ref = vi.fn(() => dispose)
    const view = render(
      <MenuList menu={menu} ref={ref}>
        <MenuItem label="Alpha" />
      </MenuList>
    )
    view.unmount()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})

describe('MenuList preserved behavior', () => {
  it('keeps multi-character prefix search', async () => {
    const user = userEvent.setup()
    render(
      <MenuList menu>
        <MenuItem label="All" />
        <MenuItem label="Beta" />
        <MenuItem label="Bravo" />
      </MenuList>
    )
    await user.keyboard('br')
    expect(screen.getByRole('menuitem', { name: 'Bravo' })).toHaveFocus()
  })

  it('preserves object refs and clears them on detach', () => {
    const ref = { current: null as HTMLDivElement | null }
    const view = render(
      <MenuList menu ref={ref}>
        <MenuItem label="Alpha" />
      </MenuList>
    )
    expect(ref.current).toBe(screen.getByRole('menu'))
    view.unmount()
    expect(ref.current).toBeNull()
  })

  it('does not detach a stable callback ref on ordinary rerender', async () => {
    const user = userEvent.setup()
    const dispose = vi.fn()
    const ref = vi.fn(() => dispose)
    function Fixture() {
      const [count, setCount] = useState(0)
      return (
        <>
          <button onClick={() => setCount(count + 1)}>Rerender {count}</button>
          <MenuList menu ref={ref}>
            <MenuItem label="Alpha" />
          </MenuList>
        </>
      )
    }
    const view = render(<Fixture />)
    await user.click(screen.getByRole('button', { name: 'Rerender 0' }))
    expect(dispose).not.toHaveBeenCalled()
    expect(ref).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})

describe('MenuList as the Popover content element', () => {
  it('makes the trigger control the element that has role="menu"', async () => {
    const user = userEvent.setup()
    render(
      <Popover>
        <PopoverTrigger aria-haspopup="menu">Open</PopoverTrigger>
        <PopoverContent asChild>
          <MenuList menu>
            <MenuItem label="Alpha" />
          </MenuList>
        </PopoverContent>
      </Popover>
    )
    const trigger = screen.getByRole('button', { name: 'Open' })
    await user.click(trigger)
    const menu = screen.getByRole('menu')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.getElementById(trigger.getAttribute('aria-controls') as string)).toBe(menu)
  })

  it('keeps arrow keys working after a click on the menu padding', async () => {
    const user = userEvent.setup()
    render(
      <Popover defaultOpen>
        <PopoverTrigger aria-haspopup="menu">Open</PopoverTrigger>
        <PopoverContent asChild>
          <MenuList menu>
            <MenuItem label="Alpha" />
            <MenuItem label="Beta" />
          </MenuList>
        </PopoverContent>
      </Popover>
    )
    const menu = screen.getByRole('menu')
    await user.click(menu)
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus()
  })

  it.each([
    ['Tab', false, 'After'],
    ['Shift+Tab', true, 'Before']
  ])(
    'moves focus out of the menu on the first %s after a click on the menu padding',
    async (_name, shiftKey, outside) => {
      const user = userEvent.setup()
      render(
        <>
          <button type="button">Before</button>
          <Popover defaultOpen>
            <PopoverTrigger aria-haspopup="menu">Open</PopoverTrigger>
            <PopoverContent asChild>
              <MenuList menu>
                <MenuItem label="Alpha" />
                <MenuItem label="Beta" />
              </MenuList>
            </PopoverContent>
          </Popover>
          <button type="button">After</button>
        </>
      )
      const menu = screen.getByRole('menu')
      await user.click(menu)
      expect(menu).toHaveFocus()

      fireEvent.keyDown(menu, { key: 'Tab', shiftKey })

      expect(screen.getByRole('button', { name: outside })).toHaveFocus()
    }
  )

  it('skips a retained hidden background control when leaving the menu with Tab from the padding', async () => {
    const user = userEvent.setup()
    render(
      <>
        <Popover defaultOpen>
          <PopoverTrigger aria-haspopup="menu">Open</PopoverTrigger>
          <PopoverContent asChild>
            <MenuList menu>
              <MenuItem label="Alpha" />
              <MenuItem label="Beta" />
            </MenuList>
          </PopoverContent>
        </Popover>
        <div style={{ display: 'none' }}>
          <button type="button">Hidden Settings</button>
        </div>
        <div inert>
          <button type="button">Inert control</button>
        </div>
        <button type="button">Visible After</button>
      </>
    )
    const menu = screen.getByRole('menu')
    await user.click(menu)

    fireEvent.keyDown(menu, { key: 'Tab' })

    expect(screen.getByRole('button', { name: 'Visible After' })).toHaveFocus()
  })

  it('falls back to the edge item when no control after the opener can take focus', async () => {
    const user = userEvent.setup()
    render(
      <>
        <Popover defaultOpen>
          <PopoverTrigger aria-haspopup="menu">Open</PopoverTrigger>
          <PopoverContent asChild>
            <MenuList menu>
              <MenuItem label="Alpha" />
              <MenuItem label="Beta" />
            </MenuList>
          </PopoverContent>
        </Popover>
        <div style={{ display: 'none' }}>
          <button type="button">Hidden Settings</button>
        </div>
      </>
    )
    const menu = screen.getByRole('menu')
    await user.click(menu)

    fireEvent.keyDown(menu, { key: 'Tab' })

    expect(screen.getByRole('menuitem', { name: 'Beta' })).toHaveFocus()
  })

  it('stays inside the dialog that owns the opener when leaving with Tab', async () => {
    const user = userEvent.setup()
    render(
      <>
        <div role="dialog" aria-label="Owner">
          <Popover defaultOpen>
            <PopoverTrigger aria-haspopup="menu">Open</PopoverTrigger>
            <PopoverContent asChild>
              <MenuList menu>
                <MenuItem label="Alpha" />
              </MenuList>
            </PopoverContent>
          </Popover>
          <button type="button">Inside After</button>
        </div>
        <button type="button">Outside After</button>
      </>
    )
    const menu = screen.getByRole('menu')
    await user.click(menu)

    fireEvent.keyDown(menu, { key: 'Tab' })

    expect(screen.getByRole('button', { name: 'Inside After' })).toHaveFocus()
  })

  it('falls back to an edge item when the shell has no opener to leave from', async () => {
    const user = userEvent.setup()
    render(
      <MenuList menu>
        <MenuItem label="Alpha" />
        <MenuItem label="Beta" />
      </MenuList>
    )
    const menu = screen.getByRole('menu')
    await user.click(menu)

    fireEvent.keyDown(menu, { key: 'Tab' })

    expect(screen.getByRole('menuitem', { name: 'Beta' })).toHaveFocus()
  })

  it('focuses the first item again when a retained menu node flips from closed back to open', async () => {
    render(
      <>
        <button type="button">Outside</button>
        <MenuList menu data-state="open">
          <MenuItem label="Alpha" />
          <MenuItem label="Beta" />
        </MenuList>
      </>
    )
    const menu = screen.getByRole('menu')
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus()

    menu.setAttribute('data-state', 'closed')
    screen.getByRole('button', { name: 'Outside' }).focus()
    menu.setAttribute('data-state', 'open')

    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus())
  })

  it('keeps the documented menu-list data-slot when a wrapper such as PopoverContent asChild passes its own', () => {
    render(
      <MenuList menu data-slot="popover-content">
        <MenuItem label="Alpha" />
      </MenuList>
    )
    expect(screen.getByRole('menu')).toHaveAttribute('data-slot', 'menu-list')
  })
})
