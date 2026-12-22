import { readFileSync } from 'node:fs'

import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode, type UIEvent } from 'react'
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
    <div>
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

describe('KnowledgeItemList', () => {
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

  it('bounds the sorting tooltip by the available width', async () => {
    const user = userEvent.setup()
    render(<KnowledgeItemList items={[createNoteItem({ id: 'note-1' })]} isLoading={false} {...noopProps} />)

    await user.hover(screen.getByRole('button', { name: 'Updated' }))

    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent(enUs['knowledge.data_source.table.sort_hint'])
    // jsdom cannot measure layout. Check the width constraint on the portaled tooltip itself.
    expect(tooltip.closest('[data-slot="tooltip-content"]')).toHaveClass(
      'max-w-[min(20rem,var(--radix-tooltip-content-available-width))]'
    )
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
