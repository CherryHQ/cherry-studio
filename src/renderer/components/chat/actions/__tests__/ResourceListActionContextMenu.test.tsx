import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ResourceListActionContextMenu } from '../ResourceListActionContextMenu'

const openContextMenu = vi.fn()
const commandMenuMocks = vi.hoisted(() => ({
  props: [] as Array<{ getExtraItems?: () => unknown; extraItems?: unknown }>
}))
const actionMenuItemMocks = vi.hoisted(() => ({
  actionsToCommandMenuExtraItems: vi.fn(() => [])
}))

// The native/cherry presentation-mode branching lives in CommandMenus and is its own concern; the
// point of this test is the *mode-independent* wrapper onContextMenu that identifies the clicked row.
// The mock just renders the children inside a span and we assert the right-click bubbles through it.
vi.mock('@renderer/components/command', () => ({
  CommandContextMenu: ({ children, ...props }: { children: ReactNode; getExtraItems?: () => unknown }) => {
    commandMenuMocks.props.push(props)
    return <span data-testid="command-context-menu">{children}</span>
  }
}))

vi.mock('../../resourceList/base', () => ({
  useResourceListActions: () => ({ openContextMenu }),
  useResourceListItemAccessors: () => ({ getItemId: (item: { id: string }) => item.id })
}))

vi.mock('../actionMenuItems', () => ({
  actionsToCommandMenuExtraItems: actionMenuItemMocks.actionsToCommandMenuExtraItems
}))

describe('ResourceListActionContextMenu', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function touchPointerDown(element: Element, init: { clientX?: number; clientY?: number } = {}) {
    const event = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      clientX: init.clientX ?? 12,
      clientY: init.clientY ?? 24
    })
    Object.defineProperties(event, {
      pointerId: { value: 1 },
      pointerType: { value: 'touch' },
      isPrimary: { value: true }
    })
    fireEvent(element, event)
  }

  it('sets the active item on the right-click itself, independent of the presentation mode', () => {
    openContextMenu.mockClear()
    commandMenuMocks.props = []

    render(
      <ResourceListActionContextMenu actions={[]} item={{ id: 'topic-7', name: 'Topic 7' }} onAction={vi.fn()}>
        <button type="button">Row</button>
      </ResourceListActionContextMenu>
    )

    // The wrapper onContextMenu fires on the right-click for both modes and carries the row identity.
    fireEvent.contextMenu(screen.getByText('Row'))

    expect(openContextMenu).toHaveBeenCalledWith('topic-7')
  })

  it('opens the same menu on touch long-press so the pin (favorite) entry is reachable', () => {
    openContextMenu.mockClear()
    commandMenuMocks.props = []

    render(
      <ResourceListActionContextMenu actions={[]} item={{ id: 'topic-7', name: 'Topic 7' }} onAction={vi.fn()}>
        <button type="button">Row</button>
      </ResourceListActionContextMenu>
    )

    touchPointerDown(screen.getByText('Row'))
    expect(openContextMenu).not.toHaveBeenCalled()

    void act(() => vi.advanceTimersByTime(500))

    // The synthetic contextmenu bubbles through the wrapper, which marks the
    // row active before CommandContextMenu resolves the pin action.
    expect(openContextMenu).toHaveBeenCalledWith('topic-7')
  })

  it('does not mark the row active on a short touch tap', () => {
    openContextMenu.mockClear()

    render(
      <ResourceListActionContextMenu actions={[]} item={{ id: 'topic-7', name: 'Topic 7' }} onAction={vi.fn()}>
        <button type="button">Row</button>
      </ResourceListActionContextMenu>
    )

    touchPointerDown(screen.getByText('Row'))
    void act(() => vi.advanceTimersByTime(499))

    expect(openContextMenu).not.toHaveBeenCalled()
  })
})
