import { readFileSync } from 'node:fs'

import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode, type Ref, type UIEvent } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type * as UiModule from '@cherrystudio/ui'
import enUs from '@renderer/i18n/locales/en-us.json'
import type { KnowledgeItemSort } from '@shared/data/api/schemas/knowledges'

import { nextKnowledgeItemSort } from '../../../utils/itemSort'
import KnowledgeItemList from '../KnowledgeItemList'
import { createFileItem, createNoteItem } from './testUtils'

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof UiModule>()),
  Checkbox: ({
    checked,
    onCheckedChange,
    'aria-label': ariaLabel
  }: {
    checked?: boolean | 'indeterminate'
    onCheckedChange?: (checked: boolean | 'indeterminate') => void
    'aria-label'?: string
  }) => (
    <input
      type="checkbox"
      aria-label={ariaLabel}
      checked={checked === true}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  )
}))

vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: <T,>({
    list,
    children,
    keepMountedIndexes = [],
    scrollElementRef,
    onScroll
  }: {
    list: T[]
    scrollElementRef?: Ref<HTMLDivElement>
    keepMountedIndexes?: readonly number[]
    children: (item: T) => ReactNode
    onScroll?: (event: UIEvent<HTMLDivElement>) => void
  }) => {
    const [scrolled, setScrolled] = useState(false)
    return (
      <div
        ref={scrollElementRef}
        data-testid="virtual-list"
        onScroll={(event) => {
          setScrolled(event.currentTarget.scrollTop > 0)
          onScroll?.(event)
        }}>
        {list.map((item, index) =>
          !scrolled || index < 5 || keepMountedIndexes.includes(index) ? <div key={index}>{children(item)}</div> : null
        )}
      </div>
    )
  }
}))

vi.mock('../KnowledgeItemRow', () => ({
  default: ({
    item,
    onClick,
    onDelete,
    onPreviewSource,
    onReindex,
    onViewChunks
  }: {
    item: { id: string; type?: string }
    onClick?: () => void
    onDelete?: () => void
    onPreviewSource?: () => void
    onReindex?: () => void
    onViewChunks?: () => void
  }) => (
    <div role="row" data-knowledge-item-id={item.id}>
      <button type="button" onClick={onClick}>
        {item.id}
      </button>
      <button type="button" onClick={onDelete}>
        delete-{item.id}
      </button>
      <button type="button" onClick={onReindex}>
        reindex-{item.id}
      </button>
      <button type="button" onClick={onPreviewSource}>
        preview-{item.id}
      </button>
      <button type="button" onClick={onViewChunks}>
        chunks-{item.id}
      </button>
    </div>
  )
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: keyof typeof enUs) =>
      (
        ({
          'knowledge.data_source.table.select_all': '全选',
          'knowledge.data_source.table.aria_label': '数据源列表',
          'knowledge.data_source.list.loading_more': '加载更多…',
          'knowledge.data_source.list.end_reached': '没有更多了'
        }) as Record<string, string>
      )[key] ??
      enUs[key] ??
      key
  })
}))

const noopProps = {
  hasMore: false,
  isLoadingMore: false,
  onLoadMore: () => undefined,
  selectedIds: new Set<string>(),
  onToggleOne: () => undefined,
  onToggleAll: () => undefined,
  onActivate: () => undefined,
  onDelete: () => undefined,
  onPreviewSource: () => undefined,
  onReindex: () => undefined,
  onViewChunks: () => undefined
}

// jsdom reports 0 for every scroll dimension, so the scroll handler's bottom-threshold check is
// trivially satisfied unless the geometry is stubbed. Pin it to exercise the real arithmetic.
const setScrollGeometry = (
  node: HTMLElement,
  geometry: { scrollHeight: number; clientHeight: number; scrollTop: number }
) => {
  for (const [key, value] of Object.entries(geometry)) {
    Object.defineProperty(node, key, { value, configurable: true })
  }
}

