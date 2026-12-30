import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

import { ResourceList } from '../ResourceList'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')

afterEach(() => {
  if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
  vi.restoreAllMocks()
})

function installGeometry(heights: number[]) {
  const viewport = 160
  const scrollHeight = 3 + heights.reduce((sum, height) => sum + height, 0) + 12
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(320)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return heights[Number(this.dataset.index)] ?? viewport
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(viewport)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = this.style.position === 'relative' ? 3 - (this.closest('[role=listbox]')?.scrollTop ?? 0) : 0
    return new DOMRect(0, top, 320, this.offsetHeight)
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value(this: HTMLElement, { top = 0 }: ScrollToOptions) {
      this.scrollTop = top
      fireEvent.scroll(this)
    }
  })
}

it.each([false, true])(
  'keeps keyboard focus below the fade without adding bottom space (draggable=%s)',
  async (draggable) => {
    const user = userEvent.setup()
    const items = Array.from({ length: draggable ? 11 : 10 }, (_, i) => ({
      id: String(i),
      name: 'Session ' + i,
      group: i < 6 ? 'First' : 'Second',
      meta: draggable && i % 2 === 0 ? 'Yesterday' : undefined
    }))
    const Provider = ResourceList.Provider<(typeof items)[number]>
    const visible = items.filter((_, index) => !draggable || index !== 5)
    const size = (index: number) => (visible[index].meta ? 54 : 40)
    // The first group shows five sessions, then Show more. The second ends with a session.
    const sizes = visible.map((_, index) => size(index))
    const heights = draggable ? [40, ...sizes.slice(0, 5), 40, 40, ...sizes.slice(5)] : sizes
    installGeometry(heights)
    render(
      <Provider
        items={items}
        groupBy={draggable ? (item) => ({ id: item.group, label: item.group }) : undefined}
        groupShowMoreLabel="Show more"
        estimateItemSize={draggable ? size : undefined}>
        <ResourceList.Frame>
          <ResourceList.Body<(typeof items)[number]>
            draggable={draggable}
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <div>
                  <div>{item.name}</div>
                  {item.meta && <div>{item.meta}</div>}
                </div>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )
    const list = screen.getByRole('listbox')
    const max = list.scrollHeight - list.clientHeight
    const active = (index: number) => {
      const option = document.getElementById(list.getAttribute('aria-activedescendant') ?? '')
      expect(option).toContainElement(screen.getByText(visible[index].name))
      return Number(option?.closest('[data-index]')?.getAttribute('data-index'))
    }
    await user.tab()
    expect(list).toHaveFocus()
    if (draggable) expect(screen.getByRole('button', { name: 'Show more' })).toBeInTheDocument()
    await user.keyboard('{End}')
    active(visible.length - 1)
    expect(list.scrollTop).toBe(max)
    for (let i = visible.length - 2; i >= 1; i--) {
      await user.keyboard('{ArrowUp}')
      const rowIndex = active(i)
      const rowTop = 3 + heights.slice(0, rowIndex).reduce((sum, height) => sum + height, 0) - list.scrollTop
      expect(rowTop).toBeGreaterThanOrEqual(27)
      const optionTop = rowTop + (visible[i].meta ? 2 : 4)
      expect(optionTop - 3).toBeGreaterThanOrEqual(24)
      expect(rowTop + heights[rowIndex]).toBeLessThanOrEqual(list.clientHeight)
    }
    await user.keyboard('{Home}')
    active(0)
    expect(list.scrollTop).toBe(draggable ? 16 : 0)
    const home = list.scrollTop
    await user.keyboard('{ArrowDown}')
    active(1)
    expect(list.scrollTop).toBe(home)
    for (let i = 2; i < visible.length; i++) {
      const previous = list.scrollTop
      await user.keyboard('{ArrowDown}')
      active(i)
      expect(list.scrollTop).toBeGreaterThanOrEqual(previous)
    }
    expect(list.scrollTop).toBe(max)
  }
)
