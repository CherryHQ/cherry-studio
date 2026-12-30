import { act, fireEvent, render, screen } from '@testing-library/react'
import React, { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DynamicVirtualList, type DynamicVirtualListRef } from '..'

// Mock management
const mocks = vi.hoisted(() => ({
  virtualizer: {
    getVirtualItems: vi.fn(() => [
      { index: 0, key: 'item-0', start: 0, size: 50 },
      { index: 1, key: 'item-1', start: 50, size: 50 },
      { index: 2, key: 'item-2', start: 100, size: 50 }
    ]),
    getTotalSize: vi.fn(() => 150),
    getVirtualIndexes: vi.fn(() => [0, 1, 2]),
    measure: vi.fn(),
    scrollToOffset: vi.fn(),
    scrollToIndex: vi.fn(),
    resizeItem: vi.fn(),
    measureElement: vi.fn(),
    range: { startIndex: 0, endIndex: 2 },
    scrollElement: null as HTMLDivElement | null
  },
  useVirtualizer: vi.fn()
}))

// Set up the mock to return our mock virtualizer
mocks.useVirtualizer.mockImplementation((options) => {
  options.rangeExtractor?.(mocks.virtualizer.range)
  return mocks.virtualizer
})

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: mocks.useVirtualizer,
  elementScroll: vi.fn((offset, { adjustments = 0, behavior } = {}, instance) => {
    const el = instance?.scrollElement
    el?.scrollTo?.({ [instance?.options?.horizontal ? 'left' : 'top']: offset + adjustments, behavior })
  }),
  defaultRangeExtractor: vi.fn((range) =>
    Array.from({ length: range.endIndex - range.startIndex + 1 }, (_, i) => range.startIndex + i)
  )
}))

// Test data factory
interface TestItem {
  id: string
  content: string
}

