import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Activity } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@cherrystudio/ui'

import {
  SessionHoverPreview,
  SessionHoverPreviewGroup,
  useSessionHoverPreviewContextMenu
} from '../SessionHoverPreview'

vi.mock('@cherrystudio/ui', async (original) => original())

function List({ enabled = true, first = true }: { enabled?: boolean; first?: boolean }) {
  return (
    <SessionHoverPreviewGroup enabled={enabled}>
      <div data-testid="list">
        {first && (
          <SessionHoverPreview id="a" content="Preview A">
            <span>Title A</span>
          </SessionHoverPreview>
        )}
        <SessionHoverPreview id="b" content="Preview B">
          <span>Title B</span>
        </SessionHoverPreview>
        <span>List gap</span>
      </div>
    </SessionHoverPreviewGroup>
  )
}

function MenuRow({ id }: { id: string }) {
  const onOpenChange = useSessionHoverPreviewContextMenu(id)
  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger>
        <SessionHoverPreview id={id} content={`Preview ${id}`}>
          <span>{`Title ${id}`}</span>
        </SessionHoverPreview>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem>{`Rename ${id}`}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const advanceTime = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

async function openAfterHoverDelay(text: string) {
  await advanceTime(500)
  expect(screen.getByText(text)).toBeVisible()
}

function pressEscape() {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' })
}

// Native pointer transitions carry relatedTarget across the trigger and preview.
function movePointer(from: Element, to: Element) {
  fireEvent(from, new MouseEvent('pointerout', { bubbles: true, relatedTarget: to }))
  fireEvent(to, new MouseEvent('pointerover', { bubbles: true, relatedTarget: from }))
}

describe('Session hover previews', () => {
  it('waits initially, switches immediately without overlapping cards, and resets outside the list', async () => {
    render(
      <>
        <List />
        <span>Outside</span>
      </>
    )
    fireEvent.pointerOver(screen.getByText('Title A'))
    await advanceTime(499)
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
    await advanceTime(1)
    expect(screen.getByText('Preview A')).toBeVisible()
    movePointer(screen.getByText('Title A'), screen.getByText('Title B'))
    expect(screen.getByText('Preview B')).toBeVisible()
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
    await advanceTime(150)
    expect(screen.getByText('Preview B')).toBeVisible()
    movePointer(screen.getByText('Title B'), screen.getByText('List gap'))
    await advanceTime(100)
    expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
    movePointer(screen.getByText('List gap'), screen.getByText('Title A'))
    expect(screen.getByText('Preview A')).toBeVisible()
    movePointer(screen.getByText('Title A'), screen.getByText('Preview A'))
    await advanceTime(150)
    expect(screen.getByText('Preview A')).toBeVisible()
    movePointer(screen.getByText('Preview A'), screen.getByText('Outside'))
    await advanceTime(100)
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
    movePointer(screen.getByText('Outside'), screen.getByText('Title B'))
    expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
    await openAfterHoverDelay('Preview B')
  })

  it.each(['body', 'editor'])(
    'cancels pending and open previews with Escape while %s has focus',
    async (focusTarget) => {
      render(
        <>
          <List />
          <input aria-label="Message editor" onKeyDown={(event) => event.stopPropagation()} />
        </>
      )
      const focus = focusTarget === 'editor' ? screen.getByRole('textbox') : document.body
      if (focusTarget === 'editor') focus.focus()
      expect(focus).toHaveFocus()
      fireEvent.pointerOver(screen.getByText('Title A'))
      expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
      pressEscape()
      await advanceTime(650)
      expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
      expect(focus).toHaveFocus()

      movePointer(screen.getByText('Title A'), screen.getByText('Title B'))
      expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
      await openAfterHoverDelay('Preview B')
      movePointer(screen.getByText('Title B'), screen.getByText('Title A'))
      expect(screen.getByText('Preview A')).toBeVisible()
      pressEscape()
      expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
      movePointer(screen.getByText('Title A'), screen.getByText('Title B'))
      expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
      await openAfterHoverDelay('Preview B')
    }
  )

  it('cancels pending opens on scroll and clears previews on Escape or window blur', async () => {
    render(<List />)
    fireEvent.pointerOver(screen.getByText('Title A'))
    fireEvent.scroll(screen.getByTestId('list'))
    await advanceTime(650)
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
    fireEvent.pointerOver(screen.getByText('Title B'))
    await openAfterHoverDelay('Preview B')
    pressEscape()
    expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
    fireEvent.pointerOver(screen.getByText('Title A'))
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
    await openAfterHoverDelay('Preview A')
    fireEvent.blur(window)
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
  })

  it.each(['pending', 'title', 'preview'])(
    'suppresses the %s preview for the entire context menu lifetime and restores cold hover afterward',
    async (target) => {
      render(
        <SessionHoverPreviewGroup>
          <MenuRow id="A" />
          <MenuRow id="B" />
          <span>List gap</span>
        </SessionHoverPreviewGroup>
      )
      const title = screen.getByText('Title A')
      fireEvent.pointerOver(title)
      if (target !== 'pending') await openAfterHoverDelay('Preview A')
      const source = target === 'preview' ? screen.getByText('Preview A') : title
      fireEvent.contextMenu(source)
      expect(screen.getByRole('menuitem', { name: 'Rename A' })).toBeVisible()
      await advanceTime(100)
      expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
      movePointer(title, screen.getByText('List gap'))
      movePointer(screen.getByText('List gap'), title)
      await advanceTime(650)
      expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
      expect(screen.getByRole('menuitem', { name: 'Rename A' })).toBeVisible()
      movePointer(title, screen.getByText('Title B'))
      await advanceTime(650)
      expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
      pressEscape()
      await advanceTime(100)
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      movePointer(screen.getByText('Title B'), screen.getByText('List gap'))
      movePointer(screen.getByText('List gap'), title)
      expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
      await openAfterHoverDelay('Preview A')
    }
  )
  it('releases preview suppression when the row owning an open menu unmounts', async () => {
    function MenuList({ first = true }: { first?: boolean }) {
      return (
        <SessionHoverPreviewGroup>
          {first && <MenuRow id="A" />}
          <MenuRow id="B" />
          <span>List gap</span>
        </SessionHoverPreviewGroup>
      )
    }
    const view = render(<MenuList />)
    fireEvent.contextMenu(screen.getByText('Title A'))
    expect(screen.getByRole('menuitem', { name: 'Rename A' })).toBeVisible()
    view.rerender(<MenuList first={false} />)
    await advanceTime(100)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    fireEvent.pointerOver(screen.getByText('Title B'))
    expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
    await openAfterHoverDelay('Preview B')
  })
  it('removes a deleted row preview and resets a hidden list on return', async () => {
    const view = render(<List />)
    fireEvent.pointerOver(screen.getByText('Title A'))
    await openAfterHoverDelay('Preview A')
    view.rerender(<List first={false} />)
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
    fireEvent.pointerOver(screen.getByText('Title B'))
    expect(screen.getByText('Preview B')).toBeVisible()
    view.rerender(<List first={false} enabled={false} />)
    expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
    view.rerender(<List enabled />)
    fireEvent.pointerOver(screen.getByText('Title A'))
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
    await openAfterHoverDelay('Preview A')
  })

  it('resets an Activity-hidden list and does not warm another list', async () => {
    const view = render(
      <Activity mode="visible">
        <List />
      </Activity>
    )
    fireEvent.pointerOver(screen.getByText('Title A'))
    await openAfterHoverDelay('Preview A')
    view.rerender(
      <Activity mode="hidden">
        <List />
      </Activity>
    )
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument()
    view.rerender(
      <Activity mode="visible">
        <List />
      </Activity>
    )
    fireEvent.pointerOver(screen.getByText('Title B'))
    expect(screen.queryByText('Preview B')).not.toBeInTheDocument()
    await openAfterHoverDelay('Preview B')
    view.rerender(
      <>
        <Activity mode="visible">
          <List />
        </Activity>
        <SessionHoverPreviewGroup>
          <SessionHoverPreview id="c" content="Preview C">
            <span>Title C</span>
          </SessionHoverPreview>
        </SessionHoverPreviewGroup>
      </>
    )
    fireEvent.pointerOver(screen.getByText('Title C'))
    expect(screen.queryByText('Preview C')).not.toBeInTheDocument()
    await openAfterHoverDelay('Preview C')
  })
})
