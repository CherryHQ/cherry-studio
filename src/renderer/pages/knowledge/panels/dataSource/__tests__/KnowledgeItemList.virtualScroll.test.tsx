import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'

import type * as UiModule from '@cherrystudio/ui'

import KnowledgeItemList from '../KnowledgeItemList'
import { createDirectoryItem, createNoteItem } from './testUtils'

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const { MockCherrystudioUI } = await import('@test-mocks/renderer/CherrystudioUI')
  return { ...(await importOriginal<typeof UiModule>()), ScrollArea: MockCherrystudioUI.ScrollArea }
})

const menu = vi.hoisted(() => ({ native: false }))

vi.mock('@renderer/components/command', () => ({
  CommandPopupMenu: () => null,
  CommandContextMenu: ({ children }: { children: ReactNode }) =>
    menu.native ? <span className="contents">{children}</span> : children
}))

const scenarios = ['immediate', 'delayed with native menu', 'after viewport growth']

it.each(scenarios)('keeps a checked note visible when directories wrap (%s)', async (scenario) => {
  menu.native = scenario === 'delayed with native menu'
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
  let viewportHeight = scenario === 'after viewport growth' ? 240 : 400
  using rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
  rect.mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute('role') === 'rowgroup') return new DOMRect(0, 0, width, viewportHeight)
    return new DOMRect()
  })
  using height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
  height.mockReturnValue(56)
  const observers = new Map<Element, Set<() => void>>()
  using resize = vi.spyOn(window, 'ResizeObserver')
  resize.mockImplementation(
    class {
      private callbacks = new Map<Element, () => void>()
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        if (this.callbacks.has(target)) return
        const notify = () =>
          this.callback([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this)
        this.callbacks.set(target, notify)
        const listeners = observers.get(target) ?? new Set<() => void>()
        listeners.add(notify)
        observers.set(target, listeners)
      }
      unobserve(target: Element) {
        const notify = this.callbacks.get(target)
        if (notify) observers.get(target)?.delete(notify)
        this.callbacks.delete(target)
      }
      disconnect() {
        for (const target of this.callbacks.keys()) this.unobserve(target)
      }
    }
  )
  const notifyResize = (target: Element) => observers.get(target)?.forEach((notify) => notify())
  render(<List />)
  const list = screen.getByRole('rowgroup')
  const note = screen.getByText('Z Note').closest<HTMLElement>('[role="row"]')!
  const checkbox = within(note).getByRole('checkbox')
  expect(checkbox).toBeInstanceOf(HTMLButtonElement)
  const wrapper = note.closest<HTMLElement>('[data-index]')!
  // jsdom does not apply the virtualizer's translateY or perform native scrolling.
  note.getBoundingClientRect = () => {
    const top = Number.parseFloat(wrapper.style.transform.slice('translateY('.length))
    return new DOMRect(0, top - list.scrollTop, width, 56)
  }
  note.scrollIntoView = () => {
    list.scrollTop += Math.max(0, note.getBoundingClientRect().bottom - viewportHeight)
  }
  if (scenario === 'after viewport growth') fireEvent.scroll(list, { target: { scrollTop: 96 } })
  act(() => checkbox.focus())
  await user.keyboard(' ')
  expect(checkbox).toBeChecked()
  expect(checkbox).toHaveFocus()
  expect(note.getBoundingClientRect().bottom).toBeLessThanOrEqual(viewportHeight)
  if (scenario === 'after viewport growth') {
    fireEvent.scroll(list, { target: { scrollTop: 0 } })
    expect(note.getBoundingClientRect().top).toBeGreaterThan(viewportHeight)
    viewportHeight = 400
    act(() => notifyResize(list))
    expect(list.scrollTop).toBe(0)
    expect(note.getBoundingClientRect().bottom).toBeLessThanOrEqual(viewportHeight)
  }
  expect(note.getBoundingClientRect().top).toBe(280)
  width = 321
  act(() => notifyResize(note))
  if (menu.native) {
    await new Promise(requestAnimationFrame)
    expect(note.getBoundingClientRect().top).toBe(280)
  }
  act(() => {
    for (const directory of list.querySelectorAll<HTMLElement>('[data-index]:not([data-index="5"])')) {
      vi.spyOn(directory, 'offsetHeight', 'get').mockReturnValue(96)
      notifyResize(directory)
    }
  })
  expect(note.getBoundingClientRect().top + list.scrollTop).toBe(480)
  await waitFor(() => expect(note.getBoundingClientRect().bottom).toBeLessThanOrEqual(viewportHeight))
  expect(checkbox).toHaveFocus()
  expect(checkbox).toBeChecked()
  await user.keyboard(' ')
  expect(checkbox).not.toBeChecked()
})
