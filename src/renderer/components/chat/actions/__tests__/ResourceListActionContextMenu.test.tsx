import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { commandService, menuRegistryService } from '@renderer/services/command'

import { menuEntries, useActionMenu } from '../bindMenu'
import { ResourceListActionContextMenu } from '../ResourceListActionContextMenu'

const openContextMenu = vi.fn()
const commandMenuMocks = vi.hoisted(() => ({
  props: [] as ReturnType<typeof menuEntries>[]
}))

// The native/cherry presentation-mode branching lives in CommandMenus and is its own concern; the
// point of this test is the *mode-independent* wrapper onContextMenu that identifies the clicked row.
// The mock just renders the children inside a span and we assert the right-click bubbles through it.
vi.mock('@renderer/components/command', () => ({
  CommandContextMenu: ({ children, ...props }: { children: ReactNode } & ReturnType<typeof menuEntries>) => {
    commandMenuMocks.props.push(props)
    return <span data-testid="command-context-menu">{children}</span>
  }
}))

vi.mock('../../resourceList/base', () => ({
  useResourceListActions: () => ({ openContextMenu }),
  useResourceListItemAccessors: () => ({ getItemId: (item: { id: string }) => item.id })
}))

describe('ResourceListActionContextMenu', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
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
      <ResourceListActionContextMenu
        item={{ id: 'topic-7', name: 'Topic 7' }}
        binding={menuEntries('resource.context', { resourceId: 'topic-7' }, () => [])}>
        <button type="button">Row</button>
      </ResourceListActionContextMenu>
    )

    // The wrapper onContextMenu fires on the right-click for both modes and carries the row identity.
    fireEvent.contextMenu(screen.getByText('Row'))

    expect(openContextMenu).toHaveBeenCalledWith('topic-7')
  })

  it('confirms deletion against the original row and rechecks availability after a native menu was opened', async () => {
    const submit = vi.fn()
    const show = vi.spyOn(ConfirmActionPopup, 'show').mockResolvedValue(false)
    let enabled = true
    function Row() {
      const binding = useActionMenu({
        location: 'topic.context',
        target: { topicId: 'selected' },
        ids: ['topic.delete'],
        read: () => [
          {
            id: 'delete',
            commandId: 'topic.delete',
            label: 'Delete',
            shortcut: '⌘⌫',
            danger: true,
            confirm: { title: 'Delete Selected?' },
            availability: { visible: true, enabled },
            children: []
          }
        ],
        run: submit
      })
      return (
        <ResourceListActionContextMenu item={{ id: 'selected', name: 'Selected' }} binding={binding}>
          <button type="button">Selected</button>
        </ResourceListActionContextMenu>
      )
    }
    render(<Row />)
    const menu = commandMenuMocks.props.at(-1)!
    const item = menuRegistryService.resolve('topic.context', menu.target, {}, menu.contributions).items[0]
    expect(item).toMatchObject({ type: 'command', command: 'topic.delete', destructive: true, shortcutLabel: '⌘⌫' })
    if (item.type !== 'command') throw new Error('Missing command')
    await commandService.execute(item.command, menu.target, item.args)
    expect(submit).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Delete Selected?' }))
    enabled = false
    await show.mock.calls[0][0].action()
    expect(submit).not.toHaveBeenCalled()
    enabled = true
    await commandService.execute(item.command, menu.target, item.args)
    await show.mock.calls[1][0].action()
    expect(submit).toHaveBeenCalledOnce()
    enabled = false
    await commandService.execute(item.command, menu.target, item.args)
    expect(show).toHaveBeenCalledTimes(2)
  })

  it('opens the same menu on touch long-press so the pin (favorite) entry is reachable', () => {
    openContextMenu.mockClear()
    commandMenuMocks.props = []

    render(
      <ResourceListActionContextMenu
        item={{ id: 'topic-7', name: 'Topic 7' }}
        binding={menuEntries('resource.context', { resourceId: 'topic-7' }, () => [])}>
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
      <ResourceListActionContextMenu
        item={{ id: 'topic-7', name: 'Topic 7' }}
        binding={menuEntries('resource.context', { resourceId: 'topic-7' }, () => [])}>
        <button type="button">Row</button>
      </ResourceListActionContextMenu>
    )

    touchPointerDown(screen.getByText('Row'))
    void act(() => vi.advanceTimersByTime(499))

    expect(openContextMenu).not.toHaveBeenCalled()
  })
})
