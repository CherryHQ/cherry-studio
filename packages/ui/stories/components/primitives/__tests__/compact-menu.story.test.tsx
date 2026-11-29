// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { composeStories } from '@storybook/react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

const renderStory = async () => {
  const utils = render(<CompactMenu />)
  // the first popover renders defaultOpen; Radix mounts its content async
  await waitFor(() => expect(screen.getAllByRole('menu')).toHaveLength(1))
  return utils
}

describe('CompactMenu story', () => {
  it('presents the Popover + MenuList pairing in menu mode with menu semantics', async () => {
    await renderStory()
    const firstMenuItems = screen.getAllByRole('menuitemradio')
    expect(firstMenuItems.length).toBeGreaterThanOrEqual(4)
    // menu mode roves focus: items are reachable by keyboard, not by Tab
    firstMenuItems.forEach((item) => expect(item).toHaveAttribute('tabindex', '-1'))

    // the second menu opens on trigger click with the same semantics
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument())
    screen.getAllByRole('menuitem').forEach((item) => expect(item).toHaveAttribute('tabindex', '-1'))
  })

  it('advertises the trigger as a menu that controls the popup', async () => {
    await renderStory()
    const trigger = screen.getByRole('button', { name: 'Filter' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    // the first popover renders defaultOpen
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const controlled = trigger.getAttribute('aria-controls')
    expect(controlled).toBeTruthy()
    // aria-controls must reference the role=menu element itself, not a wrapper around it.
    expect(document.getElementById(controlled as string)).toBe(screen.getAllByRole('menu')[0])
  })

  it('presents the Filter choices as a radio group with one checked item and a hidden decorative check', async () => {
    await renderStory()
    const radios = screen.getAllByRole('menuitemradio')
    expect(radios).toHaveLength(4)
    expect(radios.map((item) => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false', 'false'])
    radios.forEach((item) => expect(item.querySelector('svg')).toHaveAttribute('aria-hidden', 'true'))
  })

  it('moves focus between items with the arrow keys and Home/End', async () => {
    await renderStory()
    const menu = screen.getAllByRole('menu')[0]
    const items = Array.from(menu.querySelectorAll<HTMLElement>('[data-slot="menu-item"]'))
    expect(items.length).toBeGreaterThanOrEqual(4)

    items[0].focus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(items[items.length - 1])
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    // wraps to the first item
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[items.length - 1])
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(document.activeElement).toBe(items[0])
  })
})