function mockLayout() {
  const observers = new Map<Element, Set<() => void>>()
  const observer = vi.spyOn(window, 'ResizeObserver')
  observer.mockImplementation(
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
  let frame: FrameRequestCallback | undefined
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame')
  requestFrame.mockImplementation((callback) => {
    frame = callback
    return 1
  })
  const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame')
  cancelFrame.mockImplementation(() => {
    frame = undefined
  })

  return {
    resize: (target: HTMLElement) => observers.get(target)?.forEach((notify) => notify()),
    tick: () => {
      const callback = frame
      frame = undefined
      callback?.(0)
    },
    [Symbol.dispose]() {
      observer.mockRestore()
      requestFrame.mockRestore()
      cancelFrame.mockRestore()
    }
  }
}

describe('KnowledgeItemList', () => {
  it('keeps the focused item mounted when the rendered range changes and releases it on focus transfer', () => {
    const items = Array.from({ length: 53 }, (_, index) => createNoteItem({ id: `note-${index}` }))
    render(<KnowledgeItemList items={items} isLoading={false} {...noopProps} />)
    const focusedButton = screen.getByRole('button', { name: 'note-52' })
    act(() => focusedButton.focus())
    fireEvent.scroll(screen.getByTestId('virtual-list'), { target: { scrollTop: 100 } })
    expect(focusedButton).toHaveFocus()
    expect(focusedButton).toBeInTheDocument()
    act(() => screen.getByRole('button', { name: 'note-0' }).focus())
    expect(focusedButton).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'note-0' })).toHaveFocus()
  })

  it.each([
    { width: 800, expectedScrollTop: 600, scenario: 'background height change' },
    { width: 545, expectedScrollTop: 100, scenario: 'width change that wraps the row' }
  ])(
    'preserves manual scroll unless a layout resize needs to reveal focus ($scenario)',
    ({ width, expectedScrollTop }) => {
      using layout = mockLayout()
      render(<KnowledgeItemList items={[createFileItem({ id: 'file-1' })]} isLoading={false} {...noopProps} />)
      const list = screen.getByTestId('virtual-list')
      const button = screen.getByRole('button', { name: 'file-1' })
      const row = button.closest<HTMLElement>('[data-knowledge-item-id]')!
      let bounds = new DOMRect(0, 0, 800, 44)
      using rect = vi.spyOn(row, 'getBoundingClientRect')
      rect.mockImplementation(() => bounds)
      row.scrollIntoView = () => {
        list.scrollTop = 100
      }
      act(() => button.focus())
      fireEvent.scroll(list, { target: { scrollTop: 600 } })
      bounds = new DOMRect(0, -500, width, 66)
      act(() => {
        layout.resize(row)
        layout.tick()
      })
      expect(button).toHaveFocus()
      expect(list.scrollTop).toBe(expectedScrollTop)
    }
  )

  it.each(['immediate', 'delayed', 'delayed with native menu', 'after manual scroll'] as const)(
    'handles a fixed-height note moving below the viewport (%s)',
    async (timing) => {
      using layout = mockLayout()
      render(<KnowledgeItemList items={[createNoteItem({ id: 'note' })]} isLoading={false} {...noopProps} />)
      const list = screen.getByTestId('virtual-list')
      const button = screen.getByRole('button', { name: 'note' })
      const row = button.closest<HTMLElement>('[role="row"]')!
      const wrapper = row.parentElement!
      if (timing === 'delayed with native menu') {
        const menu = document.createElement('span')
        menu.className = 'contents'
        wrapper.append(menu)
        menu.append(row)
      }
      list.getBoundingClientRect = () => new DOMRect(0, 0, 461, 400)
      let bounds = new DOMRect(0, 280, 461, 56)
      row.getBoundingClientRect = () => bounds
      row.scrollIntoView = vi.fn()
      act(() => button.focus())
      if (timing === 'after manual scroll') {
        bounds = new DOMRect(0, -100, 461, 56)
        fireEvent.scroll(list, { target: { scrollTop: 380 } })
      }
      bounds = new DOMRect(0, timing === 'immediate' ? 480 : bounds.top, 321, 56)
      layout.resize(row)
      layout.tick()
      if (timing === 'after manual scroll') {
        expect(row.scrollIntoView).not.toHaveBeenCalled()
        return
      }
      if (timing.startsWith('delayed')) {
        vi.mocked(row.scrollIntoView).mockClear()
        bounds = new DOMRect(0, 480, 321, 56)
        fireEvent.scroll(list)
        wrapper.style.transform = 'translateY(480px)'
        await Promise.resolve()
        layout.tick()
      }
      expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
      expect(button).toHaveFocus()
      layout.tick()
      layout.tick()
      vi.mocked(row.scrollIntoView).mockClear()
      wrapper.style.transform = 'translateY(500px)'
      await Promise.resolve()
      layout.tick()
      expect(row.scrollIntoView).not.toHaveBeenCalled()
    }
  )

  it.each([
    { before: 400, after: 600, reveal: true },
    { before: 600, after: 400, reveal: false }
  ])(
    'tracks visibility when the viewport changes from $before to $after without scrolling',
    ({ before, after, reveal }) => {
      using layout = mockLayout()
      render(<KnowledgeItemList items={[createNoteItem({ id: 'note' })]} isLoading={false} {...noopProps} />)
      const list = screen.getByTestId('virtual-list')
      const button = screen.getByRole('button', { name: 'note' })
      const row = button.closest<HTMLElement>('[role="row"]')!
      let height = before
      let bounds = new DOMRect(0, 280, 461, 56)
      list.getBoundingClientRect = () => new DOMRect(0, 0, bounds.width, height)
      row.getBoundingClientRect = () => bounds
      row.scrollIntoView = vi.fn()
      list.scrollTop = 200
      act(() => button.focus())
      bounds = new DOMRect(0, 480, 461, 56)
      fireEvent.scroll(list, { target: { scrollTop: 0 } })
      height = after
      layout.resize(list)
      layout.tick()
      expect(row.scrollIntoView).not.toHaveBeenCalled()
      bounds = new DOMRect(0, 680, 321, 56)
      layout.resize(row)
      layout.tick()
      if (reveal) {
        expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
      } else {
        expect(row.scrollIntoView).not.toHaveBeenCalled()
      }
      expect(button).toHaveFocus()
    }
  )

  it('cycles accessible headers, restarts another column and supports keyboard activation', async () => {
    const user = userEvent.setup()
    const Harness = () => {
      const [sort, setSort] = useState<KnowledgeItemSort | null>(null)
      const [isLoading, setIsLoading] = useState(false)
      return (
        <KnowledgeItemList
          items={isLoading ? [] : [createNoteItem({ id: 'note-1' })]}
          isLoading={isLoading}
          {...noopProps}
          sort={sort}
          onSortChange={(column) => {
            setSort((previous) => nextKnowledgeItemSort(previous, column))
            setIsLoading(true)
          }}
        />
      )
    }
    render(<Harness />)
    const name = screen.getByRole('columnheader', { name: 'Name' })
    const updated = screen.getByRole('columnheader', { name: 'Updated' })
    const nameButton = screen.getByRole('button', { name: 'Name' })
    await user.click(nameButton)
    expect(name).toHaveAttribute('aria-sort', 'ascending')
    await user.keyboard('{Enter}')
    expect(name).toHaveAttribute('aria-sort', 'descending')
    await user.keyboard(' ')
    expect(name).toHaveAttribute('aria-sort', 'none')
    await user.click(screen.getByRole('button', { name: 'Updated' }))
    expect(updated).toHaveAttribute('aria-sort', 'descending')
    await user.click(nameButton)
    expect(name).toHaveAttribute('aria-sort', 'ascending')
    expect(updated).toHaveAttribute('aria-sort', 'none')
  })

  it.each(['Type', 'Updated'])('reveals the full %s column name on hover', async (label) => {
    const user = userEvent.setup()
    render(<KnowledgeItemList items={[createNoteItem({ id: 'note-1' })]} isLoading={false} {...noopProps} />)

    await user.hover(screen.getByRole('button', { name: label }))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(label)
  })

  it('lets pointer input pass through the sort tooltip and keeps keyboard sorting help', async () => {
    const user = userEvent.setup()
    const sortHint = enUs['knowledge.data_source.table.sort_hint']
    const sortTooltipStyles = readFileSync(
      'src/renderer/pages/knowledge/panels/dataSource/KnowledgeItemList.css',
      'utf8'
    )
    const { container } = render(
      <>
        <style>{sortTooltipStyles}</style>
        <KnowledgeItemList items={[createNoteItem({ id: 'note-1' })]} isLoading={false} {...noopProps} />
      </>
    )
    const updated = screen.getByRole('button', { name: 'Updated' })
    await user.hover(updated)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent('Updated')
    expect(tooltip).toHaveTextContent(sortHint)
    const content = tooltip.closest('[data-slot="tooltip-content"]')

    // jsdom parses layers but omits their rules from computed styles.
    const layer = container.querySelector('style')?.sheet?.cssRules[0] as CSSLayerBlockRule
    const rule = layer.cssRules[0] as CSSStyleRule
    expect(content?.parentElement?.matches(rule.selectorText)).toBe(true)
    expect(rule.style.getPropertyValue('pointer-events')).toBe('none')

    await user.unhover(updated)
    await user.tab()
    await user.tab()
    const name = screen.getByRole('button', { name: 'Name' })
    expect(name).toHaveFocus()
    expect(name).toHaveAccessibleDescription(`Name ${sortHint}`)
  })

  it('does not request more items when there are no further pages', async () => {
    const handleLoadMore = vi.fn()
    const item = createNoteItem({ id: 'note-1', content: '会议纪要' })

    render(
      <KnowledgeItemList items={[item]} isLoading={false} {...noopProps} hasMore={false} onLoadMore={handleLoadMore} />
    )

    fireEvent.scroll(screen.getByTestId('virtual-list'))
    await Promise.resolve()

    expect(handleLoadMore).not.toHaveBeenCalled()
  })

  it('does not load more when scrolled but still far from the bottom', async () => {
    const handleLoadMore = vi.fn()

    render(
      <KnowledgeItemList
        items={[createNoteItem({ id: 'note-1' })]}
        isLoading={false}
        {...noopProps}
        hasMore
        onLoadMore={handleLoadMore}
      />
    )

    const list = screen.getByTestId('virtual-list')
    setScrollGeometry(list, { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 })
    fireEvent.scroll(list)
    await Promise.resolve()

    expect(handleLoadMore).not.toHaveBeenCalled()
  })

  it('loads more once when scrolled within the bottom threshold, deduping a rapid second scroll', async () => {
    const handleLoadMore = vi.fn()

    render(
      <KnowledgeItemList
        items={[createNoteItem({ id: 'note-1' })]}
        isLoading={false}
        {...noopProps}
        hasMore
        onLoadMore={handleLoadMore}
      />
    )

    const list = screen.getByTestId('virtual-list')
    setScrollGeometry(list, { scrollHeight: 1000, clientHeight: 400, scrollTop: 800 })
    fireEvent.scroll(list)
    fireEvent.scroll(list)

    await vi.waitFor(() => expect(handleLoadMore).toHaveBeenCalledTimes(1))
  })

  it('does not load more while a load-more is already in flight', async () => {
    const handleLoadMore = vi.fn()

    render(
      <KnowledgeItemList
        items={[createNoteItem({ id: 'note-1' })]}
        isLoading={false}
        {...noopProps}
        hasMore
        isLoadingMore
        onLoadMore={handleLoadMore}
      />
    )

    const list = screen.getByTestId('virtual-list')
    setScrollGeometry(list, { scrollHeight: 1000, clientHeight: 400, scrollTop: 800 })
    fireEvent.scroll(list)
    await Promise.resolve()

    expect(handleLoadMore).not.toHaveBeenCalled()
  })

  it('shows a loading indicator while loading more and an end-of-list note once fully paged', () => {
    // More than one page worth of rows (a page is 50), i.e. a multi-page base that has been paged in.
    const items = Array.from({ length: 60 }, (_, index) => createNoteItem({ id: `note-${index}` }))
    const { rerender } = render(
      <KnowledgeItemList items={items} isLoading={false} {...noopProps} hasMore isLoadingMore />
    )

    expect(screen.getByText('加载更多…')).toBeInTheDocument()
    expect(screen.queryByText('没有更多了')).not.toBeInTheDocument()

    // Final page landed: not loading, no more pages, and more than one page is loaded.
    rerender(<KnowledgeItemList items={items} isLoading={false} {...noopProps} hasMore={false} isLoadingMore={false} />)

    expect(screen.getByText('没有更多了')).toBeInTheDocument()
  })

  it('exposes grid semantics with column headers', () => {
    render(<KnowledgeItemList items={[createFileItem({ id: 'file-1' })]} isLoading={false} {...noopProps} />)

    expect(screen.getByRole('grid')).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader').length).toBeGreaterThanOrEqual(5)
  })
})
