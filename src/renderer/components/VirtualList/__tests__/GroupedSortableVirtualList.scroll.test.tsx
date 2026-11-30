import type { ScrollToOptions } from '@tanstack/react-virtual'
import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { HTMLAttributes, ReactNode, Ref } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const scrollCalls = vi.hoisted(() => [] as { list: string; index: number }[])
const hiddenGroups = vi.hoisted(() => new Set<string>())

vi.mock('../DynamicVirtualList', async () => {
  const React = await import('react')
  return {
    default: function TestVirtualList({
      ref,
      list,
      children,
      scrollerProps
    }: {
      ref?: Ref<{ scrollToIndex: (index: number) => void; scrollElement: () => null }>
      list: { type?: string; group?: { id: string } }[]
      children: (item: unknown, index: number) => ReactNode
      scrollerProps?: HTMLAttributes<HTMLDivElement>
    }) {
      const name = scrollerProps?.['aria-label'] ?? 'outer'
      React.useImperativeHandle(
        ref,
        () => ({
          scrollToIndex: (index: number) => scrollCalls.push({ list: name, index }),
          scrollElement: () => null
        }),
        [name]
      )
      return (
        <div {...scrollerProps} role={name === 'outer' ? 'listbox' : 'group'}>
          {list.map((item, index) =>
            item.type === 'group-viewport' && item.group && hiddenGroups.has(item.group.id) ? null : (
              <div key={index}>{children(item, index)}</div>
            )
          )}
        </div>
      )
    }
  }
})

import GroupedSortableVirtualList from '../GroupedSortableVirtualList'

type Item = { id: string }
type Group = { id: string; items: Item[] }
type ScrollRef = { current: ((id: string | number, options?: ScrollToOptions) => void) | null }

const initialGroups: Group[] = [
  { id: 'A', items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
  { id: 'B', items: [{ id: 'd' }, { id: 'e' }] }
]

function list(
  groups: Group[],
  scrollToItemRef: React.Ref<(id: string | number, options?: ScrollToOptions) => void>,
  expanded: boolean | string[] = true
) {
  return (
    <GroupedSortableVirtualList
      groups={groups.map((group) => ({ group, header: group.id, items: group.items }))}
      getGroupId={(group) => group.id}
      getItemId={(item) => item.id}
      getGroupViewport={
        expanded
          ? (group) =>
              expanded === true || expanded.includes(group.id) ? { label: group.id, maxHeight: 100 } : undefined
          : undefined
      }
      scrollToItemRef={scrollToItemRef}
      estimateItemSize={() => 36}
      renderGroupHeader={(header) => header}
      renderItem={(item) => item.id}
    />
  )
}

describe('group viewport scroll requests', () => {
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0

  beforeAll(installDndDomStubs)
  beforeEach(() => {
    scrollCalls.length = 0
    hiddenGroups.clear()
    frames.clear()
    nextFrame = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.set(++nextFrame, callback)
      return nextFrame
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  function flushFrames() {
    act(() => {
      const callbacks = [...frames.values()]
      frames.clear()
      callbacks.forEach((callback) => callback(0))
    })
  }

  it('resolves the requested item after its group is reordered', () => {
    const scroll: ScrollRef = { current: null }
    const view = render(list(initialGroups, scroll))
    act(() => scroll.current?.('b'))
    view.rerender(list([{ id: 'A', items: [{ id: 'c' }, { id: 'a' }, { id: 'b' }] }, initialGroups[1]], scroll))
    flushFrames()
    expect(scrollCalls.filter((call) => call.list !== 'outer')).toEqual([{ list: 'A', index: 2 }])
  })

  it('follows a pending item into a different expanded group', () => {
    const scroll: ScrollRef = { current: null }
    const view = render(list(initialGroups, scroll))
    act(() => scroll.current?.('b'))
    view.rerender(
      list(
        [
          { id: 'A', items: [{ id: 'a' }, { id: 'c' }] },
          { id: 'B', items: [{ id: 'd' }, { id: 'b' }, { id: 'e' }] }
        ],
        scroll
      )
    )
    flushFrames()
    expect(scrollCalls.filter((call) => call.list !== 'outer')).toEqual([{ list: 'B', index: 1 }])
  })

  it('follows a pending item into a different group without an inner viewport', () => {
    const scroll: ScrollRef = { current: null }
    const view = render(list(initialGroups, scroll, ['A']))
    act(() => scroll.current?.('b'))
    scrollCalls.length = 0
    view.rerender(
      list(
        [
          { id: 'A', items: [{ id: 'a' }, { id: 'c' }] },
          { id: 'B', items: [{ id: 'd' }, { id: 'b' }, { id: 'e' }] }
        ],
        scroll,
        ['A']
      )
    )
    flushFrames()
    expect(scrollCalls).toEqual([{ list: 'outer', index: 4 }])
  })

  it.each(['item removed', 'group removed', 'group collapsed'])('does not revive a request after %s', (change) => {
    const scroll: ScrollRef = { current: null }
    const view = render(list(initialGroups, scroll))
    act(() => scroll.current?.('b'))
    if (change === 'item removed')
      view.rerender(list([{ id: 'A', items: [{ id: 'a' }, { id: 'c' }] }, initialGroups[1]], scroll))
    if (change === 'group removed') view.rerender(list([initialGroups[1]], scroll))
    if (change === 'group collapsed') view.rerender(list(initialGroups, scroll, false))
    flushFrames()
    view.rerender(list(initialGroups, scroll))
    flushFrames()
    expect(scrollCalls.filter((call) => call.list !== 'outer')).toEqual([])
  })

  it('replaces an older pending request when navigation targets another group', () => {
    const scroll: ScrollRef = { current: null }
    render(list(initialGroups, scroll))
    act(() => {
      scroll.current?.('b')
      scroll.current?.('e')
    })
    flushFrames()
    expect(scrollCalls.filter((call) => call.list !== 'outer')).toEqual([{ list: 'B', index: 1 }])
  })

  it('does not apply a pending request to a viewport that unmounts and returns', () => {
    const scroll: ScrollRef = { current: null }
    const view = render(list(initialGroups, scroll))
    act(() => scroll.current?.('b'))
    hiddenGroups.add('A')
    view.rerender(list(initialGroups, scroll))
    hiddenGroups.delete('A')
    view.rerender(list(initialGroups, scroll))
    flushFrames()
    expect(scrollCalls.filter((call) => call.list !== 'outer')).toEqual([])
  })

  it.each(['wheel', 'PageDown'])('cancels a request waiting for an unmounted viewport on %s', (input) => {
    hiddenGroups.add('A')
    const scroll: ScrollRef = { current: null }
    const view = render(list(initialGroups, scroll))
    act(() => scroll.current?.('b'))
    if (input === 'wheel') fireEvent.wheel(screen.getByRole('listbox'))
    else fireEvent.keyDown(screen.getByRole('listbox'), { key: input })
    hiddenGroups.delete('A')
    view.rerender(list(initialGroups, scroll))
    flushFrames()
    expect(scrollCalls.filter((call) => call.list !== 'outer')).toEqual([])
  })
})
