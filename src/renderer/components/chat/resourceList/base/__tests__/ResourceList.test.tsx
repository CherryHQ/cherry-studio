import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { dragRow, dropRow, hoverRow, startRowDrag } from '@test-mocks/dndDriver'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useMemo, useState } from 'react'
import type * as ReactI18next from 'react-i18next'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

await vi.hoisted(async () => {
  const mockedUi = await import('@cherrystudio/ui')
  const actual = await vi.importActual<typeof CherryStudioUi>('@cherrystudio/ui')

  vi.doMock('@cherrystudio/ui', () => ({
    ...mockedUi,
    Tooltip: actual.Tooltip
  }))
})

type VirtualizerOptionsMock = {
  count: number
  estimateSize: (index: number) => number
  overscan?: number
}

const virtualMocks = vi.hoisted(() => ({
  useVirtualizer: vi.fn((options: VirtualizerOptionsMock) => ({
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: `row-${index}`,
        start: index * 40,
        size: 40
      })),
    getTotalSize: () => options.count * 40,
    measure: vi.fn(),
    measureElement: vi.fn(),
    scrollElement: null,
    scrollToIndex: virtualMocks.scrollToIndex
  })),
  scrollToIndex: vi.fn()
}))

// Return i18n keys verbatim so assertions on component-rendered copy (e.g. the default error
// fallback) are deterministic regardless of the ambient i18next language. Readable labels in this
// file are supplied as props, not via t(), so this only affects internal t() calls.
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: virtualMocks.useVirtualizer,
  defaultRangeExtractor: vi.fn((range) =>
    Array.from({ length: range.endIndex - range.startIndex + 1 }, (_, i) => range.startIndex + i)
  )
}))

import type * as Commands from '@renderer/components/command'

vi.mock('@renderer/components/command', async (importActual) => ({
  ...(await importActual<typeof Commands>()),
  CommandHint: () => null
}))

import { actionCommandIds, type ActionMenu, useActionMenu } from '../../../actions/bindMenu'
import type { ResolvedAction } from '../../../actions/menuPresentation'
import { ResourceListActionContextMenu } from '../../../actions/ResourceListActionContextMenu'
import {
  ResourceList,
  useResourceList,
  useResourceListActions,
  useResourceListGroupState,
  useResourceListRowState
} from '../ResourceList'
import type { ResourceListContextValue, ResourceListItemBase } from '../ResourceListContext'

beforeAll(installDndDomStubs)

afterEach(() => {
  virtualMocks.scrollToIndex.mockClear()
  vi.useRealTimers()
})

async function flushAnimationFrame() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve())
    })
  })
}

type TestItem = ResourceListItemBase & {
  kind: 'session' | 'topic'
  pinned?: boolean
  updatedAt: number
}

const ITEMS: TestItem[] = [
  { id: 'alpha', name: 'Alpha', kind: 'session', pinned: false, updatedAt: 1 },
  { id: 'beta', name: 'Beta', kind: 'session', pinned: true, updatedAt: 3 },
  { id: 'gamma', name: 'Gamma', kind: 'topic', pinned: true, updatedAt: 2 }
]

const CLIPPED_GROUP_PREFIX = 'qa_custom_group_prefix_0123456789abcdef0123456789abcdef0123456_'

function withGroupLabelWidths(test: (scrollWidths: Map<string, number>, resize: () => void) => void) {
  const ResizeObserverStub = globalThis.ResizeObserver
  const measurements = new Set<() => void>()
  const scrollWidths = new Map<string, number>()
  const widthProperties = ['clientWidth', 'scrollWidth'] as const
  const descriptors = widthProperties.map((name) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name))

  globalThis.ResizeObserver = class extends ResizeObserverStub {
    private measure: () => void

    constructor(callback: ResizeObserverCallback) {
      super(callback)
      this.measure = () => callback([], this)
    }

    override observe(target: Element) {
      if (target.matches('span') && scrollWidths.has(target.textContent ?? '')) measurements.add(this.measure)
    }

    override disconnect() {
      measurements.delete(this.measure)
    }
  }

  // The label span is replaced when it gains a tooltip, so both nodes need the same layout.
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: {
      configurable: true,
      get(this: HTMLElement) {
        return this.tagName === 'SPAN' && scrollWidths.has(this.textContent ?? '') ? 100 : 0
      }
    },
    scrollWidth: {
      configurable: true,
      get(this: HTMLElement) {
        return this.tagName === 'SPAN' ? (scrollWidths.get(this.textContent ?? '') ?? 0) : 0
      }
    }
  })

  vi.useFakeTimers()
  try {
    test(scrollWidths, () => act(() => measurements.forEach((measure) => measure())))
  } finally {
    globalThis.ResizeObserver = ResizeObserverStub
    widthProperties.forEach((name, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLElement.prototype, name)
    })
    vi.useRealTimers()
  }
}

function hoverGroupLabel(label: string, delay = 500) {
  const trigger = screen.getByText(label, { selector: 'span' })
  fireEvent.pointerMove(trigger, { pointerType: 'mouse' })
  act(() => {
    vi.advanceTimersByTime(delay)
  })
  return trigger
}

function leaveGroupLabel(trigger: Element) {
  fireEvent.pointerLeave(trigger, { pointerType: 'mouse', relatedTarget: document.body })
  // Moving outside the trigger and popup clears Radix's pointer grace area.
  fireEvent.pointerMove(document.body, { pointerType: 'mouse', clientX: 300, clientY: 300 })
  act(() => {
    vi.advanceTimersByTime(150)
  })
}

/**
 * On a header that switches away when clicked, the fold control is its own button beside the label,
 * so `aria-expanded` lives there rather than on the header button carrying the group name.
 */
function chevronFor(groupHeaderButton: HTMLElement): HTMLElement {
  const chevron = groupHeaderButton.parentElement?.querySelector(':scope > button[aria-expanded]')
  if (!chevron) throw new Error('group header has no chevron button')
  return chevron as HTMLElement
}

function Inspector() {
  const { state, view } = useResourceList<TestItem>()
  return (
    <output data-testid="inspector">
      {JSON.stringify({
        activeId: state.activeId,
        query: state.query,
        filters: state.filters,
        collapsedGroups: state.collapsedGroups,
        selectedId: state.selectedId,
        renamingId: state.renamingId,
        names: view.items.map((item) => item.name),
        visibleNames: view.visibleItems.map((item) => item.name),
        groups: view.groups.map((group) => group.group.id),
        sections: view.sections.map((section) => section.section.id)
      })}
    </output>
  )
}

// A draggable row wrapper carries the drag-and-drop accessibility attributes.
const draggableRowOf = (element: Element) => element.closest('[aria-roledescription]')

type SectionedItem = ResourceListItemBase & { group: string; section: string }

function renderSectionedGroupDrag(sectionOnly = false) {
  const onReorder = vi.fn()
  const allowedIds = new Set(sectionOnly ? ['section:x', 'section:y'] : ['inner:a', 'inner:b', 'inner:c', 'inner:d'])
  const Provider = ResourceList.Provider<SectionedItem>
  render(
    <Provider
      items={[
        { id: 'a1', name: 'Item A1', group: 'a', section: 'x' },
        { id: 'b1', name: 'Item B1', group: 'b', section: 'x' },
        { id: 'c1', name: 'Item C1', group: 'c', section: 'x' },
        { id: 'd1', name: 'Item D1', group: 'd', section: 'y' }
      ]}
      groupBy={(item) => ({ id: `inner:${item.group}`, label: item.group.toUpperCase() })}
      sectionBy={(item) => ({ id: `section:${item.section}`, label: item.section.toUpperCase() })}
      collapsedState={[]}
      dragCapabilities={{ groups: true, items: false }}
      canDragGroup={(group) => allowedIds.has(group.id)}
      canDropGroup={({ activeGroupId, overGroupId }) => allowedIds.has(activeGroupId) && allowedIds.has(overGroupId)}
      onReorder={onReorder}>
      <ResourceList.VirtualDraggableItems<SectionedItem>
        renderItem={(item) => (
          <ResourceList.Item item={item}>
            <span>{item.name}</span>
          </ResourceList.Item>
        )}
      />
    </Provider>
  )
  return onReorder
}

async function previewGroupDrag(activeId: string, overId: string, side: 'before' | 'after') {
  await startRowDrag(activeId)
  await hoverRow(overId, side)
}

