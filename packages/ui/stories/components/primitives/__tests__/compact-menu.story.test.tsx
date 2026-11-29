// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { CompactMenu } from '../popover.stories'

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
  const renderFn = CompactMenu.render
  if (!renderFn) throw new Error('CompactMenu story has no render function')
  const utils = render(<>{renderFn({} as never, {} as never)}</>)
  // the first popover renders defaultOpen; Radix mounts its content async
  await waitFor(() => expect(screen.getAllByRole('menu')).toHaveLength(1))
  return utils
}

describe('CompactMenu story', () => {
  it('presents the Popover + MenuList pairing in menu mode with menu semantics', async () => {
    await renderStory()
    const firstMenuItems = screen.getAllByRole('menuitem')
    expect(firstMenuItems.length).toBeGreaterThanOrEqual(4)
    // menu mode roves focus: items are reachable by keyboard, not by Tab
    firstMenuItems.forEach((item) => expect(item).toHaveAttribute('tabindex', '-1'))

    // the second menu opens on trigger click with the same semantics
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument())
    screen.getAllByRole('menuitem').forEach((item) => expect(item).toHaveAttribute('tabindex', '-1'))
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
