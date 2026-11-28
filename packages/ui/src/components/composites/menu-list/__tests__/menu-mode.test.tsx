// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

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

  it('does not intercept typing inside an embedded search input', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <input aria-label="Filter" />
        <MenuList menu autoFocusItem={false}>
          <MenuItem label="Beta" />
        </MenuList>
      </div>
    )
    const input = screen.getByLabelText('Filter')
    await user.click(input)
    await user.keyboard('b')
    expect(input).toHaveValue('b')
    expect(screen.getByRole('menuitem', { name: 'Beta' })).not.toHaveFocus()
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
