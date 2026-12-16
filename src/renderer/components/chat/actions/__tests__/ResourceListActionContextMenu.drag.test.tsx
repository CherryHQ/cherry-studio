import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { ResourceList } from '../../resourceList/base'
import type { ResolvedAction } from '../actionTypes'
import { ResourceListActionContextMenu } from '../ResourceListActionContextMenu'

vi.unmock('@cherrystudio/ui')

beforeAll(installDndDomStubs)

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const items = [
  { id: 'upper', name: 'upper' },
  { id: 'lower', name: 'lower' }
]
const actions: ResolvedAction[] = [
  { id: 'pin', label: 'Pin', danger: false, availability: { visible: true, enabled: true }, children: [] }
]

function touch(type: 'pointerdown' | 'pointermove' | 'pointerup', target: Element, clientY: number) {
  fireEvent(
    target,
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      clientX: 40,
      clientY,
      pointerId: 1,
      pointerType: 'touch',
      isPrimary: true
    })
  )
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function flushFrames() {
  for (let frame = 0; frame < 2; frame++) {
    await act(async () => {
      vi.advanceTimersToNextFrame()
    })
  }
}

it('cancels the grabbed row when its touch menu opens and lets the next touch drag reorder', async () => {
  vi.useFakeTimers({
    now: 0,
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame']
  })
  const onAction = vi.fn()
  const onSelectItem = vi.fn()
  const onReorder = vi.fn()
  const viewportRect = new DOMRect(0, 0, 240, 200)
  const upperRect = new DOMRect(20, 40, 200, 40)
  const lowerRect = new DOMRect(20, 80, 200, 40)
  const rowRects = new Map<Element, DOMRect>()
  const ancestorElements = new Set<Element>()
  const originalRect = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute('data-dnd-overlay')) {
      // jsdom does not apply the drag overlay's CSS translation to its layout.
      const [, y = '0'] = this.style.getPropertyValue('--dnd-translate').split(' ')
      return new DOMRect(lowerRect.x, lowerRect.y + Number.parseFloat(y), lowerRect.width, lowerRect.height)
    }
    if (this.getAttribute('role') === 'listbox' || ancestorElements.has(this)) return viewportRect
    return rowRects.get(this) ?? originalRect.call(this)
  })

  const Provider = ResourceList.Provider
  render(
    <Provider
      items={items}
      groupBy={() => ({ id: 'g', label: 'Group' })}
      selectedId="upper"
      dragCapabilities={{ items: true }}
      onSelectItem={onSelectItem}
      onReorder={onReorder}>
      <ResourceList.Body
        draggable
        renderItem={(item) => (
          <ResourceListActionContextMenu item={item} actions={actions} onAction={onAction}>
            <ResourceList.Item item={item}>
              <ResourceList.ItemTitle>{item.name}</ResourceList.ItemTitle>
            </ResourceList.Item>
          </ResourceListActionContextMenu>
        )}
      />
    </Provider>
  )
  await flushFrames()

  const list = screen.getByRole('listbox')
  const upperLabel = within(list).getByText('upper')
  const lowerLabel = within(list).getByText('lower')
  const upperShell = upperLabel.closest('[aria-roledescription]')
  const lowerShell = lowerLabel.closest('[aria-roledescription]')
  if (!upperShell || !lowerShell) throw new Error('Expected two draggable row shells')
  rowRects.set(upperShell, upperRect)
  rowRects.set(lowerShell, lowerRect)
  // dnd-kit clips row rectangles against their ancestors when measuring drop targets.
  for (const shell of [upperShell, lowerShell]) {
    for (let ancestor = shell.parentElement; ancestor; ancestor = ancestor.parentElement) {
      ancestorElements.add(ancestor)
    }
  }
  vi.spyOn(document, 'elementFromPoint').mockImplementation((_x, y) => (y < lowerRect.top ? upperLabel : lowerLabel))

  const overlayPreview = () => {
    const overlay = document.querySelector<HTMLElement>('[data-dnd-overlay]')
    return overlay ? within(overlay).queryByText('lower') : null
  }
  const expectCanceledDragAndOpenMenu = () => {
    expect(lowerShell).not.toHaveAttribute('data-dragging', 'true')
    expect(overlayPreview()).toBeNull()
    const menu = screen.getByRole('menu')
    expect(menu).toBeVisible()
    const pin = within(menu).getByRole('menuitem', { name: 'Pin' })
    expect(pin).toBeVisible()
    expect(pin).not.toHaveAttribute('aria-disabled', 'true')
    return menu
  }

  const pressY = 100
  const beforeDropY = 45
  const pressTime = Date.now()
  touch('pointerdown', lowerLabel, pressY)
  await advance(250)
  await flushFrames()
  expect(lowerShell).toHaveAttribute('data-dragging', 'true')
  expect(overlayPreview()).toBeVisible()
  expect(screen.queryByRole('menu')).toBeNull()

  await advance(pressTime + 500 - Date.now())
  await flushFrames()
  expect(Date.now() - pressTime).toBeLessThan(700)
  const menu = expectCanceledDragAndOpenMenu()

  // Captured pointer events reach the body while the touch is still down.
  touch('pointermove', document.body, beforeDropY)
  await flushFrames()
  expect(expectCanceledDragAndOpenMenu()).toBe(menu)
  touch('pointerup', document.body, beforeDropY)
  await flushFrames()

  expect(expectCanceledDragAndOpenMenu()).toBe(menu)
  expect(onAction).not.toHaveBeenCalled()
  expect(onSelectItem).not.toHaveBeenCalled()
  expect(within(list).getByRole('option', { selected: true, hidden: true })).toHaveTextContent('upper')
  expect(
    within(list)
      .getAllByRole('option', { hidden: true })
      .map((row) => row.textContent)
  ).toEqual(['upper', 'lower'])
  expect(onReorder).not.toHaveBeenCalled()

  fireEvent.keyDown(menu, { key: 'Escape' })
  await flushFrames()
  expect(screen.queryByRole('menu')).toBeNull()

  const dragTime = Date.now()
  touch('pointerdown', lowerLabel, pressY)
  await advance(250)
  await flushFrames()
  expect(lowerShell).toHaveAttribute('data-dragging', 'true')
  // The first move clears the row's fallback timer before the contact reaches the drop zone.
  touch('pointermove', document.body, pressY - 15)
  await flushFrames()
  expect(Date.now() - dragTime).toBeLessThan(500)
  touch('pointermove', document.body, beforeDropY)
  await flushFrames()
  expect(upperShell.querySelector('[data-drop-indicator="before"]')).toBeVisible()

  await advance(dragTime + 750 - Date.now())
  await flushFrames()
  expect(screen.queryByRole('menu')).toBeNull()
  touch('pointerup', document.body, beforeDropY)
  await flushFrames()

  expect(onReorder).toHaveBeenCalledExactlyOnceWith({
    type: 'item',
    activeId: 'lower',
    overId: 'upper',
    position: 'before',
    overType: 'item',
    sourceGroupId: 'g',
    targetGroupId: 'g',
    sourceIndex: 1,
    targetIndex: 0
  })
})
