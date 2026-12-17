// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SpanEntity } from '@shared/data/types/trace'

import { TRACE_ROW_HEIGHT } from '../traceNode'
import TraceTree, { getAnchoredTraceScrollTop, isTraceScrollAtBottom } from '../TraceTree'
import { TraceTreeModel } from '../TraceTreeModel'

const mocks = vi.hoisted(() => ({
  scrollToIndex: vi.fn(),
  cachedKeys: [] as Array<string | number>,
  previousCount: -1,
  previousGetItemKey: null as ((index: number) => string | number) | null
}))

vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: ({ startIndex, endIndex }: { startIndex: number; endIndex: number }) =>
    Array.from({ length: endIndex - startIndex + 1 }, (_, index) => startIndex + index),
  useVirtualizer: (options: {
    count: number
    estimateSize: () => number
    getItemKey: (index: number) => string | number
  }) => {
    const renderedCount = Math.min(options.count, 24)
    if (mocks.previousCount !== options.count || mocks.previousGetItemKey !== options.getItemKey) {
      mocks.cachedKeys = Array.from({ length: renderedCount }, (_, index) => options.getItemKey(index))
      mocks.previousCount = options.count
      mocks.previousGetItemKey = options.getItemKey
    }

    return {
      getTotalSize: () => options.count * options.estimateSize(),
      getVirtualItems: () =>
        Array.from({ length: renderedCount }, (_, index) => ({
          index,
          key: mocks.cachedKeys[index],
          start: index * options.estimateSize(),
          size: options.estimateSize()
        })),
      scrollToIndex: mocks.scrollToIndex
    }
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

function span(
  id: string,
  parentId: string | null = null,
  startTime = 0,
  overrides: Partial<SpanEntity> = {}
): SpanEntity {
  return {
    id,
    traceId: 'trace-1',
    parentId,
    name: id,
    status: 'OK',
    startTime,
    endTime: startTime + 1,
    attributes: {},
    events: [],
    links: [],
    ...overrides
  } as SpanEntity
}

function renderTree(model: TraceTreeModel, handleClick = vi.fn(), handleToggle = vi.fn()) {
  return render(
    <TraceTree
      model={model}
      revision={model.lastMutation.revision}
      handleClick={handleClick}
      handleToggle={handleToggle}
    />
  )
}

describe('TraceTree', () => {
  beforeEach(() => {
    mocks.scrollToIndex.mockReset()
    mocks.cachedKeys = []
    mocks.previousCount = -1
    mocks.previousGetItemKey = null
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders duration, hierarchy, running state, and errors from virtual rows', () => {
    const model = new TraceTreeModel()
    model.reset([
      span('root', null, 1_000, { endTime: 3_000 }),
      span('running', 'root', 1_500, { endTime: null }),
      span('failed', 'root', 2_000, { status: 'ERROR', endTime: 2_500 })
    ])

    renderTree(model)

    expect(screen.getByText('root')).toBeInTheDocument()
    expect(screen.getByText('2.00s')).toBeInTheDocument()

    expect(document.querySelector('[data-trace-row="running"]')).toBeInTheDocument()
  })

  it('refreshes unchanged running rows when another span receives a delta', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000)
    const model = new TraceTreeModel()
    model.reset([
      span('root', null, 0, { endTime: null }),
      span('changed', 'root', 500, { endTime: 1_000 }),
      span('running-sibling', 'root', 1_000, { endTime: null })
    ])
    const handleClick = vi.fn()
    const handleToggle = vi.fn()
    const view = renderTree(model, handleClick, handleToggle)
    const runningSibling = document.querySelector('[data-trace-row="running-sibling"]') as HTMLElement

    expect(within(runningSibling).getByText('9.00s')).toBeInTheDocument()

    now.mockReturnValue(20_000)
    model.applySpanChanges([span('changed', 'root', 500, { name: 'updated', endTime: 1_000 })])
    view.rerender(
      <TraceTree
        model={model}
        revision={model.lastMutation.revision}
        handleClick={handleClick}
        handleToggle={handleToggle}
      />
    )

    expect(within(runningSibling).getByText('19.0s')).toBeInTheDocument()
  })

  it('preserves row identity when visible nodes reorder without changing count', () => {
    const model = new TraceTreeModel()
    model.reset([span('root'), span('child-a', 'root', 1), span('child-b', 'root', 2)])
    const view = renderTree(model)
    const childB = screen.getByRole('treeitem', { name: 'child-b' })

    model.applySpanChanges([span('child-b', 'root', 0)])
    view.rerender(
      <TraceTree model={model} revision={model.lastMutation.revision} handleClick={vi.fn()} handleToggle={vi.fn()} />
    )

    expect(model.visibleRows.map((row) => row.id)).toEqual(['root', 'child-b', 'child-a'])
    expect(screen.getByRole('treeitem', { name: 'child-b' })).toBe(childB)
  })

  it('exposes tree semantics and moves the active node with the keyboard', async () => {
    const user = userEvent.setup()
    const model = new TraceTreeModel()
    model.reset([span('root'), span('child-a', 'root', 1), span('child-b', 'root', 2)])
    const handleClick = vi.fn()
    renderTree(model, handleClick)
    const tree = screen.getByRole('tree', { name: 'trace.label' })
    const root = screen.getByRole('treeitem', { name: 'root' })
    const childA = screen.getByRole('treeitem', { name: 'child-a' })

    expect(root).toHaveAttribute('aria-level', '1')
    expect(root).toHaveAttribute('aria-expanded', 'true')
    expect(childA).toHaveAttribute('aria-level', '2')
    expect(childA).not.toHaveAttribute('aria-expanded')

    tree.focus()
    expect(tree).toHaveAttribute('aria-activedescendant', root.id)

    await user.keyboard('{ArrowDown}')
    expect(tree).toHaveAttribute('aria-activedescendant', childA.id)
    expect(mocks.scrollToIndex).toHaveBeenLastCalledWith(1, { align: 'auto' })

    await user.keyboard('{ArrowLeft}')
    expect(tree).toHaveAttribute('aria-activedescendant', root.id)

    await user.keyboard('{ArrowRight}{Enter}')
    expect(tree).toHaveAttribute('aria-activedescendant', childA.id)
    expect(handleClick).toHaveBeenCalledWith('child-a')
  })

  it('delegates node selection and expansion without selecting on toggle', () => {
    const model = new TraceTreeModel()
    model.reset([span('root'), span('child', 'root', 1)])
    const handleClick = vi.fn()
    const handleToggle = vi.fn()
    renderTree(model, handleClick, handleToggle)
    const rootRow = document.querySelector('[data-trace-row="root"]') as HTMLElement

    fireEvent.click(within(rootRow).getByText('root'))
    expect(handleClick).toHaveBeenCalledWith('root')

    fireEvent.click(within(rootRow).getByRole('button', { name: 'common.collapse' }))
    expect(handleToggle).toHaveBeenCalledWith('root')
    expect(handleClick).toHaveBeenCalledTimes(1)
  })

  it('follows incremental rows only while the viewport is at the bottom', () => {
    const model = new TraceTreeModel()
    model.reset([span('root')])
    const view = renderTree(model)

    model.applySpanChanges([span('child', 'root', 1)])
    view.rerender(
      <TraceTree model={model} revision={model.lastMutation.revision} handleClick={vi.fn()} handleToggle={vi.fn()} />
    )

    expect(mocks.scrollToIndex).toHaveBeenCalledWith(1, { align: 'end' })
  })

  it('preserves the top visible span when an incremental row is inserted above it', () => {
    const model = new TraceTreeModel()
    model.reset([span('root'), ...Array.from({ length: 30 }, (_, index) => span(`child-${index}`, 'root', index + 10))])
    const view = renderTree(model)
    const scroller = screen.getByTestId('trace-list-scroll')
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 320 },
      scrollHeight: { configurable: true, value: model.visibleRows.length * TRACE_ROW_HEIGHT }
    })
    scroller.scrollTop = 10 * TRACE_ROW_HEIGHT
    fireEvent.scroll(scroller)

    model.applySpanChanges([span('inserted', 'root', 1)])
    view.rerender(
      <TraceTree model={model} revision={model.lastMutation.revision} handleClick={vi.fn()} handleToggle={vi.fn()} />
    )

    expect(scroller.scrollTop).toBe(11 * TRACE_ROW_HEIGHT)
    expect(mocks.scrollToIndex).not.toHaveBeenCalled()
  })

  it('exposes fixed-row bottom and anchor calculations', () => {
    expect(isTraceScrollAtBottom({ clientHeight: 300, scrollHeight: 1_000, scrollTop: 695 })).toBe(true)
    expect(isTraceScrollAtBottom({ clientHeight: 300, scrollHeight: 1_000, scrollTop: 600 })).toBe(false)
    expect(getAnchoredTraceScrollTop({ id: 'span-1', offset: 7 }, 12)).toBe(12 * TRACE_ROW_HEIGHT + 7)
  })

  it('scopes transparent card inheritance and distinct hover/selected row styles to workbench groups', () => {
    const model = new TraceTreeModel()
    model.reset([span('root'), span('child', 'root', 2)])
    renderTree(model)

    const table = screen.getByTestId('trace-table')
    expect(table.className).toContain('dark:[[data-workbench-group]_&]:bg-transparent')
    const headerRow = table.firstElementChild as HTMLElement
    expect(headerRow.className).toContain('dark:[[data-workbench-group]_&]:bg-transparent')

    const rows = screen.getAllByRole('treeitem')
    expect(rows[0]?.className).toContain('dark:[[data-workbench-group]_&]:bg-resource-list-row-selected')
    expect(rows[1]?.className).toContain('dark:[[data-workbench-group]_&]:hover:bg-resource-list-row-hover')
    expect(rows[1]?.className).not.toContain('dark:[[data-workbench-group]_&]:bg-resource-list-row-selected')
  })
})
