import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

import { ResourceList } from '../ResourceList'
import { RESOURCE_LIST_DEFAULT_ROW_LAYOUT } from '../resourceListLayout'

await vi.hoisted(async () => {
  const mockedUi = await import('@cherrystudio/ui')
  const actual = await vi.importActual<typeof CherryStudioUi>('@cherrystudio/ui')
  vi.doMock('@cherrystudio/ui', () => ({ ...mockedUi, ScrollArea: actual.ScrollArea }))
})

const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')

afterEach(() => {
  if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
  vi.restoreAllMocks()
})

it.each([false, true])('keeps the focus halo below the top fade when moving up (draggable=%s)', async (draggable) => {
  const rowHeight = RESOURCE_LIST_DEFAULT_ROW_LAYOUT.size
  const viewportHeight = 5 * rowHeight
  const items = Array.from({ length: 10 }, (_, index) => ({ id: `${index}`, name: `Session ${index + 1}` }))
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(viewportHeight)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(items.length * rowHeight)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, viewportHeight))
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: function (this: HTMLElement, { top }: ScrollToOptions) {
      this.scrollTop = top ?? 0
      fireEvent.scroll(this)
    }
  })

  const Provider = ResourceList.Provider
  render(
    <Provider items={items}>
      <ResourceList.Frame>
        <ResourceList.Body
          ariaLabel="Sessions"
          draggable={draggable}
          renderItem={(item) => (
            <ResourceList.Item item={item}>
              <ResourceList.ItemTitle>{item.name}</ResourceList.ItemTitle>
            </ResourceList.Item>
          )}
        />
      </ResourceList.Frame>
    </Provider>
  )

  const user = userEvent.setup()
  const listbox = screen.getByRole('listbox', { name: 'Sessions' })
  await user.tab()
  await user.keyboard('{End}')
  const endOffset = listbox.scrollTop
  await user.keyboard('{ArrowUp>7/}')

  const option = screen.getByRole('option', { name: 'Session 3' })
  expect(listbox).toHaveFocus()
  expect(listbox).toHaveAttribute('aria-activedescendant', option.id)
  expect(listbox.scrollTop).toBeGreaterThan(24)
  expect(listbox.scrollTop).toBeLessThan(endOffset)

  // At this scroll offset the fade spans 24px, and the halo extends 3px above the row.
  expect(2 * rowHeight - listbox.scrollTop - 3).toBeGreaterThanOrEqual(24)
})
