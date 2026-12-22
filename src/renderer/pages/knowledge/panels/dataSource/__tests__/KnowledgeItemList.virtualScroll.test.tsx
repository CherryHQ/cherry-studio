import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'

import KnowledgeItemList from '../KnowledgeItemList'
import { createDirectoryItem, createNoteItem } from './testUtils'

vi.mock('@renderer/components/command', () => ({
  CommandPopupMenu: () => null,
  CommandContextMenu: ({ children }: { children: ReactNode }) => children
}))

it('keeps a checked note visible when virtualized directories above it wrap', async () => {
  const user = userEvent.setup()
  const items = [
    ...Array.from({ length: 5 }, (_, i) => createDirectoryItem({ id: `directory-${i}` })),
    createNoteItem({ id: 'note', source: 'Z Note' })
  ]
  function List() {
    const [selectedIds, setSelectedIds] = useState(new Set<string>())
    return (
      <KnowledgeItemList
        items={items}
        isLoading={false}
        hasMore={false}
        isLoadingMore={false}
        selectedIds={selectedIds}
        onToggleOne={(id, checked) => setSelectedIds(new Set(checked ? [id] : []))}
        onToggleAll={vi.fn()}
        onLoadMore={vi.fn()}
        onActivate={vi.fn()}
        onDelete={vi.fn()}
        onPreviewSource={vi.fn()}
        onReindex={vi.fn()}
        onViewChunks={vi.fn()}
      />
    )
  }

  let width = 461
  const viewportHeight = 400
  using rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
  rect.mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute('role') === 'rowgroup') return new DOMRect(0, 0, width, viewportHeight)
    return new DOMRect()
  })
  using height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
  height.mockReturnValue(56)
  const observers = new Map<Element, () => void>()
  using resize = vi.spyOn(window, 'ResizeObserver')
  resize.mockImplementation(
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observers.set(target, () => this.callback([{ target } as ResizeObserverEntry], this))
      }
      unobserve(target: Element) {
        observers.delete(target)
      }
      disconnect() {}
    }
  )
  render(<List />)
  const list = screen.getByRole('rowgroup')
  const note = screen.getByText('Z Note').closest<HTMLElement>('[role="row"]')!
  const checkbox = within(note).getByRole('checkbox')
  const wrapper = note.parentElement!
  // jsdom does not apply the virtualizer's translateY or perform native scrolling.
  note.getBoundingClientRect = () => {
    const top = Number.parseFloat(wrapper.style.transform.slice('translateY('.length))
    return new DOMRect(0, top - list.scrollTop, width, 56)
  }
  note.scrollIntoView = () => {
    list.scrollTop += Math.max(0, note.getBoundingClientRect().bottom - viewportHeight)
  }
  act(() => checkbox.focus())
  await user.keyboard(' ')
  expect(checkbox).toBeChecked()
  expect(note.getBoundingClientRect().top).toBe(280)
  width = 321
  act(() => {
    observers.get(note)?.()
    for (const directory of list.querySelectorAll<HTMLElement>('[data-index]:not([data-index="5"])')) {
      vi.spyOn(directory, 'offsetHeight', 'get').mockReturnValue(96)
      observers.get(directory)?.()
    }
  })
  expect(note.getBoundingClientRect().top + list.scrollTop).toBe(480)
  await waitFor(() => expect(note.getBoundingClientRect().bottom).toBeLessThanOrEqual(viewportHeight))
  expect(checkbox).toHaveFocus()
  expect(checkbox).toBeChecked()
  await user.keyboard(' ')
  expect(checkbox).not.toBeChecked()
})