describe('ResourceList', () => {
  it('renders a non-empty default error state', () => {
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider items={ITEMS} status="error">
        <ResourceList.Frame>
          <ResourceList.Body<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(screen.getByRole('alert')).toHaveTextContent('error.boundary.default.message')
  })

  it('searches Chinese names by initials and restores sorted rows after clearing the query', async () => {
    const user = userEvent.setup()
    const items: TestItem[] = [
      { ...ITEMS[0], name: '知识库 Alpha' },
      { ...ITEMS[1], name: 'English' },
      { ...ITEMS[2], name: '知识库 Beta' }
    ]
    const Provider = ResourceList.Provider<TestItem>
    render(
      <Provider
        items={items}
        defaultSortId="updated"
        sortOptions={[{ id: 'updated', label: 'Updated', comparator: (a, b) => b.updatedAt - a.updatedAt }]}>
        <ResourceList.Frame>
          <ResourceList.Search placeholder="Search resources" />
          <Inspector />
          <ResourceList.VirtualItems
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )
    const search = screen.getByPlaceholderText('Search resources')
    await user.type(search, 'ZSK')
    expect(screen.getByText('知识库 Alpha')).toBeInTheDocument()
    expect(screen.queryByText('English')).not.toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}').names).toEqual([
      '知识库 Beta',
      '知识库 Alpha'
    ])
    await user.clear(search)
    await user.type(search, 'zk')
    expect(screen.queryByText('知识库 Alpha')).not.toBeInTheDocument()
    await user.clear(search)
    expect(screen.getByText('English')).toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}').names).toEqual([
      'English',
      '知识库 Beta',
      '知识库 Alpha'
    ])
  })

  it('derives search, filter, sort, and group state without mutating items', () => {
    const originalOrder = ITEMS.map((item) => item.id).join(',')
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        defaultSortId="updated"
        filterOptions={[
          {
            id: 'pinned',
            label: 'Pinned',
            predicate: (item) => item.pinned === true
          }
        ]}
        sortOptions={[
          {
            id: 'updated',
            label: 'Updated',
            comparator: (a, b) => b.updatedAt - a.updatedAt
          }
        ]}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}>
        <ResourceList.Frame>
          <ResourceList.Search placeholder="Search resources" />
          <ResourceList.FilterBar />
          <Inspector />
          <ResourceList.VirtualItems
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(screen.getByText('Gamma')).toBeInTheDocument()
    expect(screen.getByText('Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }))
    fireEvent.change(screen.getByPlaceholderText('Search resources'), { target: { value: 'ga' } })

    expect(screen.queryByText('Beta')).not.toBeInTheDocument()
    expect(screen.getByText('Gamma')).toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      query: 'ga',
      names: ['Gamma'],
      groups: ['topic']
    })

    fireEvent.click(screen.getByText('Gamma'))
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      selectedId: 'gamma'
    })
    expect(ITEMS.map((item) => item.id).join(',')).toBe(originalOrder)
  })

  it('shows the empty label below an expanded section without duplicating seeded group hints', async () => {
    const Provider = ResourceList.Provider<TestItem>
    const user = userEvent.setup()
    const section = { id: 'projects', label: 'Projects' }
    const body = (
      <ResourceList.Frame>
        <ResourceList.Body<TestItem>
          emptyFallback={<div>No conversations</div>}
          renderItem={(item) => <ResourceList.Item item={item}>{item.name}</ResourceList.Item>}
        />
      </ResourceList.Frame>
    )
    const view = render(
      <Provider
        items={[]}
        sectionSeeds={[section]}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        sectionBy={() => section}
        groupEmptyLabel="No conversations">
        {body}
      </Provider>
    )

    expect(screen.getAllByText('No conversations')).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'Projects' }))
    expect(screen.queryByText('No conversations')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Projects' }))
    expect(screen.getAllByText('No conversations')).toHaveLength(1)

    view.rerender(
      <Provider
        items={[]}
        sectionSeeds={[section]}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        sectionBy={() => section}
        groupSeeds={[{ id: 'backlog', label: 'Backlog', section }]}
        groupEmptyLabel="No conversations">
        {body}
      </Provider>
    )
    expect(screen.getByRole('button', { name: 'Backlog' })).toBeInTheDocument()
    expect(screen.getAllByText('No conversations')).toHaveLength(1)

    view.rerender(
      <Provider
        items={[ITEMS[0]]}
        sectionSeeds={[section]}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        sectionBy={() => section}
        groupEmptyLabel="No conversations">
        {body}
      </Provider>
    )
    expect(screen.getByRole('option', { name: 'Alpha' })).toBeInTheDocument()
    expect(screen.queryByText('No conversations')).not.toBeInTheDocument()
  })

  it('renders an empty-group label only while a seeded empty group is expanded', async () => {
    const Provider = ResourceList.Provider<TestItem>
    const user = userEvent.setup()

    render(
      <Provider
        items={[]}
        groupSeeds={[
          {
            id: 'assistant-empty',
            label: 'Empty Assistant'
          }
        ]}
        groupEmptyLabel="No conversations"
        groupBy={(item) => ({ id: item.kind, label: item.kind })}>
        <ResourceList.Frame>
          <Inspector />
          <ResourceList.Body<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(screen.getByRole('button', { name: 'Empty Assistant' })).toBeInTheDocument()
    expect(screen.getByText('No conversations')).toBeInTheDocument()
    expect(screen.queryByText('No Resources')).not.toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      names: [],
      visibleNames: [],
      groups: ['assistant-empty']
    })

    await user.click(screen.getByRole('button', { name: 'Empty Assistant' }))

    expect(screen.queryByText('No conversations')).not.toBeInTheDocument()
  })

  it('reveals the full clipped group name on hover in toggle and non-collapsible headers', () => {
    withGroupLabelWidths((scrollWidths, resize) => {
      const labelA = `${CLIPPED_GROUP_PREFIX}A`
      const labelB = `${CLIPPED_GROUP_PREFIX}B`
      const edgeLabel = 'Edge Group'
      const groupSeeds = [
        { id: 'a', label: labelA },
        { id: 'b', label: labelB },
        { id: 'edge', label: edgeLabel }
      ]
      for (const { label } of groupSeeds) scrollWidths.set(label, 100)

      const Provider = ResourceList.Provider<TestItem>
      render(
        <Provider
          items={[]}
          groupSeeds={groupSeeds}
          groupBy={() => null}
          groupHeaderClickBehavior={(group) => (group.id === 'b' ? 'none' : 'toggle')}>
          <ResourceList.Frame>
            <ResourceList.Body<TestItem> renderItem={() => null} />
          </ResourceList.Frame>
        </Provider>
      )

      const toggleButton = screen.getByRole('button', { name: labelA })
      scrollWidths.set(labelA, 300).set(labelB, 300).set(edgeLabel, 102)
      resize()
      expect(screen.getByRole('button', { name: labelA })).toBe(toggleButton)
      expect(screen.queryByRole('button', { name: labelB })).not.toBeInTheDocument()

      for (const label of [labelA, labelB, edgeLabel]) {
        const trigger = hoverGroupLabel(label)
        expect(screen.getByRole('tooltip').textContent).toBe(label)
        leaveGroupLabel(trigger)
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      }

      expect(toggleButton).toHaveAttribute('aria-expanded', 'true')
      const trigger = hoverGroupLabel(labelA)
      expect(screen.getByRole('tooltip').textContent).toBe(labelA)
      fireEvent.click(trigger)
      act(() => {
        vi.advanceTimersByTime(150)
      })
      expect(toggleButton).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })
  })

  it('keeps fitting labels quiet and preserves an explicit group header tooltip', () => {
    withGroupLabelWidths((scrollWidths) => {
      const shortLabel = 'Short Group'
      const nearFitLabel = 'A longer group name that still fits'
      const explicitLabel = 'Unlinked Group'
      const explanation = 'Historical sessions without an agent'
      const labelA = `${CLIPPED_GROUP_PREFIX}A`
      const renamedLabel = `${CLIPPED_GROUP_PREFIX}B`
      scrollWidths.set(shortLabel, 100).set(nearFitLabel, 101).set(explicitLabel, 300)
      scrollWidths.set(labelA, 300).set(renamedLabel, 300)

      const Provider = ResourceList.Provider<TestItem>
      const renderGroups = (label: string) => (
        <Provider
          items={[]}
          groupBy={() => null}
          groupSeeds={[
            { id: 'short', label: shortLabel },
            { id: 'near-fit', label: nearFitLabel },
            { id: 'explicit', label: explicitLabel },
            { id: 'rename', label }
          ]}
          getGroupHeaderTooltip={(group) => (group.id === 'explicit' ? explanation : undefined)}>
          <ResourceList.Frame>
            <ResourceList.Body<TestItem> renderItem={() => null} />
          </ResourceList.Frame>
        </Provider>
      )
      const { rerender } = render(renderGroups(labelA))

      for (const label of [shortLabel, nearFitLabel]) {
        const trigger = hoverGroupLabel(label, 600)
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
        leaveGroupLabel(trigger)
      }

      hoverGroupLabel(explicitLabel)
      const explicitTooltip = screen.getByRole('tooltip')
      expect(explicitTooltip.textContent).toBe(explanation)
      leaveGroupLabel(screen.getByRole('button', { name: explicitLabel }).closest('[aria-describedby]')!)
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

      const originalTrigger = hoverGroupLabel(labelA)
      expect(screen.getByRole('tooltip').textContent).toBe(labelA)
      leaveGroupLabel(originalTrigger)

      rerender(renderGroups(renamedLabel))
      hoverGroupLabel(renamedLabel)
      expect(screen.getByRole('tooltip').textContent).toBe(renamedLabel)
    })
  })

  it('keeps seeded groups before item-derived groups and toggles empty select-first groups', () => {
    const Provider = ResourceList.Provider<TestItem>
    const onGroupHeaderSelectItem = vi.fn()
    const onCollapsedStateChange = vi.fn()

    render(
      <Provider
        items={[ITEMS[0]]}
        groupSeeds={[
          {
            id: 'empty-topic',
            label: 'Empty Topic'
          }
        ]}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        groupHeaderClickBehavior="select-first-then-toggle"
        collapsedState={[]}
        onGroupHeaderSelectItem={onGroupHeaderSelectItem}
        onCollapsedStateChange={onCollapsedStateChange}>
        <ResourceList.Frame>
          <Inspector />
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      groups: ['empty-topic', 'session']
    })

    fireEvent.click(screen.getByRole('button', { name: 'Empty Topic' }))

    expect(onGroupHeaderSelectItem).not.toHaveBeenCalled()
    expect(onCollapsedStateChange).toHaveBeenCalledWith(['empty-topic'])
  })

  it('ignores invalid controlled collapsed state from stale persisted cache', () => {
    const Provider = ResourceList.Provider<TestItem>

    expect(() =>
      render(
        <Provider
          items={[ITEMS[0]]}
          groupBy={(item) => ({ id: item.kind, label: item.kind })}
          collapsedState={{ session: true } as unknown as string[]}>
          <ResourceList.Frame>
            <Inspector />
            <ResourceList.VirtualItems<TestItem>
              renderItem={(item) => (
                <ResourceList.Item item={item}>
                  <span>{item.name}</span>
                </ResourceList.Item>
              )}
            />
          </ResourceList.Frame>
        </Provider>
      )
    ).not.toThrow()

    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      groups: ['session'],
      visibleNames: ['Alpha']
    })
  })

  it('lets callers handle empty select-first group clicks', () => {
    const Provider = ResourceList.Provider<TestItem>
    const onEmptyGroupHeaderClick = vi.fn()
    const onCollapsedStateChange = vi.fn()

    render(
      <Provider
        items={[ITEMS[0]]}
        groupSeeds={[
          {
            id: 'empty-topic',
            label: 'Empty Topic'
          }
        ]}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        groupHeaderClickBehavior="select-first-then-toggle"
        collapsedState={[]}
        onEmptyGroupHeaderClick={onEmptyGroupHeaderClick}
        onCollapsedStateChange={onCollapsedStateChange}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Empty Topic' }))

    expect(onEmptyGroupHeaderClick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'empty-topic', label: 'Empty Topic' })
    )
    expect(onCollapsedStateChange).not.toHaveBeenCalled()
  })

  it('keeps actions stable when host handlers change, and calls the latest handler', () => {
    const actionRefs: unknown[] = []
    const Provider = ResourceList.Provider<TestItem>
    const createHandlers = () => ({
      onCollapsedStateChange: vi.fn(),
      onGroupHeaderSelectItem: vi.fn(),
      onOpenContextMenu: vi.fn(),
      onRenameItem: vi.fn(),
      onReorder: vi.fn(),
      onSelectItem: vi.fn()
    })
    const firstHandlers = createHandlers()
    const latestHandlers = createHandlers()

    function ActionProbe() {
      const { actions } = useResourceList<TestItem>()
      actionRefs.push(actions)
      return (
        <button type="button" onClick={() => actions.selectItem('topic-1')}>
          Select
        </button>
      )
    }

    const renderList = (handlers: ReturnType<typeof createHandlers>) => (
      <Provider items={ITEMS} {...handlers}>
        <ResourceList.Frame>
          <ActionProbe />
        </ResourceList.Frame>
      </Provider>
    )

    const { rerender } = render(renderList(firstHandlers))
    rerender(renderList(latestHandlers))
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))

    expect(new Set(actionRefs).size).toBe(1)
    expect(latestHandlers.onSelectItem).toHaveBeenCalledWith('topic-1')
    expect(firstHandlers.onSelectItem).not.toHaveBeenCalled()
  })

  it('updates only affected rows when selection changes locally', () => {
    const renderCounts = new Map<string, number>()
    const Provider = ResourceList.Provider<TestItem>

    function Row({ context, item }: { context: ResourceListContextValue<TestItem>; item: TestItem }) {
      const rowState = useResourceListRowState(item.id)
      renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1)

      return (
        <ResourceList.Item item={item}>
          <span data-testid={`${item.id}-state`}>{rowState.selected ? 'selected' : 'idle'}</span>
          <span data-testid={`${item.id}-context-selected`}>{context.state.selectedId ?? 'none'}</span>
        </ResourceList.Item>
      )
    }

    render(
      <Provider items={ITEMS}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem> renderItem={(item, context) => <Row context={context} item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByTestId('alpha-state').closest('[role="option"]') as HTMLElement)
    expect(screen.getByTestId('alpha-state')).toHaveTextContent('selected')
    expect(screen.getByTestId('alpha-context-selected')).toHaveTextContent('alpha')

    fireEvent.click(screen.getByTestId('beta-state').closest('[role="option"]') as HTMLElement)
    expect(screen.getByTestId('alpha-state')).toHaveTextContent('idle')
    expect(screen.getByTestId('beta-state')).toHaveTextContent('selected')
    expect(screen.getByTestId('alpha-context-selected')).toHaveTextContent('beta')
    expect(screen.getByTestId('beta-context-selected')).toHaveTextContent('beta')
  })

  it('does not optimistically change row selection when selectedId is controlled', () => {
    const onSelectItem = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    function Row({ item }: { item: TestItem }) {
      const rowState = useResourceListRowState(item.id)

      return (
        <ResourceList.Item item={item}>
          <span data-testid={`${item.id}-controlled-state`}>{rowState.selected ? 'selected' : 'idle'}</span>
        </ResourceList.Item>
      )
    }

    render(
      <Provider items={ITEMS} selectedId={null} onSelectItem={onSelectItem}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByTestId('alpha-controlled-state').closest('[role="option"]') as HTMLElement)

    expect(onSelectItem).toHaveBeenCalledWith('alpha')
    expect(screen.getByTestId('alpha-controlled-state')).toHaveTextContent('idle')
    expect(screen.getByTestId('beta-controlled-state')).toHaveTextContent('idle')
  })

  it.each(['VirtualItems', 'VirtualDraggableItems'] as const)(
    'reveals the active row without changing selection when tabbing back into %s',
    async (kind) => {
      const user = userEvent.setup()
      const Provider = ResourceList.Provider<TestItem>
      const onSelectItem = vi.fn()
      const List = ResourceList[kind]
      render(
        <Provider items={ITEMS} selectedId="alpha" onSelectItem={onSelectItem}>
          <button type="button">Before list</button>
          <ResourceList.Frame>
            <List<TestItem>
              renderItem={(item) => (
                <ResourceList.Item item={item}>
                  <button type="button">{item.id}</button>
                </ResourceList.Item>
              )}
            />
          </ResourceList.Frame>
        </Provider>
      )

      const listbox = screen.getByRole('listbox')
      listbox.focus()
      await user.keyboard('{End}')
      virtualMocks.scrollToIndex.mockClear()
      within(screen.getByRole('option', { name: 'alpha' }))
        .getByRole('button', { name: 'alpha' })
        .focus()
      expect(virtualMocks.scrollToIndex).not.toHaveBeenCalled()

      screen.getByRole('button', { name: 'Before list' }).focus()
      await user.tab()
      expect(listbox).toHaveFocus()
      expect(onSelectItem).not.toHaveBeenCalled()
      expect(listbox).toHaveAttribute('aria-activedescendant', 'resource-list-option-gamma')
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('alpha')
      expect(virtualMocks.scrollToIndex).toHaveBeenCalledWith(2, { align: 'auto' })
    }
  )

  it.each(['VirtualItems', 'VirtualDraggableItems'] as const)(
    'continues list navigation after clicking an option in %s',
    async (kind) => {
      const user = userEvent.setup()
      const Provider = ResourceList.Provider<TestItem>
      const List = ResourceList[kind]
      const onSelectItem = vi.fn()
      render(
        <Provider items={ITEMS} onSelectItem={onSelectItem}>
          <ResourceList.Frame>
            <List<TestItem> renderItem={(item) => <ResourceList.Item item={item}>{item.name}</ResourceList.Item>} />
          </ResourceList.Frame>
        </Provider>
      )

      const listbox = screen.getByRole('listbox')
      await user.click(screen.getByRole('option', { name: 'Beta' }))
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
      onSelectItem.mockClear()
      await user.keyboard('{Enter}[Space]')
      expect(onSelectItem.mock.calls).toEqual([['beta'], ['beta']])
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
      await user.keyboard('{ArrowDown}')
      expect(listbox).toHaveFocus()
      expect(listbox).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Gamma' }).id)
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Beta')
      await user.keyboard('{Enter}')
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Gamma')
    }
  )

  it('keeps row controls and nested listboxes out of parent list navigation', async () => {
    const user = userEvent.setup()
    const Provider = ResourceList.Provider<TestItem>
    render(
      <Provider items={ITEMS} selectedId="alpha">
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            ariaLabel="Resources"
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                {item.name}
                <button type="button" onClick={(event) => event.stopPropagation()}>
                  Action {item.name}
                </button>
                <input aria-label={`Edit ${item.name}`} onClick={(event) => event.stopPropagation()} />
                {item.id === 'alpha' && (
                  <div role="listbox" aria-label="Nested choices">
                    <div role="option" aria-selected="true" tabIndex={0}>
                      Nested choice
                    </div>
                  </div>
                )}
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    const listbox = screen.getByRole('listbox', { name: 'Resources' })
    const originalActive = listbox.getAttribute('aria-activedescendant')
    for (const control of [
      screen.getByRole('button', { name: 'Action Beta' }),
      screen.getByRole('textbox', { name: 'Edit Beta' }),
      screen.getByRole('option', { name: 'Nested choice' })
    ]) {
      control.focus()
      await user.keyboard('{ArrowDown}{Home}{End}{Enter}[Space]')
      expect(control).toHaveFocus()
      expect(listbox).toHaveAttribute('aria-activedescendant', originalActive)
    }
  })

  it('moves listbox active descendant with keyboard before selecting on Enter', () => {
    const onSelectItem = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    function Row({ item }: { item: TestItem }) {
      const rowState = useResourceListRowState(item.id)

      return (
        <ResourceList.Item item={item}>
          <span data-testid={`${item.id}-active`}>{rowState.active ? 'active' : 'idle'}</span>
          <span data-testid={`${item.id}-selected`}>{rowState.selected ? 'selected' : 'idle'}</span>
        </ResourceList.Item>
      )
    }

    render(
      <Provider items={ITEMS} selectedId="alpha" onSelectItem={onSelectItem}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    const listbox = screen.getByRole('listbox')
    expect(listbox).toHaveAttribute('tabindex', '0')
    expect(listbox).toHaveAttribute('aria-activedescendant', 'resource-list-option-alpha')
    expect(screen.getByTestId('alpha-active')).toHaveTextContent('active')
    expect(screen.getByTestId('alpha-selected')).toHaveTextContent('selected')
    const alphaRow = screen.getByTestId('alpha-selected').closest('[role="option"]')
    expect(alphaRow).not.toHaveAttribute('data-active-descendant')

    fireEvent.keyDown(listbox, { key: 'ArrowDown' })

    expect(onSelectItem).not.toHaveBeenCalled()
    expect(listbox).toHaveAttribute('aria-activedescendant', 'resource-list-option-beta')
    expect(screen.getByTestId('alpha-active')).toHaveTextContent('idle')
    expect(screen.getByTestId('beta-active')).toHaveTextContent('active')
    expect(screen.getByTestId('alpha-selected')).toHaveTextContent('selected')
    const betaRow = screen.getByTestId('beta-active').closest('[role="option"]')
    expect(betaRow).toHaveAttribute('data-active-descendant', 'true')

    expect(virtualMocks.scrollToIndex).toHaveBeenCalledWith(1, { align: 'auto' })

    fireEvent.keyDown(listbox, { key: 'End' })

    expect(listbox).toHaveAttribute('aria-activedescendant', 'resource-list-option-gamma')
    expect(screen.getByTestId('gamma-active')).toHaveTextContent('active')

    fireEvent.keyDown(listbox, { key: 'Home' })

    expect(listbox).toHaveAttribute('aria-activedescendant', 'resource-list-option-alpha')
    expect(screen.getByTestId('alpha-active')).toHaveTextContent('active')

    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    fireEvent.keyDown(listbox, { key: 'Enter' })

    expect(onSelectItem).toHaveBeenCalledWith('beta')
  })

  it('ignores modified navigation and activation keys on single-select listbox and options', () => {
    const onSelectItem = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider items={ITEMS} selectedId="alpha" onSelectItem={onSelectItem}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => <ResourceList.Item item={item}>{item.name}</ResourceList.Item>}
          />
        </ResourceList.Frame>
      </Provider>
    )

    const listbox = screen.getByRole('listbox')
    act(() => {
      listbox.focus()
    })
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    expect(listbox).toHaveAttribute('aria-activedescendant', 'resource-list-option-beta')

    const modifiers = ['shiftKey', 'ctrlKey', 'altKey', 'metaKey'] as const
    const listboxKeys = ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '] as const
    for (const modifier of modifiers) {
      for (const key of listboxKeys) {
        const event = new KeyboardEvent('keydown', {
          key,
          [modifier]: true,
          bubbles: true,
          cancelable: true
        })
        act(() => {
          listbox.dispatchEvent(event)
        })
        expect(event.defaultPrevented, `listbox ${modifier}+${key}`).toBe(false)
        expect(listbox, `listbox ${modifier}+${key}`).toHaveAttribute(
          'aria-activedescendant',
          'resource-list-option-beta'
        )
        expect(onSelectItem, `listbox ${modifier}+${key}`).not.toHaveBeenCalled()
      }
    }

    const betaOption = screen.getByRole('option', { name: 'Beta' })
    act(() => {
      betaOption.focus()
    })
    const optionKeys = ['Enter', ' ', 'ArrowDown', 'ArrowUp', 'Home', 'End'] as const
    for (const modifier of modifiers) {
      for (const key of optionKeys) {
        const event = new KeyboardEvent('keydown', {
          key,
          [modifier]: true,
          bubbles: true,
          cancelable: true
        })
        act(() => {
          betaOption.dispatchEvent(event)
        })
        expect(event.defaultPrevented, `option ${modifier}+${key}`).toBe(false)
        expect(onSelectItem, `option ${modifier}+${key}`).not.toHaveBeenCalled()
        expect(betaOption, `option ${modifier}+${key}`).toHaveFocus()
        expect(listbox, `option ${modifier}+${key}`).toHaveAttribute(
          'aria-activedescendant',
          'resource-list-option-beta'
        )
      }
    }

    act(() => {
      listbox.focus()
    })
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    expect(listbox).toHaveAttribute('aria-activedescendant', 'resource-list-option-gamma')
    fireEvent.keyDown(listbox, { key: 'Enter' })
    expect(onSelectItem).toHaveBeenCalledExactlyOnceWith('gamma')
  })

  it('updates only the renamed row when inline rename starts', () => {
    const renderCounts = new Map<string, number>()
    const Provider = ResourceList.Provider<TestItem>

    function RenameProbe() {
      const actions = useResourceListActions()
      return (
        <button type="button" onClick={() => actions.startRename('alpha')}>
          Rename alpha
        </button>
      )
    }

    function Row({ item }: { item: TestItem }) {
      const rowState = useResourceListRowState(item.id)
      renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1)

      return (
        <ResourceList.Item item={item}>
          <ResourceList.RenameField item={item} aria-label={`Rename ${item.name}`} />
          {!rowState.renaming && <span>{item.name}</span>}
        </ResourceList.Item>
      )
    }

    render(
      <Provider items={ITEMS}>
        <ResourceList.Frame>
          <RenameProbe />
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Rename alpha' }))

    expect(screen.getByLabelText('Rename Alpha')).toBeInTheDocument()
  })

  it('updates only the revealed row when reveal focus appears and clears', async () => {
    vi.useFakeTimers()
    const renderCounts = new Map<string, number>()
    const Provider = ResourceList.Provider<TestItem>

    function RowProbe({ id }: { id: string }) {
      const rowState = useResourceListRowState(id)
      renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1)

      return <span data-testid={`${id}-reveal`}>{rowState.revealFocused ? 'focused' : 'idle'}</span>
    }

    function RevealHarness() {
      const [requestId, setRequestId] = useState<number | null>(null)
      const children = useMemo(
        () => (
          <>
            <button type="button" onClick={() => setRequestId(1)}>
              Reveal alpha
            </button>
            <RowProbe id="alpha" />
            <RowProbe id="beta" />
          </>
        ),
        []
      )

      return (
        <Provider items={ITEMS} revealRequest={requestId ? { itemId: 'alpha', requestId } : undefined}>
          {children}
        </Provider>
      )
    }

    render(<RevealHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'Reveal alpha' }))

    expect(screen.getByTestId('alpha-reveal')).toHaveTextContent('focused')
    expect(screen.getByTestId('beta-reveal')).toHaveTextContent('idle')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(screen.getByTestId('alpha-reveal')).toHaveTextContent('idle')
  })

  it('updates only affected group headers when selected item crosses groups', () => {
    const renderCounts = new Map<string, number>()
    const Provider = ResourceList.Provider<TestItem>

    function GroupProbe({ groupId }: { groupId: string }) {
      const groupState = useResourceListGroupState(groupId)
      renderCounts.set(groupId, (renderCounts.get(groupId) ?? 0) + 1)

      return <span data-testid={`${groupId}-selected`}>{groupState.selected ? 'selected' : 'idle'}</span>
    }

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        getGroupHeaderIcon={(group) => <GroupProbe groupId={group.id} />}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByText('Alpha').closest('[role="option"]') as HTMLElement)
    expect(screen.getByTestId('session-selected')).toHaveTextContent('selected')
    expect(screen.getByTestId('topic-selected')).toHaveTextContent('idle')

    fireEvent.click(screen.getByText('Gamma').closest('[role="option"]') as HTMLElement)
    expect(screen.getByTestId('session-selected')).toHaveTextContent('idle')
    expect(screen.getByTestId('topic-selected')).toHaveTextContent('selected')
  })

  it('owns rename UI state and delegates persistence through callbacks', () => {
    const onRenameItem = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    function Row({ item }: { item: TestItem }) {
      const { actions } = useResourceList<TestItem>()
      return (
        <ResourceList.Item item={item}>
          <ResourceList.RenameField item={item} aria-label={`Rename ${item.name}`} />
          <span>{item.name}</span>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              actions.startRename(item.id)
            }}>
            Rename {item.name}
          </button>
        </ResourceList.Item>
      )
    }

    render(
      <Provider items={ITEMS} onRenameItem={onRenameItem}>
        <ResourceList.Frame>
          <Inspector />
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Rename Alpha' }))
    const input = screen.getByLabelText('Rename Alpha')
    expect(input.closest('[role="option"]')).toHaveAttribute('aria-selected', 'false')
    fireEvent.change(input, { target: { value: 'Renamed Alpha' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onRenameItem).toHaveBeenCalledWith('alpha', 'Renamed Alpha')
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      renamingId: null
    })
  })

  it('keeps inline rename open while an IME is composing so the pinyin buffer is never committed', () => {
    const onRenameItem = vi.fn()
    const onBubbledKeyDown = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    function Row({ item }: { item: TestItem }) {
      const { actions } = useResourceList<TestItem>()
      return (
        <ResourceList.Item item={item}>
          <ResourceList.RenameField item={item} aria-label={`Rename ${item.name}`} />
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              actions.startRename(item.id)
            }}>
            Rename {item.name}
          </button>
        </ResourceList.Item>
      )
    }

    render(
      <div onKeyDown={onBubbledKeyDown}>
        <Provider items={ITEMS} onRenameItem={onRenameItem}>
          <ResourceList.Frame>
            <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
          </ResourceList.Frame>
        </Provider>
      </div>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Rename Alpha' }))
    const input = screen.getByLabelText('Rename Alpha')
    onBubbledKeyDown.mockClear()

    // Confirming a CJK candidate types Enter while the input still holds the raw pinyin.
    fireEvent.change(input, { target: { value: "dui'bi" } })
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true)
    expect(onRenameItem).not.toHaveBeenCalled()
    // A composing Space picks the IME candidate; it must not bubble to the
    // sortable keyboard sensor either, or it starts a stuck keyboard drag (#18700).
    expect(fireEvent.keyDown(input, { key: ' ', isComposing: true })).toBe(true)
    expect(onRenameItem).not.toHaveBeenCalled()
    expect(onBubbledKeyDown).not.toHaveBeenCalled()
    // Legacy fallback: browsers that don't expose isComposing report keyCode 229.
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true)
    expect(onRenameItem).not.toHaveBeenCalled()
    expect(onBubbledKeyDown).not.toHaveBeenCalled()
    // Escape only dismisses the candidate window mid-composition; the rename stays open.
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(screen.getByLabelText('Rename Alpha')).toBeInTheDocument()
    expect(onBubbledKeyDown).not.toHaveBeenCalled()

    // Composition ends, the composed text lands in the input, and Enter commits it.
    fireEvent.change(input, { target: { value: '对比' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onRenameItem).toHaveBeenCalledWith('alpha', '对比')
  })

  it('disables sortable drags while a row is being renamed', async () => {
    const onReorder = vi.fn()
    const canDragItem = vi.fn(() => true)
    const Provider = ResourceList.Provider<TestItem>

    function RenameProbe() {
      const { actions } = useResourceList<TestItem>()
      return (
        <button type="button" onClick={() => actions.startRename('alpha')}>
          Start rename
        </button>
      )
    }

    function Row({ item }: { item: TestItem }) {
      return (
        <ResourceList.Item item={item}>
          <ResourceList.RenameField item={item} aria-label={`Rename ${item.name}`} />
          <span>{item.name}</span>
        </ResourceList.Item>
      )
    }

    render(
      <Provider
        items={ITEMS}
        canDragItem={canDragItem}
        dragCapabilities={{ items: true, itemCrossGroup: true, itemSameGroup: true }}
        onReorder={onReorder}>
        <ResourceList.Frame>
          <RenameProbe />
          <ResourceList.VirtualDraggableItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    // Baseline: rows drag before the rename starts.
    await dragRow({ source: 'item:beta', target: 'item:alpha', side: 'before' })
    expect(onReorder).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Start rename' }))
    expect(screen.getByLabelText('Rename Alpha')).toBeInTheDocument()

    // Neither the renaming row nor a sibling may start a drag (#18700).
    await expect(startRowDrag('item:alpha')).rejects.toThrow()
    await expect(startRowDrag('item:beta')).rejects.toThrow()
    expect(onReorder).toHaveBeenCalledTimes(1)

    // Once the rename ends the rows drag again.
    fireEvent.keyDown(screen.getByLabelText('Rename Alpha'), { key: 'Escape' })
    expect(screen.queryByLabelText('Rename Alpha')).not.toBeInTheDocument()
    await dragRow({ source: 'item:beta', target: 'item:alpha', side: 'before' })
    expect(onReorder).toHaveBeenCalledTimes(2)
  })

  it('cancels inline rename with Escape without committing the draft name', () => {
    const onRenameItem = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    function Row({ item }: { item: TestItem }) {
      const { actions } = useResourceList<TestItem>()
      const rowState = useResourceListRowState(item.id)

      return (
        <ResourceList.Item item={item}>
          <ResourceList.RenameField item={item} aria-label={`Rename ${item.name}`} />
          {!rowState.renaming && <span>{item.name}</span>}
          <button type="button" onClick={() => actions.startRename(item.id)}>
            Rename {item.name}
          </button>
        </ResourceList.Item>
      )
    }

    render(
      <Provider items={ITEMS} onRenameItem={onRenameItem}>
        <ResourceList.Frame>
          <Inspector />
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Rename Alpha' }))
    const input = screen.getByLabelText('Rename Alpha')
    fireEvent.change(input, { target: { value: 'Draft Alpha' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(onRenameItem).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Rename Alpha')).not.toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      renamingId: null
    })
  })

  it('renders context menu actions from resource item composition', async () => {
    const onRenameItem = vi.fn()
    const Provider = ResourceList.Provider<TestItem>
    const menuActions: ResolvedAction[] = [
      {
        id: 'rename',
        label: 'Rename',
        danger: false,
        availability: { visible: true, enabled: true },
        children: []
      }
    ]

    function Row({ item }: { item: TestItem }) {
      const { actions } = useResourceList<TestItem>()
      const binding = useActionMenu({
        location: 'resource.context',
        target: { resourceId: item.id },
        ids: actionCommandIds(menuActions),
        read: () => menuActions,
        run: (action) => {
          if (action.id === 'rename') actions.startRename(item.id)
        }
      })
      return (
        <ResourceListActionContextMenu item={item} binding={binding}>
          <ResourceList.Item item={item}>
            <ResourceList.RenameField item={item} aria-label={`Rename ${item.name}`} />
            <span>{item.name}</span>
            <button type="button" onClick={() => actions.startRename(item.id)}>
              Rename inline
            </button>
          </ResourceList.Item>
        </ResourceListActionContextMenu>
      )
    }

    render(
      <Provider items={ITEMS} onRenameItem={onRenameItem}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.contextMenu(screen.getByRole('option', { name: 'Alpha Rename inline' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Rename' })[0])
    await flushAnimationFrame()
    expect(screen.getByLabelText('Rename Alpha')).toBeInTheDocument()
  })

  it('defers resolved actions until the shared context menu is recreated', async () => {
    const onAction = vi.fn()
    let deferredAction: FrameRequestCallback | undefined
    const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      deferredAction = callback
      return 1
    })
    const Provider = ResourceList.Provider<TestItem>
    const actions: ResolvedAction[] = [
      {
        id: 'rename',
        label: 'Rename',
        danger: false,
        availability: { visible: true, enabled: true },
        children: []
      },
      {
        id: 'delete',
        label: 'Delete',
        danger: true,
        availability: { visible: true, enabled: true },
        children: []
      }
    ]

    function Row({ item }: { item: TestItem }) {
      const binding = useActionMenu({
        location: 'resource.context',
        target: { resourceId: item.id },
        ids: actionCommandIds(actions),
        read: () => actions,
        run: onAction
      })
      return (
        <ResourceListActionContextMenu item={item} binding={binding}>
          <ResourceList.Item item={item}>
            <span>{item.name}</span>
          </ResourceList.Item>
        </ResourceListActionContextMenu>
      )
    }

    try {
      render(
        <Provider items={ITEMS}>
          <ResourceList.Frame>
            <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
          </ResourceList.Frame>
        </Provider>
      )

      fireEvent.contextMenu(screen.getByRole('option', { name: 'Alpha' }))
      fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])
      expect(onAction).not.toHaveBeenCalled()

      await act(async () => {
        await Promise.resolve()
      })

      act(() => {
        deferredAction?.(0)
      })

      expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'delete' }))
    } finally {
      requestAnimationFrameSpy.mockRestore()
    }
  })

  it('combines virtualization and drag reorder for large resource lists', async () => {
    const onReorder = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider items={ITEMS} onReorder={onReorder}>
        <ResourceList.Frame>
          <ResourceList.VirtualDraggableItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    await dragRow({ source: 'item:beta', target: 'item:alpha', side: 'before' })
    expect(onReorder).toHaveBeenCalledWith(
      expect.objectContaining({
        activeId: 'beta',
        overId: 'alpha',
        overType: 'item',
        position: 'before',
        sourceGroupId: 'all',
        targetGroupId: 'all',
        type: 'item'
      })
    )
  })

  it('maps grouped virtual item and group drops through resource reorder payloads', async () => {
    const onReorder = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        dragCapabilities={{ items: true, itemCrossGroup: true, itemSameGroup: true }}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        onReorder={onReorder}>
        <ResourceList.Frame>
          <ResourceList.VirtualDraggableItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    await dragRow({ source: 'item:beta', target: 'item:alpha', side: 'before' })
    expect(onReorder).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        activeId: 'beta',
        overId: 'alpha',
        overType: 'item',
        sourceGroupId: 'session',
        sourceIndex: 1,
        targetGroupId: 'session',
        targetIndex: 0,
        type: 'item'
      })
    )

    await dragRow({ source: 'item:alpha', target: 'item:gamma', side: 'after' })
    expect(onReorder).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        activeId: 'alpha',
        overId: 'gamma',
        overType: 'item',
        sourceGroupId: 'session',
        sourceIndex: 0,
        targetGroupId: 'topic',
        targetIndex: 0,
        type: 'item'
      })
    )

    await dragRow({ source: 'item:beta', target: 'group:topic', side: 'before' })
    // A drop on the header appends after the group's last item.
    expect(onReorder).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        activeId: 'beta',
        overId: 'gamma',
        overType: 'item',
        position: 'after',
        sourceGroupId: 'session',
        sourceIndex: 1,
        targetGroupId: 'topic',
        targetIndex: 0,
        type: 'item'
      })
    )
  })

  it('drags a group from its header buttons but not from a header action', async () => {
    const Provider = ResourceList.Provider<TestItem>
    render(
      <Provider
        items={ITEMS}
        dragCapabilities={{ groups: true, items: false }}
        canDragGroup={() => true}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        groupHeaderClickBehavior="select-first-then-toggle"
        getGroupHeaderAction={() => <button type="button">New in group</button>}
        onReorder={vi.fn()}>
        <ResourceList.Frame>
          <ResourceList.VirtualDraggableItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )
    await waitFor(() => expect(draggableRowOf(screen.getByText('session'))).not.toBeNull())
    const header = draggableRowOf(screen.getByText('session'))!
    vi.useFakeTimers()
    const startsDrag = async (target: Element) => {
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
              clientY
            })
          )
        })
      dispatch(target, 'pointerdown', 10)
      dispatch(document, 'pointermove', 40)
      await act(() => vi.advanceTimersByTimeAsync(10))
      const dragging = header.hasAttribute('data-dragging')
      dispatch(document, 'pointerup', 40)
      await act(() => vi.advanceTimersByTimeAsync(10))
      return dragging
    }

    expect(await startsDrag(header.querySelector('[aria-current], button[data-dnd-row-control]')!)).toBe(true)
    expect(await startsDrag(header.querySelector('button[aria-hidden="true"]')!)).toBe(true)
    expect(await startsDrag(screen.getAllByRole('button', { name: 'New in group' })[0])).toBe(false)
    expect(await startsDrag(header.querySelector('button[aria-expanded]')!)).toBe(false)
  })

  it('allows section drops only when the group guards explicitly opt in', async () => {
    const onReorder = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        canDragGroup={(group) => group.id.startsWith('section:')}
        canDropGroup={({ activeGroupId, overGroupId }) =>
          activeGroupId.startsWith('section:') && overGroupId.startsWith('section:')
        }
        collapsedState={['inner:topic']}
        dragCapabilities={{ groups: true, items: false }}
        groupBy={(item) => ({ id: `inner:${item.kind}`, label: item.kind })}
        sectionBy={(item) => ({ id: `section:${item.kind}`, label: `${item.kind} section` })}
        onReorder={onReorder}>
        <ResourceList.Frame>
          <ResourceList.VirtualDraggableItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    await expect(startRowDrag('group:inner:session')).rejects.toThrow('cannot be dragged')
    await previewGroupDrag('group:section:session', 'group:section:topic', 'after')

    const targetGroupRow = screen
      .getByRole('button', { name: 'topic' })
      .closest('[class*="group/resource-list-group"]')?.parentElement
    expect(targetGroupRow?.querySelector('[data-drop-indicator="after"]')).toBeInTheDocument()
    expect(document.querySelectorAll('[data-drop-indicator]')).toHaveLength(1)

    await dropRow()

    expect(onReorder).toHaveBeenCalledWith({
      type: 'group',
      activeGroupId: 'section:session',
      overGroupId: 'section:topic',
      overType: 'group',
      sourceIndex: 0,
      targetIndex: 2
    })
  })

  it('shows an inner-group insertion preview with visible sections when moving downward', async () => {
    const onReorder = renderSectionedGroupDrag()
    await previewGroupDrag('group:inner:a', 'group:inner:b', 'after')

    const indicators = document.querySelectorAll('[data-drop-indicator]')
    expect(indicators).toHaveLength(1)
    expect(indicators[0]).toHaveAttribute('data-drop-indicator', 'after')
    expect(indicators[0].parentElement).toContainElement(screen.getByRole('option', { name: 'Item B1' }))
    for (const label of ['B', 'C']) {
      const header = draggableRowOf(screen.getByText(label))
      expect(header).toBeInTheDocument()
      expect(header?.querySelector('[data-drop-indicator]')).not.toBeInTheDocument()
    }
    expect(
      screen.getByRole('option', { name: 'Item C1' }).parentElement?.querySelector('[data-drop-indicator]')
    ).toBeNull()
    for (const label of ['X', 'Y']) {
      const header = screen.getByRole('button', { name: label }).closest('[data-drop-blocked="true"]')
      expect(header).toBeInTheDocument()
      expect(header?.querySelector('[data-drop-indicator]')).not.toBeInTheDocument()
    }

    await dropRow()
    expect(onReorder).toHaveBeenCalledExactlyOnceWith({
      type: 'group',
      activeGroupId: 'inner:a',
      overGroupId: 'inner:b',
      overType: 'group',
      sourceIndex: 1,
      targetIndex: 2
    })
    expect(document.querySelectorAll('[data-drop-indicator]')).toHaveLength(0)
  })

  it('shows an inner-group insertion preview with visible sections when moving upward', async () => {
    const onReorder = renderSectionedGroupDrag()
    await previewGroupDrag('group:inner:c', 'group:inner:b', 'before')

    const indicators = document.querySelectorAll('[data-drop-indicator]')
    expect(indicators).toHaveLength(1)
    expect(indicators[0]).toHaveAttribute('data-drop-indicator', 'before')
    expect(indicators[0].parentElement).toBe(draggableRowOf(screen.getByText('B')))

    await dropRow()
    expect(onReorder).toHaveBeenCalledExactlyOnceWith({
      type: 'group',
      activeGroupId: 'inner:c',
      overGroupId: 'inner:b',
      overType: 'group',
      sourceIndex: 3,
      targetIndex: 2
    })
    expect(document.querySelectorAll('[data-drop-indicator]')).toHaveLength(0)
  })

  it('keeps opted-in section insertion previews on the whole section extent', async () => {
    renderSectionedGroupDrag(true)
    await previewGroupDrag('group:section:x', 'group:section:y', 'after')
    let indicators = document.querySelectorAll('[data-drop-indicator]')
    expect(indicators).toHaveLength(1)
    expect(indicators[0]).toHaveAttribute('data-drop-indicator', 'after')
    expect(indicators[0].parentElement).toContainElement(screen.getByRole('option', { name: 'Item D1' }))
    await dropRow()

    await previewGroupDrag('group:section:y', 'group:section:x', 'before')
    indicators = document.querySelectorAll('[data-drop-indicator]')
    expect(indicators).toHaveLength(1)
    expect(indicators[0]).toHaveAttribute('data-drop-indicator', 'before')
    expect(indicators[0].parentElement).toBe(draggableRowOf(screen.getByText('X')))
    await dropRow()
    expect(document.querySelectorAll('[data-drop-indicator]')).toHaveLength(0)
  })

  it('keeps grouped virtual items stable during drag over and reorders only on drop', async () => {
    const onReorder = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        dragCapabilities={{ items: true, itemCrossGroup: true, itemSameGroup: true }}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        onReorder={onReorder}>
        <ResourceList.Frame>
          <Inspector />
          <ResourceList.VirtualDraggableItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    await startRowDrag('item:alpha')
    await hoverRow('item:gamma', 'after')

    expect(onReorder).not.toHaveBeenCalled()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      names: ['Alpha', 'Beta', 'Gamma']
    })

    await dropRow()

    expect(onReorder).toHaveBeenCalledWith(
      expect.objectContaining({
        activeId: 'alpha',
        overId: 'gamma',
        overType: 'item',
        sourceGroupId: 'session',
        targetGroupId: 'topic',
        type: 'item'
      })
    )
  })

  it('maps group drops with hidden items to the last visible item insertion point', async () => {
    const onReorder = vi.fn()
    const Provider = ResourceList.Provider<TestItem>
    const items: TestItem[] = [
      { id: 'alpha', name: 'Alpha', kind: 'session', updatedAt: 1 },
      { id: 'gamma', name: 'Gamma', kind: 'topic', updatedAt: 2 },
      { id: 'delta', name: 'Delta', kind: 'topic', updatedAt: 3 }
    ]

    render(
      <Provider
        items={items}
        defaultGroupVisibleCount={1}
        dragCapabilities={{ items: true, itemCrossGroup: true, itemSameGroup: true }}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        onReorder={onReorder}>
        <ResourceList.Frame>
          <ResourceList.VirtualDraggableItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    await dragRow({ source: 'item:alpha', target: 'group:topic', side: 'before' })

    expect(onReorder).toHaveBeenCalledWith(
      expect.objectContaining({
        activeId: 'alpha',
        overId: 'gamma',
        overType: 'item',
        position: 'after',
        targetGroupId: 'topic',
        type: 'item'
      })
    )
  })

  it('does not reorder grouped virtual items when the resource drop guard rejects the drop', async () => {
    const canDropItem = vi.fn(() => false)
    const onReorder = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        canDropItem={canDropItem}
        dragCapabilities={{ items: true, itemCrossGroup: true, itemSameGroup: true }}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        onReorder={onReorder}>
        <ResourceList.Frame>
          <ResourceList.VirtualDraggableItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    await dragRow({ source: 'item:alpha', target: 'item:gamma', side: 'after' })

    expect(canDropItem).toHaveBeenCalledWith(
      expect.objectContaining({
        activeId: 'alpha',
        overId: 'gamma',
        overType: 'item',
        sourceGroupId: 'session',
        targetGroupId: 'topic'
      })
    )
    expect(onReorder).not.toHaveBeenCalled()
  })

  it('renders caller-provided leading group header actions separately from collapse controls', () => {
    const onSelectGroup = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        getGroupHeaderLeadingAction={(group) => (
          <button
            type="button"
            aria-label={`Select ${group.label}`}
            onClick={(event) => {
              event.stopPropagation()
              onSelectGroup(group.id)
            }}
          />
        )}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    const sessionCollapseButton = screen.getByRole('button', { name: 'session' })
    expect(sessionCollapseButton).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Select session' }))

    expect(onSelectGroup).toHaveBeenCalledWith('session')
    expect(sessionCollapseButton).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(sessionCollapseButton)
    expect(sessionCollapseButton).toHaveAttribute('aria-expanded', 'false')
  })

  it('can select the first item in a group before toggling the selected group header', () => {
    const onGroupHeaderSelectItem = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        groupHeaderClickBehavior="select-first-then-toggle"
        onGroupHeaderSelectItem={onGroupHeaderSelectItem}>
        <ResourceList.Frame>
          <Inspector />
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    const sessionGroupButton = screen.getByRole('button', { name: 'session' })
    const sessionChevron = chevronFor(sessionGroupButton)
    const sessionGroupHeader = sessionGroupButton.closest('[data-selected]')
    const sessionRowFiller = sessionChevron.nextElementSibling
    expect(sessionRowFiller).toHaveAttribute('aria-hidden', 'true')
    expect(sessionChevron).toHaveAttribute('aria-expanded', 'true')
    expect(sessionGroupHeader).toBeNull()

    fireEvent.click(sessionGroupButton)

    expect(onGroupHeaderSelectItem).toHaveBeenCalledWith('alpha')
    expect(sessionChevron).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Alpha').closest('[role="option"]')).toHaveAttribute('aria-selected', 'true')
    // The row itself is on screen and announces the selection — the header must not announce a second one.
    expect(sessionGroupButton).not.toHaveAttribute('aria-current')
    expect(sessionGroupButton.closest('[data-selected]')).toHaveAttribute('data-selected', 'true')
    expect(screen.getByRole('button', { name: 'topic' })).not.toHaveAttribute('aria-current')
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      collapsedGroups: [],
      selectedId: 'alpha'
    })

    fireEvent.click(sessionGroupButton)

    expect(sessionChevron).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      collapsedGroups: ['session'],
      selectedId: 'alpha'
    })
  })

  it('folds a group open from its chevron without selecting anything in it', () => {
    const onGroupHeaderSelectItem = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        groupHeaderClickBehavior="select-first-then-toggle"
        onGroupHeaderSelectItem={onGroupHeaderSelectItem}>
        <ResourceList.Frame>
          <Inspector />
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    const sessionChevron = chevronFor(screen.getByRole('button', { name: 'session' }))
    expect(sessionChevron).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(sessionChevron)

    // Peeking at the group leaves the current selection — and the conversation you are in — alone.
    expect(onGroupHeaderSelectItem).not.toHaveBeenCalled()
    expect(sessionChevron).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      collapsedGroups: ['session'],
      selectedId: null
    })

    fireEvent.click(sessionChevron)

    expect(onGroupHeaderSelectItem).not.toHaveBeenCalled()
    expect(sessionChevron).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      collapsedGroups: [],
      selectedId: null
    })
  })

  it('selects the first item before expanding a collapsed controlled group header', () => {
    const onGroupHeaderSelectItem = vi.fn()
    const onCollapsedStateChange = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        groupHeaderClickBehavior="select-first-then-toggle"
        collapsedState={['session']}
        onCollapsedStateChange={onCollapsedStateChange}
        onGroupHeaderSelectItem={onGroupHeaderSelectItem}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    const sessionGroupButton = screen.getByRole('button', { name: 'session' })
    expect(chevronFor(sessionGroupButton)).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(sessionGroupButton)

    expect(onGroupHeaderSelectItem).toHaveBeenCalledWith('alpha')
    expect(onCollapsedStateChange).not.toHaveBeenCalled()
    expect(chevronFor(sessionGroupButton)).toHaveAttribute('aria-expanded', 'false')
    // Collapsed: the selected row isn't rendered, so the header takes over announcing it.
    expect(sessionGroupButton).toHaveAttribute('aria-current', 'true')
  })

  function groupMenu(group: { id: string }, label: () => string, run = () => {}): ActionMenu {
    return {
      location: 'resource.context',
      target: { resourceId: group.id },
      ids: ['group-menu'],
      read: () => [
        {
          id: 'group-menu',
          label: label(),
          availability: { visible: true, enabled: true },
          danger: false,
          children: []
        }
      ],
      run
    }
  }

  it('opens group header context menus from the group header trigger', () => {
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        getGroupHeaderMenu={(group) => groupMenu(group, () => 'Group Context Menu')}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.contextMenu(screen.getByRole('button', { name: 'session' }))

    expect(screen.getByText('Group Context Menu')).toBeInTheDocument()
  })

  it('does not bubble group header action context menus to the group header trigger', () => {
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        getGroupHeaderAction={() => <ResourceList.GroupHeaderActionButton aria-label="Group more" />}
        getGroupHeaderMenu={(group) => groupMenu(group, () => 'Group Context Menu')}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.contextMenu(screen.getAllByRole('button', { name: 'Group more' })[0])

    expect(screen.queryByText('Group Context Menu')).not.toBeInTheDocument()
  })

  it('routes group header context menu items to the right group', async () => {
    const onAction = vi.fn()
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        getGroupHeaderMenu={(group) =>
          groupMenu(
            group,
            () => `Run ${group.label}`,
            () => onAction(group.id)
          )
        }>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.contextMenu(screen.getByRole('button', { name: 'session' }))
    expect(screen.getByRole('button', { name: 'Run session' })).toBeInTheDocument()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'topic' }))
    fireEvent.click(screen.getByRole('button', { name: 'Run topic' }))
    await waitFor(() => expect(onAction).toHaveBeenCalledWith('topic'))
  })

  it('defers group menu evaluation until a group header is right-clicked', () => {
    const readGroupLabel = vi.fn<(group: { id: string }) => string>().mockReturnValue('Lazy Group Menu')
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider
        items={ITEMS}
        groupBy={(item) => ({ id: item.kind, label: item.kind })}
        getGroupHeaderMenu={(group) => groupMenu(group, () => readGroupLabel(group))}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(readGroupLabel).not.toHaveBeenCalled()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'session' }))
    expect(readGroupLabel).toHaveBeenCalledWith(expect.objectContaining({ id: 'session' }))
    expect(screen.getByText('Lazy Group Menu')).toBeInTheDocument()
  })

  it('skips wrapping non-menu group headers when hasGroupHeaderContextMenu returns false', () => {
    const outerContextMenu = vi.fn()
    const readGroupLabel = vi.fn((group: { id: string; label: string }) => `Manage ${group.label}`)
    const Provider = ResourceList.Provider<TestItem>

    render(
      <div onContextMenu={outerContextMenu}>
        <Provider
          items={ITEMS}
          groupBy={(item) => ({ id: item.kind, label: item.kind })}
          hasGroupHeaderContextMenu={(group) => group.id === 'session'}
          getGroupHeaderMenu={(group) => groupMenu(group, () => readGroupLabel(group))}>
          <ResourceList.Frame>
            <ResourceList.VirtualItems<TestItem>
              renderItem={(item) => (
                <ResourceList.Item item={item}>
                  <span>{item.name}</span>
                </ResourceList.Item>
              )}
            />
          </ResourceList.Frame>
        </Provider>
      </div>
    )

    fireEvent.contextMenu(screen.getByRole('button', { name: 'topic' }))
    expect(readGroupLabel).not.toHaveBeenCalled()
    expect(outerContextMenu).toHaveBeenCalledOnce()

    outerContextMenu.mockClear()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'session' }))
    expect(readGroupLabel).toHaveBeenCalledWith(expect.objectContaining({ id: 'session' }))
    expect(outerContextMenu).not.toHaveBeenCalled()
    expect(screen.getByText('Manage session')).toBeInTheDocument()
  })

  it('loads each group in configured increments and collapses it to the default count', () => {
    const Provider = ResourceList.Provider<TestItem>
    const items = Array.from({ length: 12 }, (_, index) => ({
      id: `item-${index + 1}`,
      name: `Item ${index + 1}`,
      kind: 'session' as const,
      updatedAt: index
    }))

    render(
      <Provider
        items={items}
        groupBy={() => ({ id: 'group', label: 'Group' })}
        getGroupHeaderIcon={() => <span>#</span>}
        groupShowMoreLabel="Show more"
        groupCollapseLabel="Collapse">
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(screen.getByText('Item 5')).toBeInTheDocument()
    expect(screen.queryByText('Item 6')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show more' }))

    expect(screen.getByText('Item 10')).toBeInTheDocument()
    expect(screen.queryByText('Item 11')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show more' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show more' }))

    expect(screen.getByText('Item 12')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Collapse' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))

    expect(screen.getByText('Item 5')).toBeInTheDocument()
    expect(screen.queryByText('Item 6')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show more' })).toBeInTheDocument()
  })

  it('toggles every group in a section from a menu item without collapsing the section', () => {
    const Provider = ResourceList.Provider<TestItem & { groupId: string }>
    const items = [
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `alpha-${index + 1}`,
        name: `Alpha ${index + 1}`,
        kind: 'topic' as const,
        updatedAt: index,
        groupId: 'alpha'
      })),
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `beta-${index + 1}`,
        name: `Beta ${index + 1}`,
        kind: 'topic' as const,
        updatedAt: index,
        groupId: 'beta'
      }))
    ]

    render(
      <Provider
        items={items}
        groupBy={(item) => ({
          id: item.groupId,
          label: item.groupId === 'alpha' ? 'Alpha' : 'Beta'
        })}
        sectionBy={() => ({ id: 'assistants', label: 'Assistants' })}
        defaultGroupVisibleCount={5}
        groupShowMoreLabel="Show more"
        groupCollapseLabel="Collapse">
        <ResourceList.Frame>
          <ResourceList.Header
            actions={
              <ResourceList.SectionToggleMenuItem
                sectionIds={['assistants']}
                expandLabel="Expand all"
                collapseLabel="Collapse all"
              />
            }
          />
          <ResourceList.VirtualItems<TestItem & { groupId: string }>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(screen.getByText('Alpha 1')).toBeInTheDocument()
    expect(screen.getByText('Beta 1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }))

    expect(screen.queryByRole('button', { name: 'Assistants' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: 'Beta' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Alpha 1')).not.toBeInTheDocument()
    expect(screen.queryByText('Beta 1')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))

    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Beta' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Alpha 1')).toBeInTheDocument()
    expect(screen.getByText('Beta 1')).toBeInTheDocument()
  })

  it('collapses groups across multiple sections when any target group is expanded', () => {
    const Provider = ResourceList.Provider<TestItem & { groupId: string; sectionId: string }>
    const items = [
      {
        id: 'alpha-1',
        name: 'Alpha 1',
        kind: 'topic' as const,
        updatedAt: 2,
        groupId: 'alpha',
        sectionId: 'work'
      },
      {
        id: 'beta-1',
        name: 'Beta 1',
        kind: 'topic' as const,
        updatedAt: 1,
        groupId: 'beta',
        sectionId: 'home'
      }
    ]

    function MultipleSectionsHarness() {
      const [collapsedState, setCollapsedState] = useState<string[]>(['beta'])

      return (
        <Provider
          items={items}
          collapsedState={collapsedState}
          onCollapsedStateChange={setCollapsedState}
          groupBy={(item) => ({ id: item.groupId, label: item.groupId })}
          sectionBy={(item) => ({ id: item.sectionId, label: item.sectionId })}>
          <ResourceList.Frame>
            <ResourceList.Header
              actions={
                <ResourceList.SectionToggleMenuItem
                  sectionIds={['work', 'home']}
                  expandLabel="Expand all"
                  collapseLabel="Collapse all"
                />
              }
            />
            <ResourceList.VirtualItems<TestItem & { groupId: string; sectionId: string }>
              renderItem={(item) => (
                <ResourceList.Item item={item}>
                  <span>{item.name}</span>
                </ResourceList.Item>
              )}
            />
          </ResourceList.Frame>
        </Provider>
      )
    }

    render(<MultipleSectionsHarness />)

    expect(screen.getByText('Alpha 1')).toBeInTheDocument()
    expect(screen.queryByText('Beta 1')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }))

    expect(screen.queryByText('Alpha 1')).not.toBeInTheDocument()
    expect(screen.queryByText('Beta 1')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))

    expect(screen.getByText('Alpha 1')).toBeInTheDocument()
    expect(screen.getByText('Beta 1')).toBeInTheDocument()
  })

  it('collapses grouped rows without showing group counts', () => {
    const Provider = ResourceList.Provider<TestItem>
    const items = Array.from({ length: 6 }, (_, index) => ({
      id: `topic-${index + 1}`,
      name: `Topic ${index + 1}`,
      kind: 'topic' as const,
      updatedAt: index
    }))

    render(
      <Provider items={items} groupBy={() => ({ id: 'topics', label: 'Topics' })} groupShowMoreLabel="Show more">
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Topics' }))

    expect(screen.queryByText('Topic 1')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Topics' }))

    expect(screen.getByText('Topic 1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show more' })).toBeInTheDocument()
  })

  it('supports controlled expanded group ids', () => {
    const Provider = ResourceList.Provider<TestItem>
    const items: TestItem[] = [
      { id: 'topic-1', name: 'Topic 1', kind: 'topic', updatedAt: 1 },
      { id: 'session-1', name: 'Session 1', kind: 'session', updatedAt: 2 }
    ]
    let collapsedState: string[] = ['topic']
    const onCollapsedStateChange = vi.fn((nextState: string[]) => {
      collapsedState = nextState
    })

    const view = render(
      <Provider
        items={items}
        groupBy={(item) => ({ id: item.kind, label: item.kind === 'topic' ? 'Topics' : 'Sessions' })}
        collapsedState={collapsedState}
        onCollapsedStateChange={onCollapsedStateChange}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(screen.getByRole('button', { name: 'Topics' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Topic 1')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Topics' }))

    expect(onCollapsedStateChange).toHaveBeenCalledWith([])

    view.rerender(
      <Provider
        items={items}
        groupBy={(item) => ({ id: item.kind, label: item.kind === 'topic' ? 'Topics' : 'Sessions' })}
        collapsedState={collapsedState}
        onCollapsedStateChange={onCollapsedStateChange}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    expect(screen.getByRole('button', { name: 'Topics' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Topic 1')).toBeInTheDocument()
  })

  it('keeps controlled section collapse when a child group is toggled before parent rerender', () => {
    const Provider = ResourceList.Provider<TestItem>
    const items: TestItem[] = [
      { id: 'pinned-topic', name: 'Pinned topic', kind: 'topic', pinned: true, updatedAt: 1 },
      { id: 'assistant-topic', name: 'Assistant topic', kind: 'topic', updatedAt: 2 }
    ]
    const onCollapsedStateChange = vi.fn()

    render(
      <Provider
        items={items}
        collapsedState={[]}
        groupBy={(item) => (item.pinned ? { id: 'pinned', label: '' } : { id: 'assistant-a', label: 'Assistant A' })}
        onCollapsedStateChange={onCollapsedStateChange}
        sectionBy={(item) =>
          item.pinned ? { id: 'section:pinned', label: 'Pinned' } : { id: 'section:assistants', label: 'Assistants' }
        }>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item}>
                <span>{item.name}</span>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }))
    expect(onCollapsedStateChange).toHaveBeenLastCalledWith(['section:pinned'])

    fireEvent.click(screen.getByRole('button', { name: 'Assistant A' }))
    expect(onCollapsedStateChange).toHaveBeenLastCalledWith(['section:pinned', 'assistant-a'])
  })

  it('renders optional section headers above groups and expands both section and group for reveal requests', () => {
    const Provider = ResourceList.Provider<TestItem>
    const items: TestItem[] = [
      { id: 'alpha', name: 'Alpha', kind: 'session', pinned: true, updatedAt: 1 },
      { id: 'beta', name: 'Beta', kind: 'session', updatedAt: 2 },
      { id: 'gamma', name: 'Gamma', kind: 'topic', updatedAt: 3 }
    ]

    function SectionHarness({ requestId }: { requestId?: number }) {
      const [collapsedState, setCollapsedState] = useState<string[]>(['section:assistants', 'session'])

      return (
        <Provider
          items={items}
          collapsedState={collapsedState}
          groupBy={(item) => (item.pinned ? { id: 'pinned', label: '' } : { id: item.kind, label: item.kind })}
          onCollapsedStateChange={setCollapsedState}
          revealRequest={requestId ? { itemId: 'gamma', requestId } : undefined}
          sectionBy={(item) =>
            item.pinned ? { id: 'section:pinned', label: 'Pinned' } : { id: 'section:assistants', label: 'Assistants' }
          }>
          <ResourceList.Frame>
            <Inspector />
            <ResourceList.VirtualItems<TestItem>
              renderItem={(item) => (
                <ResourceList.Item item={item}>
                  <span>{item.name}</span>
                </ResourceList.Item>
              )}
            />
          </ResourceList.Frame>
        </Provider>
      )
    }

    const view = render(<SectionHarness />)

    expect(screen.getByRole('button', { name: 'Pinned' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Assistants' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.queryByText('Beta')).not.toBeInTheDocument()
    expect(screen.queryByText('gamma')).not.toBeInTheDocument()
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      collapsedGroups: expect.arrayContaining(['section:assistants']),
      sections: ['section:pinned', 'section:assistants']
    })

    view.rerender(<SectionHarness requestId={1} />)

    expect(screen.getByRole('button', { name: 'Assistants' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'topic' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Gamma').closest('[role="option"]')).toHaveAttribute('data-reveal-focus', 'true')
    const revealedInspector = JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')
    expect(revealedInspector).toMatchObject({
      sections: ['section:pinned', 'section:assistants'],
      visibleNames: expect.arrayContaining(['Gamma'])
    })
    expect(revealedInspector.collapsedGroups).toEqual(expect.arrayContaining(['session']))
    expect(revealedInspector.collapsedGroups).not.toContain('section:assistants')
    expect(revealedInspector.collapsedGroups).not.toContain('topic')
  })

  it('keeps sibling sections collapsed when the last expanded controlled section is collapsed', () => {
    const Provider = ResourceList.Provider<TestItem>
    const items: TestItem[] = [
      { id: 'alpha', name: 'Pinned topic', kind: 'topic', pinned: true, updatedAt: 1 },
      { id: 'beta', name: 'Assistant topic', kind: 'topic', updatedAt: 2 }
    ]

    function SectionHarness() {
      const [collapsedState, setCollapsedState] = useState<string[]>(['section:pinned'])

      return (
        <Provider
          items={items}
          collapsedState={collapsedState}
          groupBy={(item) => ({ id: item.pinned ? 'pinned' : 'assistant', label: '' })}
          onCollapsedStateChange={setCollapsedState}
          sectionBy={(item) =>
            item.pinned ? { id: 'section:pinned', label: 'Pinned' } : { id: 'section:assistants', label: 'Assistants' }
          }>
          <ResourceList.Frame>
            <ResourceList.VirtualItems<TestItem>
              renderItem={(item) => (
                <ResourceList.Item item={item}>
                  <span>{item.name}</span>
                </ResourceList.Item>
              )}
            />
          </ResourceList.Frame>
        </Provider>
      )
    }

    render(<SectionHarness />)

    expect(screen.getByRole('button', { name: 'Pinned' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: 'Assistants' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.queryByText('Pinned topic')).not.toBeInTheDocument()
    expect(screen.getByText('Assistant topic')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Assistants' }))

    expect(screen.getByRole('button', { name: 'Pinned' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: 'Assistants' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Pinned topic')).not.toBeInTheDocument()
    expect(screen.queryByText('Assistant topic')).not.toBeInTheDocument()
  })

  it('reveals a requested item by clearing local filters, expanding its group, loading enough rows, and scrolling', async () => {
    const Provider = ResourceList.Provider<TestItem>
    const items = Array.from({ length: 8 }, (_, index) => ({
      id: `topic-${index + 1}`,
      name: `Topic ${index + 1}`,
      kind: 'topic' as const,
      pinned: index === 0,
      updatedAt: index
    }))

    function RevealHarness({ requestId }: { requestId?: number }) {
      const [collapsedState, setCollapsedState] = useState<string[]>([])

      return (
        <Provider
          items={items}
          collapsedState={collapsedState}
          defaultGroupVisibleCount={5}
          filterOptions={[
            {
              id: 'pinned',
              label: 'Pinned',
              predicate: (item) => item.pinned === true
            }
          ]}
          groupBy={() => ({ id: 'topics', label: 'Topics' })}
          groupShowMoreLabel="Show more"
          onCollapsedStateChange={setCollapsedState}
          revealRequest={
            requestId ? { itemId: 'topic-6', requestId, clearFilters: true, clearQuery: true } : undefined
          }>
          <ResourceList.Frame>
            <ResourceList.Search placeholder="Search resources" />
            <ResourceList.FilterBar />
            <Inspector />
            <ResourceList.VirtualItems<TestItem>
              renderItem={(item) => (
                <ResourceList.Item item={item}>
                  <span>{item.name}</span>
                </ResourceList.Item>
              )}
            />
          </ResourceList.Frame>
        </Provider>
      )
    }

    const view = render(<RevealHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }))
    fireEvent.change(screen.getByPlaceholderText('Search resources'), { target: { value: 'missing' } })

    expect(screen.getByPlaceholderText('Search resources')).toHaveValue('missing')
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      collapsedGroups: []
    })
    expect(screen.queryByText('Topic 6')).not.toBeInTheDocument()

    vi.useFakeTimers()
    view.rerender(<RevealHarness requestId={1} />)
    await act(async () => {})

    expect(screen.getByText('Topic 6')).toBeInTheDocument()
    const revealedRow = screen.getByText('Topic 6').closest('[role="option"]')
    expect(revealedRow).not.toBeNull()
    expect(screen.getByRole('listbox')).toHaveAttribute('aria-activedescendant', 'resource-list-option-topic-6')
    expect(revealedRow!).toHaveAttribute('data-active-descendant', 'true')
    expect(revealedRow!).toHaveAttribute('data-reveal-focus', 'true')

    expect(screen.getByPlaceholderText('Search resources')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Topics' })).toHaveAttribute('aria-expanded', 'true')
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      collapsedGroups: [],
      filters: [],
      visibleNames: expect.arrayContaining(['Topic 6'])
    })
    expect(virtualMocks.scrollToIndex).toHaveBeenCalledWith(expect.any(Number), { align: 'center' })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999)
    })
    expect(revealedRow!).toHaveAttribute('data-reveal-focus', 'true')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(revealedRow!).not.toHaveAttribute('data-reveal-focus')
  })

  it('does not shrink the default group window when the revealed item is already visible', () => {
    const Provider = ResourceList.Provider<TestItem>
    const items = Array.from({ length: 6 }, (_, index) => ({
      id: `topic-${index + 1}`,
      name: `Topic ${index + 1}`,
      kind: 'topic' as const,
      updatedAt: index
    }))

    function RevealHarness({ requestId }: { requestId?: number }) {
      return (
        <Provider
          items={items}
          defaultGroupVisibleCount={5}
          groupBy={() => ({ id: 'topics', label: 'Topics' })}
          groupShowMoreLabel="Show more"
          revealRequest={requestId ? { itemId: 'topic-4', requestId } : undefined}>
          <ResourceList.Frame>
            <Inspector />
            <ResourceList.VirtualItems<TestItem>
              renderItem={(item) => (
                <ResourceList.Item item={item}>
                  <span>{item.name}</span>
                </ResourceList.Item>
              )}
            />
          </ResourceList.Frame>
        </Provider>
      )
    }

    const view = render(<RevealHarness />)

    expect(screen.getByText('Topic 4')).toBeInTheDocument()
    expect(screen.getByText('Topic 5')).toBeInTheDocument()
    expect(screen.queryByText('Topic 6')).not.toBeInTheDocument()

    vi.useFakeTimers()
    view.rerender(<RevealHarness requestId={1} />)

    expect(screen.getByText('Topic 4').closest('[role="option"]')).toHaveAttribute('data-reveal-focus', 'true')
    expect(JSON.parse(screen.getByTestId('inspector').textContent ?? '{}')).toMatchObject({
      visibleNames: ['Topic 1', 'Topic 2', 'Topic 3', 'Topic 4', 'Topic 5']
    })
    expect(screen.queryByText('Topic 6')).not.toBeInTheDocument()
    expect(virtualMocks.scrollToIndex).toHaveBeenCalledWith(expect.any(Number), { align: 'center' })
  })

  it('keeps the pinned action rail expanded at rest without hover', () => {
    const Provider = ResourceList.Provider<TestItem>

    render(
      <Provider items={[ITEMS[0]]}>
        <ResourceList.Frame>
          <ResourceList.VirtualItems<TestItem>
            renderItem={(item) => (
              <ResourceList.Item item={item} data-testid="resource-row">
                <ResourceList.ItemTitle>{item.name}</ResourceList.ItemTitle>
                <ResourceList.ItemActions pinned>
                  <ResourceList.ItemAction aria-label="Unpin item" aria-pressed>
                    #
                  </ResourceList.ItemAction>
                </ResourceList.ItemActions>
              </ResourceList.Item>
            )}
          />
        </ResourceList.Frame>
      </Provider>
    )

    const unpinButton = screen.getByRole('button', { name: 'Unpin item' })
    expect(unpinButton).toHaveAttribute('aria-pressed', 'true')
    // The pinned rail reserves space at rest; unpinned rows keep the hover-only rail.
    expect(unpinButton.closest('[data-resource-list-item-actions]')).toHaveAttribute('data-pinned', 'true')
    // The toggle itself must carry valid visible-at-rest variants; an unknown
    // variant (e.g. `aria-pressed:true:`) compiles to no CSS and leaves it hidden.
    expect(unpinButton).toHaveClass('aria-pressed:opacity-100')
    expect(unpinButton).toHaveClass('aria-pressed:pointer-events-auto')
  })

  it.each([false, true])(
    'clears the scroll fade after collapsing a scrolled list (draggable=%s)',
    async (draggable) => {
      const user = userEvent.setup()
      const Provider = ResourceList.Provider<TestItem>

      render(
        <Provider
          items={ITEMS}
          groupBy={() => ({ id: 'cherry', label: 'Cherie' })}
          sectionBy={() => ({ id: 'assistants', label: 'Assistants' })}>
          <ResourceList.Frame>
            <ResourceList.Header
              actions={
                <ResourceList.SectionToggleMenuItem
                  sectionIds={['assistants']}
                  expandLabel="Expand all"
                  collapseLabel="Collapse all"
                />
              }
            />
            <ResourceList.Body<TestItem>
              draggable={draggable}
              renderItem={(item) => <ResourceList.Item item={item}>{item.name}</ResourceList.Item>}
            />
          </ResourceList.Frame>
        </Provider>
      )

      const listbox = screen.getByRole('listbox')
      fireEvent.scroll(listbox, { target: { scrollTop: 48 } })

      await user.click(screen.getByRole('button', { name: 'Collapse all' }))
      expect(screen.getByRole('button', { name: 'Cherie' })).toBeVisible()
      expect(screen.queryByText('Alpha')).not.toBeInTheDocument()

      // Simulate the browser clamping scrollTop when the collapsed list fits.
      fireEvent.scroll(listbox, { target: { scrollTop: 0 } })
      expect(listbox).toHaveAttribute('data-resource-list-at-top')

      await user.click(screen.getByRole('button', { name: 'Expand all' }))
      fireEvent.scroll(listbox, { target: { scrollTop: 48 } })
      expect(listbox).not.toHaveAttribute('data-resource-list-at-top')
    }
  )

  it.each([false, true])(
    'keeps the scroll area below the header without a background fade overlay (draggable=%s)',
    (draggable) => {
      const Provider = ResourceList.Provider<TestItem>

      render(
        <Provider items={[ITEMS[0]]}>
          <ResourceList.Frame>
            <ResourceList.Header data-testid="resource-list-header">
              <ResourceList.HeaderItem label="Add Agent" />
            </ResourceList.Header>
            <ResourceList.Body<TestItem>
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

      const header = screen.getByTestId('resource-list-header')
      expect(header.className).not.toContain('--list-overlap')

      const listbox = screen.getByRole('listbox')
      expect(listbox).toHaveClass('resource-list-top-fade')
      expect(listbox.className).not.toContain('--list-overlap')
      expect(listbox.querySelector('.from-background')).toBeNull()

      const scrollArea = listbox.closest('[data-slot="scroll-area"]')
      expect(scrollArea).not.toBeNull()
      expect(scrollArea?.className).not.toContain('--list-overlap')
    }
  )
})