function createTestItems(count = 5): TestItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${i + 1}`,
    content: `Item ${i + 1}`
  }))
}

describe('DynamicVirtualList', () => {
  const defaultItems = createTestItems()
  const defaultProps = {
    list: defaultItems,
    estimateSize: () => 50,
    children: (item: TestItem, index: number) => <div data-testid={`item-${index}`}>{item.content}</div>
  }

  // Test component for ref testing
  const TestComponentWithRef: React.FC<{
    onRefReady?: (ref: DynamicVirtualListRef | null) => void
    listProps?: any
  }> = ({ onRefReady, listProps = {} }) => {
    const ref = useRef<DynamicVirtualListRef>(null)

    React.useEffect(() => {
      onRefReady?.(ref.current)
    }, [onRefReady])

    return <DynamicVirtualList ref={ref} {...defaultProps} {...listProps} />
  }

  const TestComponentWithScrollElementRef: React.FC<{
    onScrollElementReady: (node: HTMLDivElement | null) => void
  }> = ({ onScrollElementReady }) => {
    const scrollElementRef = useRef<HTMLDivElement>(null)

    React.useEffect(() => {
      onScrollElementReady(scrollElementRef.current)
    }, [onScrollElementReady])

    return <DynamicVirtualList {...defaultProps} role="listbox" scrollElementRef={scrollElementRef} />
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    mocks.virtualizer.range = { startIndex: 0, endIndex: 2 }
    mocks.virtualizer.getVirtualItems.mockReturnValue([
      { index: 0, key: 'item-0', start: 0, size: 50 },
      { index: 1, key: 'item-1', start: 50, size: 50 },
      { index: 2, key: 'item-2', start: 100, size: 50 }
    ])
    mocks.virtualizer.getTotalSize.mockReturnValue(150)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  describe('basic rendering', () => {
    it('should expose the scroll element and allow overriding the container role', () => {
      const onScrollElementReady = vi.fn()

      render(<TestComponentWithScrollElementRef onScrollElementReady={onScrollElementReady} />)

      const scrollContainer = screen.getByRole('listbox')
      expect(onScrollElementReady).toHaveBeenCalledWith(scrollContainer)
    })
  })

  describe('props integration', () => {
    it('should remeasure when an initially empty list receives items', () => {
      mocks.virtualizer.getVirtualItems.mockReturnValueOnce([])
      const { rerender } = render(<DynamicVirtualList {...defaultProps} list={[]} size={0} />)

      expect(mocks.virtualizer.measure).not.toHaveBeenCalled()

      rerender(<DynamicVirtualList {...defaultProps} list={createTestItems(3)} size={150} />)

      expect(mocks.virtualizer.measure).toHaveBeenCalledOnce()
      expect(screen.getByTestId('item-0')).toBeInTheDocument()
    })

    it('observes preceding siblings and ancestors for scroll margin without observing content itself', () => {
      const observedTargets: Element[] = []
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe(target: Element) {
            observedTargets.push(target)
          }
          unobserve() {}
          disconnect() {}
        }
      )

      render(<DynamicVirtualList {...defaultProps} contentProps={{ className: 'p-1' }} />)

      const contentContainer = document.querySelector('[data-index="0"]')?.parentElement as HTMLElement
      expect(contentContainer).toBeTruthy()
      expect(observedTargets).not.toContain(contentContainer)
      expect(observedTargets).toContain(screen.getByRole('region'))
    })

    it('preserves measured contentScrollMargin when rects collapse to zero under hidden Activity', () => {
      let observerCallback: (() => void) | undefined
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(callback: ResizeObserverCallback) {
            observerCallback = () => callback([], this)
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      )
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0)
        return 1
      })

      let rectValue = { top: 48, left: 0, width: 300, height: 100 }
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('role') === 'region') {
          return {
            top: 0,
            left: 0,
            width: rectValue.width,
            height: rectValue.height === 0 ? 0 : 400
          } as DOMRect
        }
        return rectValue as DOMRect
      })

      render(<DynamicVirtualList {...defaultProps} contentProps={{ className: 'pt-12' }} />)
      expect(mocks.virtualizer.getVirtualItems).toHaveBeenCalled()
      expect(mocks.useVirtualizer.mock.calls.at(-1)?.[0]?.scrollMargin).toBe(48)

      rectValue = { top: 0, left: 0, width: 0, height: 0 }
      act(() => {
        observerCallback?.()
      })
      expect(mocks.useVirtualizer.mock.calls.at(-1)?.[0]?.scrollMargin).toBe(48)
    })
  })

  describe('sticky feature', () => {
    const row = (index: number) => document.querySelector(`[data-index="${index}"]`) as HTMLElement
    const section = (index: number) => row(index).parentElement as HTMLElement
    const content = () => {
      const firstRow = row(0)
      return (
        firstRow.style.position === 'sticky' ? firstRow.parentElement?.parentElement : firstRow.parentElement
      ) as HTMLElement
    }

    it('lets later same-depth headers cover active headers while keeping rows below both', () => {
      mocks.virtualizer.range.startIndex = 1
      render(<DynamicVirtualList {...defaultProps} isSticky={(index) => index !== 1} />)

      expect(screen.getByRole('region')).toHaveClass('isolate')
      expect(Number(row(0).style.zIndex)).toBeGreaterThan(Number(row(1).style.zIndex))
      expect(row(0).style.zIndex).toBe(row(2).style.zIndex)
      expect(row(0)).toHaveStyle('position: sticky; top: 0; left: 0')
      expect(section(0)).toHaveStyle('position: absolute; top: 0px; height: 100px')
      expect(row(1)).toHaveStyle('position: absolute; transform: translateY(50px)')
      expect(row(0).style.backgroundColor).toBe('var(--card)')
      expect(row(2).style.backgroundColor).toBe('var(--card)')
    })

    it('uses the surrounding dialog surface for sticky headers without tinting regular rows', () => {
      render(
        <DynamicVirtualList {...defaultProps} isSticky={(index) => index === 0} stickyItemBackground="var(--popover)" />
      )

      expect(row(0).style.backgroundColor).toBe('var(--popover)')
      expect(row(1).style.backgroundColor).toBe('')
    })

    it('clamps an adjacent child before the range leaves its parent using measured ancestor height', () => {
      mocks.virtualizer.getVirtualItems.mockReturnValue([
        { index: 0, key: 'parent', start: 0, size: 28 },
        { index: 1, key: 'child', start: 28, size: 28 },
        { index: 2, key: 'file', start: 56, size: 36 }
      ])
      render(
        <DynamicVirtualList
          {...defaultProps}
          estimateSize={() => 36}
          isSticky={(index) => index < 2}
          getItemDepth={(index) => index}
        />
      )

      expect(row(1)).toHaveStyle('position: sticky; top: 28px')
      expect(section(1)).toHaveStyle('position: absolute; top: 28px')
      expect(Number(row(0).style.zIndex)).toBeGreaterThan(Number(row(1).style.zIndex))
      expect(Number(row(1).style.zIndex)).toBeGreaterThan(Number(row(2).style.zIndex))
    })

    it('uses estimated ancestor height only when that ancestor is not mounted', () => {
      mocks.virtualizer.getVirtualItems.mockReturnValue([{ index: 1, key: 'child', start: 36, size: 28 }])
      render(
        <DynamicVirtualList
          {...defaultProps}
          estimateSize={() => 36}
          isSticky={(index) => index < 2}
          getItemDepth={(index) => index}
        />
      )
      expect(row(1)).toHaveStyle('position: sticky; top: 36px')
      expect(section(1)).toHaveStyle('position: absolute; top: 36px')
    })

    it('bounds each nested folder header to its own subtree so exiting folders never overlap later siblings', () => {
      // Mirrors a nested diff tree: src > main > ai > (agentSession > (__tests__ > file, siblingFile), emptyDir, mcp > file)
      const tree = [
        { id: 'src', content: 'src', sticky: true, depth: 0 },
        { id: 'main', content: 'main', sticky: true, depth: 1 },
        { id: 'ai', content: 'ai', sticky: true, depth: 2 },
        { id: 'agentSession', content: 'agentSession', sticky: true, depth: 3 },
        { id: 'tests', content: '__tests__', sticky: true, depth: 4 },
        { id: 'test1', content: 'test1.ts', sticky: false, depth: 5 },
        { id: 'direct', content: 'session.ts', sticky: false, depth: 4 },
        { id: 'empty', content: 'emptyDir', sticky: true, depth: 3 },
        { id: 'mcp', content: 'mcp', sticky: true, depth: 3 },
        { id: 'mcpFile', content: 'mcp.ts', sticky: false, depth: 4 }
      ]
      const scrollMargin = 3
      const virtualItems = tree.map((item, index) => ({
        index,
        key: item.id,
        start: scrollMargin + index * 28,
        size: 28
      }))
      mocks.virtualizer.getVirtualItems.mockReturnValue(virtualItems)
      mocks.virtualizer.getTotalSize.mockReturnValue(tree.length * 28)
      mocks.virtualizer.range = { startIndex: 5, endIndex: 9 }

      render(
        <DynamicVirtualList
          list={tree}
          estimateSize={() => 28}
          scrollMargin={scrollMargin}
          isSticky={(index) => tree[index].sticky}
          getItemDepth={(index) => tree[index].depth}
          stickyItemBackground="var(--background)"
          stickyItemBackgroundOnlyWhenStuck>
          {(item) => <div>{item.content}</div>}
        </DynamicVirtualList>
      )

      // __tests__ (index 4) ends at direct file session.ts (index 6): 2 rows = 56px
      expect(section(4)).toHaveStyle('position: absolute; top: 112px; height: 56px')
      expect(row(4)).toHaveStyle('position: sticky; top: 112px')
      // agentSession (index 3) ends at emptyDir (index 7): 4 rows = 112px, strictly before emptyDir/mcp
      expect(section(3)).toHaveStyle('position: absolute; top: 84px; height: 112px')
      expect(row(3)).toHaveStyle('position: sticky; top: 84px')
      // Collapsed/empty folder (index 7) spans only its own row height so it never pins over mcp
      expect(section(7)).toHaveStyle('position: absolute; top: 196px; height: 28px')
      // mcp (index 8) starts where emptyDir ends and runs to the end of the list
      expect(section(8)).toHaveStyle('position: absolute; top: 224px; height: 56px')
      expect(row(8)).toHaveStyle('position: sticky; top: 84px')
      expect(Number(section(3).style.zIndex)).toBeGreaterThan(Number(section(4).style.zIndex))
      expect(section(3).style.zIndex).toBe(section(8).style.zIndex)
    })

    it.each([
      { startIndex: 2, depths: [0, 1, 1, 2], slot: 28 },
      { startIndex: 3, depths: [0, 1, 1, 0], slot: 0 }
    ])(
      'releases kept old headers without accumulating exited ancestors at range $startIndex',
      ({ startIndex, depths, slot }) => {
        mocks.virtualizer.getVirtualItems.mockReturnValue(
          depths.map((_, index) => ({ index, key: `item-${index}`, start: index * 28, size: 28 }))
        )
        mocks.virtualizer.range = { startIndex, endIndex: 3 }
        render(
          <DynamicVirtualList
            {...defaultProps}
            isSticky={() => true}
            getItemDepth={(index) => depths[index]}
            keepMountedIndexes={[0, 1, 2]}
          />
        )

        expect(row(1).style.transform).toBe('translateY(28px)')
        expect(row(1).style.backgroundColor).toBe('')
        expect(row(startIndex)).toHaveStyle(`position: sticky; top: ${slot}px`)
        if (startIndex === 3) expect(row(0).style.transform).toBe('translateY(0px)')
        else expect(row(3)).toHaveStyle('position: sticky; top: 56px')
      }
    )

    // Native sticky positioning must work without a scroll callback updating transforms.
    it('keeps horizontal headers bounded in section wrappers and preserves consumer scroll handling', () => {
      const offsets: number[] = []
      render(
        <DynamicVirtualList
          {...defaultProps}
          horizontal
          isSticky={() => true}
          onScroll={(event) => offsets.push(event.currentTarget.scrollLeft)}
        />
      )
      fireEvent.scroll(screen.getByRole('region'), { target: { scrollLeft: 17 } })
      expect(offsets).toEqual([17])
      expect(row(0)).toHaveStyle('position: sticky; left: 0')
      expect(section(0)).toHaveStyle('position: absolute; left: 0px; width: 50px')
      expect(row(0).style.transform).toBe('')
    })

    it('removes sticky scroll effects when disabled and leaves non-sticky rows at natural coordinates', () => {
      const { rerender, unmount } = render(<DynamicVirtualList {...defaultProps} isSticky={() => true} />)
      const scroller = screen.getByRole('region')
      const node = content()
      rerender(<DynamicVirtualList {...defaultProps} />)
      fireEvent.scroll(scroller, { target: { scrollTop: 25 } })
      expect(node.style.getPropertyValue('--dv-scroll-offset')).toBe('')
      for (const index of [0, 1, 2]) {
        expect(row(index)).toHaveStyle(`position: absolute; transform: translateY(${index * 50}px)`)
      }
      unmount()
      fireEvent.scroll(scroller, { target: { scrollTop: 30 } })
      expect(node.style.getPropertyValue('--dv-scroll-offset')).toBe('')
    })

    it('never subscribes to scroll for a list without sticky headers', () => {
      const addListener = vi.spyOn(HTMLElement.prototype, 'addEventListener')
      render(<DynamicVirtualList {...defaultProps} />)
      const scroller = screen.getByRole('region')
      const scrollSubscriptions = addListener.mock.calls.filter(
        ([type, , options], index) =>
          type === 'scroll' &&
          addListener.mock.contexts[index] === scroller &&
          typeof options === 'object' &&
          options?.passive === true
      )
      expect(scrollSubscriptions).toHaveLength(0)
      expect(content().style.getPropertyValue('--dv-scroll-offset')).toBe('')
      fireEvent.scroll(scroller, { target: { scrollTop: 50 } })
      expect(content().style.getPropertyValue('--dv-scroll-offset')).toBe('')
      expect(row(1).style.transform).toBe('translateY(50px)')
    })
  })

  describe('custom range extractor', () => {
    it('keeps requested rows mounted alongside the visible and sticky ranges', () => {
      let extracted: number[] = []
      mocks.useVirtualizer.mockImplementationOnce((options: { rangeExtractor: (range: unknown) => number[] }) => {
        extracted = options.rangeExtractor({ startIndex: 1, endIndex: 2 })
        return mocks.virtualizer
      })

      render(<DynamicVirtualList {...defaultProps} isSticky={(index) => index === 0} keepMountedIndexes={[4]} />)

      expect(extracted).toEqual([0, 1, 2, 4])
    })
  })

  describe('ref api', () => {
    let refInstance: DynamicVirtualListRef | null = null

    beforeEach(async () => {
      render(
        <TestComponentWithRef
          onRefReady={(ref) => {
            refInstance = ref
          }}
        />
      )

      // Wait for ref to be ready
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    it('should expose and delegate the virtualizer ref API', () => {
      expect(refInstance).toBeTruthy()
      expect(refInstance).not.toBeNull()

      const ref = refInstance as unknown as DynamicVirtualListRef
      expect(typeof ref.measure).toBe('function')
      expect(typeof ref.scrollElement).toBe('function')
      expect(typeof ref.scrollToOffset).toBe('function')
      expect(typeof ref.scrollToIndex).toBe('function')
      expect(typeof ref.resizeItem).toBe('function')
      expect(typeof ref.getTotalSize).toBe('function')
      expect(typeof ref.getVirtualItems).toBe('function')
      expect(typeof ref.getVirtualIndexes).toBe('function')

      ref.measure()
      ref.scrollToOffset(100, { align: 'start' })
      ref.scrollToIndex(2, { align: 'center' })
      ref.resizeItem(1, 80)

      expect(mocks.virtualizer.measure).toHaveBeenCalledOnce()
      expect(mocks.virtualizer.scrollToOffset).toHaveBeenCalledWith(100, { align: 'start' })
      expect(mocks.virtualizer.scrollToIndex).toHaveBeenCalledWith(2, { align: 'center' })
      expect(mocks.virtualizer.resizeItem).toHaveBeenCalledWith(1, 80)
      expect(ref.getTotalSize()).toBe(150)
      expect(ref.getVirtualItems()).toEqual(mocks.virtualizer.getVirtualItems())
      expect(ref.getVirtualIndexes()).toEqual([0, 1, 2])
    })

    it('reuses cached scroll element rect across Activity reconnects and ignores 0x0 hidden collapses', () => {
      const resizeCallbacks: ResizeObserverCallback[] = []
      const originalResizeObserver = globalThis.ResizeObserver
      globalThis.ResizeObserver = class {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb)
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      }

      try {
        render(
          <DynamicVirtualList list={[{ id: 1 }, { id: 2 }, { id: 3 }]} estimateSize={() => 40}>
            {(item) => <div>{item.id}</div>}
          </DynamicVirtualList>
        )

        const options = mocks.useVirtualizer.mock.calls.at(-1)?.[0]
        const observeElementRect = options?.observeElementRect as
          | ((
              instance: { scrollElement: HTMLElement | null },
              cb: (rect: { width: number; height: number }) => void
            ) => (() => void) | undefined)
          | undefined
        expect(observeElementRect).toBeTypeOf('function')

        const el = document.createElement('div')
        const getRectSpy = vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
          width: 320,
          height: 640,
          top: 0,
          left: 0,
          bottom: 640,
          right: 320,
          x: 0,
          y: 0,
          toJSON: () => ({})
        })
        const offsetWidthSpy = vi.spyOn(el, 'offsetWidth', 'get')
        const offsetHeightSpy = vi.spyOn(el, 'offsetHeight', 'get')

        const cb1 = vi.fn()
        const stop1 = observeElementRect!({ scrollElement: el }, cb1)
        expect(cb1).toHaveBeenCalledWith({ width: 320, height: 640 })
        expect(getRectSpy).toHaveBeenCalledTimes(1)

        // Simulate Activity hidden 0x0 collapse while keeping last valid cached rect
        resizeCallbacks.at(-1)?.(
          [
            {
              contentRect: { width: 0, height: 0 },
              borderBoxSize: [{ inlineSize: 0, blockSize: 0 }]
            } as unknown as ResizeObserverEntry
          ],
          {} as ResizeObserver
        )
        expect(cb1).toHaveBeenCalledTimes(1)
        stop1?.()

        const cb2 = vi.fn()
        const stop2 = observeElementRect!({ scrollElement: el }, cb2)
        expect(cb2).toHaveBeenCalledWith({ width: 320, height: 640 })
        expect(getRectSpy).toHaveBeenCalledTimes(1)
        expect(offsetWidthSpy).not.toHaveBeenCalled()
        expect(offsetHeightSpy).not.toHaveBeenCalled()
        stop2?.()
      } finally {
        globalThis.ResizeObserver = originalResizeObserver
      }
    })

    it('defers reconnect scrollTo, cancels stale reconnect rAFs on explicit scroll or detach, and reconciles clamped scrollTop', () => {
      render(
        <DynamicVirtualList list={[{ id: 1 }, { id: 2 }, { id: 3 }]} estimateSize={() => 40} initialOffset={120}>
          {(item) => <div>{item.id}</div>}
        </DynamicVirtualList>
      )

      const options = mocks.useVirtualizer.mock.calls.at(-1)?.[0]
      expect(options?.observeElementOffset).toBeUndefined()
      expect(options?.initialOffset).toBe(120)

      const scrollToFn = options?.scrollToFn as
        | ((
            offset: number,
            opts: { adjustments?: number; behavior?: ScrollBehavior },
            instance: { scrollElement: HTMLElement | null; options: { horizontal?: boolean; isRtl?: boolean } }
          ) => void)
        | undefined
      const observeElementRect = options?.observeElementRect as
        | ((
            instance: { scrollElement: HTMLElement | null },
            cb: (rect: { width: number; height: number }) => void
          ) => (() => void) | undefined)
        | undefined
      expect(scrollToFn).toBeTypeOf('function')

      const el = document.createElement('div')
      let currentScrollTop = 0
      Object.defineProperty(el, 'scrollTop', {
        get: () => currentScrollTop,
        set: (val: number) => {
          currentScrollTop = val
        },
        configurable: true
      })
      const scrollToSpy = vi.fn(({ top }: { top?: number }) => {
        if (top !== undefined) currentScrollTop = top
      })
      el.scrollTo = scrollToSpy as unknown as typeof el.scrollTo

      const instance = { scrollElement: el, options: { horizontal: false } }

      // _willUpdate pass (adjustments/behavior undefined) with offset=0 skips scrollTo completely
      scrollToFn!(0, { adjustments: undefined, behavior: undefined }, instance)
      expect(scrollToSpy).not.toHaveBeenCalled()

      const pendingRafs = new Map<number, FrameRequestCallback>()
      let nextRafId = 1
      const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
        const id = nextRafId++
        pendingRafs.set(id, cb)
        return id
      })
      const cancelRafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
        pendingRafs.delete(id)
      })

      try {
        // Explicit scrollTo cancels any pending reconnect rAF so stale offset never overwrites it
        scrollToFn!(200, { adjustments: undefined, behavior: undefined }, instance)
        expect(pendingRafs.size).toBe(1)

        scrollToFn!(240, { adjustments: 0, behavior: 'auto' }, instance)
        expect(cancelRafSpy).toHaveBeenCalledTimes(1)
        expect(pendingRafs.size).toBe(0)
        expect(currentScrollTop).toBe(240)

        // Clamped reconnect scroll (e.g. content shrank while hidden so scrollTo clamps 500 -> 0) dispatches 'scroll' to reconcile Virtualizer
        currentScrollTop = 0
        scrollToSpy.mockImplementationOnce(() => {
          currentScrollTop = 0
        })
        const scrollEventSpy = vi.fn()
        el.addEventListener('scroll', scrollEventSpy)

        scrollToFn!(500, { adjustments: undefined, behavior: undefined }, instance)
        const [rafCb] = [...pendingRafs.values()]
        pendingRafs.clear()
        rafCb(0)
        expect(scrollEventSpy).toHaveBeenCalledTimes(1)

        // Detach cleanup cancels pending reconnect rAF
        const stopRect = observeElementRect!(instance, vi.fn())
        scrollToFn!(300, { adjustments: undefined, behavior: undefined }, instance)
        expect(pendingRafs.size).toBe(1)
        stopRect?.()
        expect(pendingRafs.size).toBe(0)
      } finally {
        rafSpy.mockRestore()
        cancelRafSpy.mockRestore()
      }
    })
  })
})
