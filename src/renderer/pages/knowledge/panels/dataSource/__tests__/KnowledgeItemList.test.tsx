import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode, type UIEvent } from 'react'
import { describe, expect, it, vi } from 'vitest'

import plPl from '@renderer/i18n/locales/pl-pl.json'
import type { KnowledgeItemSort } from '@shared/data/api/schemas/knowledges'

import { nextKnowledgeItemSort } from '../../../utils/itemSort'
import KnowledgeItemList from '../KnowledgeItemList'
import { createFileItem, createNoteItem } from './testUtils'

vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: <T,>({
    list,
    children,
    onScroll
  }: {
    list: T[]
    children: (item: T) => ReactNode
    onScroll?: (event: UIEvent<HTMLDivElement>) => void
  }) => {
    return (
      <div data-testid="virtual-list" onScroll={onScroll}>
        {list.map((item, index) => (
          <div key={index}>{children(item)}</div>
        ))}
      </div>
    )
  }
}))

vi.mock('@renderer/data/hooks/useCache', () => ({ useSharedCacheValue: () => undefined }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'pl-PL' },
    t: (key: keyof typeof plPl) => plPl[key] ?? key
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

function SortableList(props: Partial<typeof noopProps>) {
  const [sort, setSort] = useState<KnowledgeItemSort | null>(null)
  return (
    <KnowledgeItemList
      {...noopProps}
      {...props}
      items={[createNoteItem({ id: 'one' }), createNoteItem({ id: 'two' })]}
      isLoading={false}
      sort={sort}
      onSortChange={(column) => setSort((previous) => nextKnowledgeItemSort(previous, column))}
    />
  )
}

// jsdom has no hit testing. Check the overlapping layers from front to back at the target center.
function hitUnderTooltip(tip: HTMLElement, target: HTMLElement) {
  const wrapper = tip.closest<HTMLElement>('[data-radix-popper-content-wrapper]')!
  const { x, y, width, height } = target.getBoundingClientRect()
  const point = { x: x + width / 2, y: y + height / 2 }
  const overlay = new DOMRect(point.x - 90, point.y - 25, 180, 50)
  for (const layer of [tip, wrapper]) {
    vi.spyOn(layer, 'getBoundingClientRect').mockReturnValue(overlay)
    const rect = layer.getBoundingClientRect()
    if (
      rect.left <= point.x &&
      point.x <= rect.right &&
      rect.top <= point.y &&
      point.y <= rect.bottom &&
      layer.style.pointerEvents !== 'none' &&
      !layer.classList.contains('pointer-events-none')
    ) {
      return layer
    }
  }
  return target
}

describe('KnowledgeItemList', () => {
  it.each(['hover', 'keyboard'])('sorts through the updated tooltip on a two-line header after %s', async (mode) => {
    render(<SortableList />)
    const user = userEvent.setup()
    const name = screen.getByRole('button', { name: 'Nazwa' })
    const updated = screen.getByRole('button', { name: 'Zaktualizowano' })
    vi.spyOn(name, 'getBoundingClientRect').mockReturnValue(new DOMRect(48, 0, 60, 32))
    vi.spyOn(updated, 'getBoundingClientRect').mockReturnValue(new DOMRect(160, 32, 90, 32))
    for (const order of mode === 'hover' ? ['ascending', 'descending', 'none'] : ['ascending']) {
      if (mode === 'hover') fireEvent.pointerMove(updated, { clientX: 205, clientY: 48 })
      else {
        screen.getByRole('button', { name: 'Status' }).focus()
        await user.tab()
        expect(updated).toHaveFocus()
      }
      const tip = await screen.findByRole('tooltip', { name: /Zaktualizowano/ })
      const content = tip.closest<HTMLElement>('[data-slot="tooltip-content"]')!
      const hit = hitUnderTooltip(content, name)
      if (mode === 'hover') {
        fireEvent.pointerOut(updated, { relatedTarget: hit, clientX: 141, clientY: 32 })
        fireEvent.pointerMove(hit, { clientX: 78, clientY: 16 })
        expect.soft(content).toHaveAttribute('data-state', 'closed')
      }
      expect(hit).toBe(name)
      await user.click(hit)
      expect(name.closest('[role="columnheader"]')).toHaveAttribute('aria-sort', order)
    }
  })

  it('shows the full clipped update time without blocking row selection', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(200)
    const toggle = vi.fn()
    try {
      render(<SortableList onToggleOne={toggle} />)
      const row = within(screen.getAllByRole('row')[1])
      const cell = row.getAllByRole('gridcell')[4]
      const user = userEvent.setup()
      await user.hover(cell)
      const tip = await screen.findByRole('tooltip')
      expect(tip.textContent).toBe(cell.textContent)
      const checkbox = row.getByRole('checkbox')
      vi.spyOn(checkbox, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 80, 16, 16))
      const hit = hitUnderTooltip(tip.closest<HTMLElement>('[data-slot="tooltip-content"]')!, checkbox)
      expect(hit).toBe(checkbox)
      await user.click(hit)
      expect(toggle).toHaveBeenCalledWith('one', true)
    } finally {
      scroll.mockRestore()
    }
  })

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
    const name = screen.getByRole('columnheader', { name: 'Nazwa' })
    const updated = screen.getByRole('columnheader', { name: 'Zaktualizowano' })
    const nameButton = screen.getByRole('button', { name: 'Nazwa' })
    await user.click(nameButton)
    expect(name).toHaveAttribute('aria-sort', 'ascending')
    await user.keyboard('{Enter}')
    expect(name).toHaveAttribute('aria-sort', 'descending')
    await user.keyboard(' ')
    expect(name).toHaveAttribute('aria-sort', 'none')
    await user.click(screen.getByRole('button', { name: 'Zaktualizowano' }))
    expect(updated).toHaveAttribute('aria-sort', 'descending')
    await user.click(nameButton)
    expect(name).toHaveAttribute('aria-sort', 'ascending')
    expect(updated).toHaveAttribute('aria-sort', 'none')
  })

  it.each(['Typ', 'Zaktualizowano'])('reveals the full %s column name on hover', async (label) => {
    const user = userEvent.setup()
    render(<KnowledgeItemList items={[createNoteItem({ id: 'note-1' })]} isLoading={false} {...noopProps} />)

    await user.hover(screen.getByRole('button', { name: label }))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(label)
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

    expect(screen.getByText('Ładowanie więcej…')).toBeInTheDocument()
    expect(screen.queryByText('Koniec listy')).not.toBeInTheDocument()

    // Final page landed: not loading, no more pages, and more than one page is loaded.
    rerender(<KnowledgeItemList items={items} isLoading={false} {...noopProps} hasMore={false} isLoadingMore={false} />)

    expect(screen.getByText('Koniec listy')).toBeInTheDocument()
  })

  it('exposes grid semantics with column headers', () => {
    render(<KnowledgeItemList items={[createFileItem({ id: 'file-1' })]} isLoading={false} {...noopProps} />)

    expect(screen.getByRole('grid')).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader').length).toBeGreaterThanOrEqual(5)
  })
})
