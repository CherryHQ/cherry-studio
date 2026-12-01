// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { composeStories } from '@storybook/react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import * as stories from '../popover.stories'

const { CompactMenu } = composeStories(stories)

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

const openMenu = async (name: string) => {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name }))
  // Radix mounts the content async
  await waitFor(() => expect(screen.getByRole('menu', { name })).toBeInTheDocument())
  return user
}

describe('CompactMenu story', () => {
  it('presents the Popover + MenuList pairing in menu mode with named menus and menu semantics', async () => {
    render(<CompactMenu />)
    await openMenu('Filter')
    const firstMenuItems = screen.getAllByRole('menuitemradio')
    expect(firstMenuItems.length).toBeGreaterThanOrEqual(4)
    // menu mode roves focus: items are reachable by keyboard, not by Tab
    firstMenuItems.forEach((item) => expect(item).toHaveAttribute('tabindex', '-1'))

    // the second menu opens on trigger click with the same semantics and its own name
    await openMenu('More actions')
    screen.getAllByRole('menuitem').forEach((item) => expect(item).toHaveAttribute('tabindex', '-1'))
  })

  it('advertises the trigger as a menu that controls the popup', async () => {
    render(<CompactMenu />)
    await openMenu('Filter')
    const trigger = screen.getByRole('button', { name: 'Filter' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const controlled = trigger.getAttribute('aria-controls')
    expect(controlled).toBeTruthy()
    // aria-controls must reference the role=menu element itself, not a wrapper around it.
    expect(document.getElementById(controlled as string)).toBe(screen.getByRole('menu', { name: 'Filter' }))
  })

  it('presents the Filter choices as a radio group with one checked item and a hidden decorative check', async () => {
    render(<CompactMenu />)
    await openMenu('Filter')
    const radios = screen.getAllByRole('menuitemradio')
    expect(radios).toHaveLength(4)
    expect(radios.map((item) => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false', 'false'])
    radios.forEach((item) => expect(item.querySelector('svg')).toHaveAttribute('aria-hidden', 'true'))
  })

  it('moves focus into the menu on open and transfers the radio check on keyboard activation', async () => {
    render(<CompactMenu />)
    const user = await openMenu('Filter')
    const radios = screen.getAllByRole('menuitemradio')

    // opening through the trigger moves focus to the first item, not leaving it on the trigger
    await waitFor(() => expect(radios[0]).toHaveFocus())

    await user.keyboard('{ArrowDown}')
    expect(radios[1]).toHaveFocus()
    await user.keyboard('{End}')
    expect(radios[3]).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    // wraps to the first item
    expect(radios[0]).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(radios[3]).toHaveFocus()
    await user.keyboard('{Home}')
    expect(radios[0]).toHaveFocus()

    // Enter activates the focused choice and moves the radio check
    await user.keyboard('{ArrowDown}')
    expect(radios[1]).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(screen.getAllByRole('menuitemradio').map((item) => item.getAttribute('aria-checked'))).toEqual([
        'false',
        'true',
        'false',
        'false'
      ])
    )
  })
})
