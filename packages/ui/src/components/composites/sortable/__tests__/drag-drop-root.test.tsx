// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { useDraggable } from '@dnd-kit/react'
import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity, useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { BUTTON_HANDLE_DRAG_SENSORS, DragDropRoot } from '../drag-drop-root'
import Sortable from '../sortable'

const items = [{ id: 'a' }, { id: 'b' }]

const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)))

async function pressMoveRelease(target: Element, init: PointerEventInit) {
  const dispatch = (node: Element | Document, type: string, clientY: number) =>
    act(() => {
      node.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          button: 0,
          pointerType: 'mouse',
          clientX: 10,
          clientY,
          ...init
        })
      )
    })
  dispatch(target, 'pointerdown', 10)
  dispatch(document, 'pointermove', 40)
  await tick()
  dispatch(document, 'pointerup', 40)
  await tick()
}

describe('DragDropRoot', () => {
  beforeAll(installDndDomStubs)
  afterEach(cleanup)

  it('starts no drag from a Control-click, which macOS turns into a context menu', async () => {
    const onDragStart = vi.fn()
    render(
      <Sortable
        items={items}
        itemKey="id"
        onDragStart={onDragStart}
        onSortEnd={() => {}}
        renderItem={(item) => <div data-testid={`row-${item.id}`}>{item.id}</div>}
      />
    )

    await pressMoveRelease(screen.getByTestId('row-a'), { ctrlKey: true })
    expect(onDragStart).not.toHaveBeenCalled()

    await pressMoveRelease(screen.getByTestId('row-a'), {})
    expect(onDragStart).toHaveBeenCalledExactlyOnceWith({ activeId: 'a' })
  })

  function renderHandles() {
    const onClick = vi.fn()
    const onDragStart = vi.fn()
    const onDragEnd = vi.fn()
    const user = userEvent.setup()

    function Row({ id }: { id: string }) {
      const { ref, handleRef } = useDraggable({ id, sensors: BUTTON_HANDLE_DRAG_SENSORS })
      return (
        <div ref={ref}>
          <button ref={handleRef} type="button" onClick={onClick}>
            Open {id}
          </button>
        </div>
      )
    }

    const { unmount } = render(
      <DragDropRoot onDragStart={onDragStart} onDragEnd={onDragEnd}>
        <Row id="a" />
        <Row id="b" />
      </DragDropRoot>
    )

    const button = screen.getByRole('button', { name: 'Open b' })
    return { user, button, onClick, onDragStart, onDragEnd, unmount }
  }

  it('cancels once and re-enables controls when a retained tab hides during a drag', async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onClick = vi.fn()
    const onEscape = vi.fn()

    function List() {
      const [dragging, setDragging] = useState(false)
      return (
        <>
          <button type="button" disabled={dragging}>
            Controls
          </button>
          <Sortable
            items={items}
            itemKey="id"
            onSortEnd={() => {}}
            onDragStart={() => setDragging(true)}
            onDragEnd={() => setDragging(false)}
            onDragCancel={() => {
              onCancel()
              setDragging(false)
            }}
            renderItem={(item) => <span>{item.id}</span>}
          />
        </>
      )
    }

    const tabs = (visible: boolean) => (
      <>
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <List />
        </Activity>
        <button
          type="button"
          onClick={onClick}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.defaultPrevented) onEscape()
          }}>
          Other tab
        </button>
      </>
    )
    const { rerender } = render(tabs(true))
    const row = await screen.findByRole('button', { name: 'a' })
    const controls = screen.getByRole('button', { name: 'Controls' })
    row.focus()
    await user.keyboard('[Space]')
    await waitFor(() => expect(row).toHaveAttribute('aria-grabbed', 'true'))
    expect(controls).toBeDisabled()

    rerender(tabs(false))
    screen.getByRole('button', { name: 'Other tab' }).focus()
    await user.keyboard('{Escape}{Enter}')
    expect(onEscape).toHaveBeenCalledOnce()
    expect(onClick).toHaveBeenCalledOnce()

    rerender(tabs(true))
    await user.keyboard('{Escape}')
    expect.soft(controls).toBeEnabled()
    expect(onCancel).toHaveBeenCalledOnce()
    await waitFor(() => expect(row).toHaveAttribute('aria-grabbed', 'false'))
    expect(screen.getAllByRole('button', { name: /^[ab]$/ }).map((button) => button.textContent)).toEqual(['a', 'b'])
    row.focus()
    await user.keyboard('[Space]')
    await waitFor(() => expect(row).toHaveAttribute('aria-grabbed', 'true'))
  })

  it('does not notify drag end twice when unmounting during a grab', async () => {
    const { user, button, onDragEnd, unmount } = renderHandles()
    button.focus()
    await user.keyboard('[Space]')
    await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'true'))
    unmount()
    expect(onDragEnd).toHaveBeenCalledTimes(1)
  })

  it('restores Enter across the document after a resize ends a keyboard drag', async () => {
    const { user, button, onClick, onDragEnd } = renderHandles()
    const onOtherClick = vi.fn()
    render(
      <button type="button" onClick={onOtherClick}>
        Other
      </button>
    )
    button.focus()
    await user.keyboard('[Space]')
    await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'true'))
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    await waitFor(() => expect(onDragEnd).toHaveBeenCalledOnce())
    await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'false'))

    screen.getByRole('button', { name: 'Other' }).focus()
    await user.keyboard('{Enter}')
    expect.soft(onOtherClick).toHaveBeenCalledOnce()
    button.focus()
    await user.keyboard('{Enter}')
    expect(onClick).toHaveBeenCalledOnce()
    await user.keyboard('[Space]')
    await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'true'))
    await user.keyboard('{Escape}')
  })

  it('activates a button handle with Enter only outside a keyboard drag', async () => {
    const { user, button, onClick, onDragStart, onDragEnd } = renderHandles()
    button.focus()
    await user.keyboard('{Enter}')
    expect(onClick).toHaveBeenCalledOnce()
    expect(onDragStart).not.toHaveBeenCalled()

    await user.keyboard(' ')
    await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'true'))
    await user.keyboard('{Enter}')
    expect(onClick).toHaveBeenCalledOnce()
    expect(onDragEnd).not.toHaveBeenCalled()
    expect(button).toHaveAttribute('aria-grabbed', 'true')

    await user.tab()
    await waitFor(() => expect(onDragEnd).toHaveBeenCalledOnce())
  })
})
