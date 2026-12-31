import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { Virtualizer } from 'virtua'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { useChatVirtualizerRuntime } from '../chatVirtualizerRuntime'

const resizeObservers = new Map<ResizeObserver, { callback: ResizeObserverCallback; targets: Set<Element> }>()

function MessageDisclosure({ index }: { index: number }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
      Message {index}
    </button>
  )
}

const getItemKey = (index: number) => String(index)

function Conversation({ count }: { count: number }) {
  const runtime = useChatVirtualizerRuntime({
    items: Array.from({ length: count }, (_, index) => index),
    getItemKey,
    renderItem: (index) => <MessageDisclosure index={index} />,
    hasMoreTop: false,
    topReachOverscanItems: 6,
    bottomPadding: 0
  })
  const { scrollToBottom } = runtime
  useEffect(() => scrollToBottom(), [count, scrollToBottom])
  return (
    <div ref={runtime.scrollerRef} role="region" aria-label="Messages">
      <div ref={runtime.contentRef} data-content>
        <Virtualizer
          ref={runtime.vlistHandleRef}
          scrollRef={runtime.scrollerRef}
          data={runtime.wrappedItems}
          itemSize={400}
          bufferSize={2400}
          onScroll={runtime.scrollerProps.onScroll}
          onScrollEnd={runtime.scrollerProps.onScrollEnd}>
          {runtime.wrappedRenderItem}
        </Virtualizer>
      </div>
      <div ref={runtime.freezeSpacerRef} />
    </div>
  )
}

async function measureViewport() {
  await act(async () => {
    await Promise.resolve()
    for (const [observer, { callback, targets }] of resizeObservers) {
      const entries = Array.from(targets, (target) => ({
        target,
        contentRect: new DOMRect(
          0,
          0,
          600,
          target.hasAttribute('data-content')
            ? target.scrollHeight
            : target.getAttribute('role') === 'region'
              ? 400
              : 100
        ),
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: []
      }))
      callback(entries, observer)
    }
  })
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(document.body)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const list = this.querySelector<HTMLElement>('[style*="contain: size"]')
    const spacer = this.querySelector<HTMLElement>('[data-freeze-spacer]')
    const listHeight = Number.parseFloat(list?.style.height ?? '0')
    const spacerHeight = Number.parseFloat(spacer?.style.height ?? '0')
    return Math.max(400, listHeight + spacerHeight)
  })
  const scrollOffsets = new WeakMap<Element, number>()
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return scrollOffsets.get(this) ?? 0
  })
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, offset: number) {
    const next = Math.max(0, Math.min(offset, this.scrollHeight - this.clientHeight))
    if (next === (scrollOffsets.get(this) ?? 0)) return
    scrollOffsets.set(this, next)
    queueMicrotask(() => fireEvent.scroll(this))
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: function (this: HTMLElement, options: ScrollToOptions) {
      this.scrollTop = options.top ?? this.scrollTop
    }
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly targets = new Set<Element>()
      constructor(callback: ResizeObserverCallback) {
        resizeObservers.set(this, { callback, targets: this.targets })
      }
      observe(target: Element) {
        this.targets.add(target)
      }
      unobserve(target: Element) {
        this.targets.delete(target)
      }
      disconnect() {
        this.targets.clear()
      }
    }
  )
})

afterEach(() => {
  resizeObservers.clear()
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('preserves an expanded history message while following an appended turn through measurement', async () => {
  const user = userEvent.setup()
  const { rerender } = render(<Conversation count={8} />)
  await measureViewport()
  await measureViewport()
  await measureViewport()
  await waitFor(() =>
    expect(getComputedStyle(screen.getByRole('button', { name: 'Message 7' })).pointerEvents).not.toBe('none')
  )
  await user.click(screen.getByRole('button', { name: 'Message 7' }))

  rerender(<Conversation count={10} />)
  await measureViewport()
  await measureViewport()
  await measureViewport()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Message 7' })).toHaveAttribute('aria-expanded', 'true')
  )
  const scroller = screen.getByRole('region', { name: 'Messages' })
  await waitFor(() => expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight))
})

it('does not scroll down and snap back when expanding a live disclosure right after bottom-follow', async () => {
  let lastItemHeight = 100
  let runtimeRef: ReturnType<typeof useChatVirtualizerRuntime<number>> | null = null

  function LiveConversation() {
    const [expanded, setExpanded] = useState(false)
    const runtime = useChatVirtualizerRuntime({
      items: Array.from({ length: 8 }, (_, index) => index),
      getItemKey,
      renderItem: (index) =>
        index === 7 ? (
          <div data-expands-down="">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={(event) => {
                runtime.takeUserControl('disclosure', event.currentTarget.parentElement)
                setExpanded(true)
              }}>
              Working
            </button>
          </div>
        ) : (
          <span>Message {index}</span>
        ),
      hasMoreTop: false,
      topReachOverscanItems: 6,
      bottomPadding: 0
    })
    runtimeRef = runtime
    return (
      <div ref={runtime.scrollerRef} role="region" aria-label="Messages">
        <div ref={runtime.contentRef} data-content>
          <Virtualizer
            ref={runtime.vlistHandleRef}
            scrollRef={runtime.scrollerRef}
            data={runtime.wrappedItems}
            itemSize={100}
            bufferSize={2400}
            onScroll={runtime.scrollerProps.onScroll}
            onScrollEnd={runtime.scrollerProps.onScrollEnd}
            onResize={runtime.scrollerProps.onResize}>
            {runtime.wrappedRenderItem}
          </Virtualizer>
        </div>
        <div ref={runtime.freezeSpacerRef} data-freeze-spacer />
      </div>
    )
  }

  const measureAll = async () => {
    await act(async () => {
      await Promise.resolve()
      for (const [observer, { callback, targets }] of resizeObservers) {
        const entries = Array.from(targets, (target) => {
          const isLastItem = target.querySelector('[data-message-index="7"]') !== null
          return {
            target,
            contentRect: new DOMRect(
              0,
              0,
              600,
              target.hasAttribute('data-content')
                ? target.scrollHeight
                : target.getAttribute('role') === 'region'
                  ? 400
                  : isLastItem
                    ? lastItemHeight
                    : 100
            ),
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: []
          }
        })
        callback(entries, observer)
      }
      await Promise.resolve()
    })
  }

  render(<LiveConversation />)
  await measureAll()
  act(() => runtimeRef!.scrollToBottom('instant'))
  await measureAll()

  const scroller = screen.getByRole('region', { name: 'Messages' })
  const trigger = screen.getByRole('button', { name: 'Working' })
  const triggerDocTop = 710
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400)
  trigger.getBoundingClientRect = () => new DOMRect(0, triggerDocTop - scroller.scrollTop, 200, 28)
  Object.defineProperty(trigger, 'getClientRects', {
    configurable: true,
    value: () => [trigger.getBoundingClientRect()] as unknown as DOMRectList
  })

  expect(scroller.scrollTop).toBe(400)

  const scrollWrites: number[] = []
  const origScrollTo = scroller.scrollTo.bind(scroller)
  Object.defineProperty(scroller, 'scrollTo', {
    configurable: true,
    value: (options: ScrollToOptions) => {
      if (options.top !== undefined) scrollWrites.push(options.top)
      origScrollTo(options)
    }
  })

  // Click expand while virtua's instant scrollToIndex(last, { align: 'end' }) 150ms window is active
  fireEvent.click(trigger)
  expect(trigger).toHaveAttribute('aria-expanded', 'true')

  // Accordion expands last item across multiple frames (100px -> 200px -> 300px)
  lastItemHeight = 200
  await measureAll()
  lastItemHeight = 300
  await measureAll()

  expect(scrollWrites).toEqual([])
  expect(scroller.scrollTop).toBe(400)
})

it('restores freeze slack before paint when a live disclosure momentarily shrinks the tail item', async () => {
  let lastItemHeight = 100
  let runtimeRef: ReturnType<typeof useChatVirtualizerRuntime<number>> | null = null

  function LiveConversation() {
    const [expanded, setExpanded] = useState(false)
    const runtime = useChatVirtualizerRuntime({
      items: Array.from({ length: 8 }, (_, index) => index),
      getItemKey,
      renderItem: (index) =>
        index === 7 ? (
          <div data-expands-down="">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={(event) => {
                runtime.takeUserControl('disclosure', event.currentTarget.parentElement)
                setExpanded(true)
              }}>
              Working
            </button>
          </div>
        ) : (
          <span>Message {index}</span>
        ),
      hasMoreTop: false,
      topReachOverscanItems: 6,
      bottomPadding: 0
    })
    runtimeRef = runtime
    return (
      <div ref={runtime.scrollerRef} role="region" aria-label="Messages">
        <div ref={runtime.contentRef} data-content>
          <Virtualizer
            ref={runtime.vlistHandleRef}
            scrollRef={runtime.scrollerRef}
            data={runtime.wrappedItems}
            itemSize={100}
            bufferSize={2400}
            onScroll={runtime.scrollerProps.onScroll}
            onScrollEnd={runtime.scrollerProps.onScrollEnd}
            onResize={runtime.scrollerProps.onResize}>
            {runtime.wrappedRenderItem}
          </Virtualizer>
        </div>
        <div ref={runtime.freezeSpacerRef} data-freeze-spacer />
      </div>
    )
  }

  const deliverObservers = async (itemsOnly: boolean) => {
    await act(async () => {
      await Promise.resolve()
      for (const [observer, { callback, targets }] of resizeObservers) {
        if (itemsOnly && Array.from(targets).some((target) => target.hasAttribute('data-content'))) {
          // Skip chatVirtualizerRuntime's shallower contentRef observer to match Frame 1 ResizeObserver depth delivery.
          continue
        }
        const entries = Array.from(targets, (target) => {
          const isLastItem = target.querySelector('[data-message-index="7"]') !== null
          return {
            target,
            contentRect: new DOMRect(
              0,
              0,
              600,
              target.hasAttribute('data-content')
                ? target.scrollHeight
                : target.getAttribute('role') === 'region'
                  ? 400
                  : isLastItem
                    ? lastItemHeight
                    : 100
            ),
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: []
          }
        })
        callback(entries, observer)
      }
      await Promise.resolve()
    })
  }

  render(<LiveConversation />)
  await deliverObservers(false)
  act(() => runtimeRef!.scrollToBottom('instant'))
  await deliverObservers(false)

  const scroller = screen.getByRole('region', { name: 'Messages' })
  const trigger = screen.getByRole('button', { name: 'Working' })
  const triggerDocTop = 710
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400)
  trigger.getBoundingClientRect = () => new DOMRect(0, triggerDocTop - scroller.scrollTop, 200, 28)
  Object.defineProperty(trigger, 'getClientRects', {
    configurable: true,
    value: () => [trigger.getBoundingClientRect()] as unknown as DOMRectList
  })

  expect(scroller.scrollTop).toBe(400)

  fireEvent.click(trigger)
  // Live preview unmounts (-34px) while accordion starts animating from 0px:
  // item momentarily shrinks 100 -> 66 before growing.
  lastItemHeight = 66
  await deliverObservers(true)

  expect(runtimeRef!.freezeSpacerRef.current?.style.height).toBe('34px')
  expect(scroller.scrollTop).toBe(400)

  // Accordion then expands to 300px: slack clears and scrollTop stays anchored.
  lastItemHeight = 300
  await deliverObservers(true)
  expect(runtimeRef!.freezeSpacerRef.current?.style.height).toBe('0px')
  expect(scroller.scrollTop).toBe(400)
})

it('does not snap back to the bottom when the user wheels up during virtua follow retry window', async () => {
  let lastItemHeight = 100
  let runtimeRef: ReturnType<typeof useChatVirtualizerRuntime<number>> | null = null

  function StreamingConversation() {
    const runtime = useChatVirtualizerRuntime({
      items: Array.from({ length: 8 }, (_, index) => index),
      getItemKey,
      renderItem: (index) => <span>Message {index}</span>,
      hasMoreTop: false,
      topReachOverscanItems: 6,
      bottomPadding: 0
    })
    runtimeRef = runtime
    return (
      <div ref={runtime.scrollerRef} role="region" aria-label="Messages">
        <div ref={runtime.contentRef} data-content>
          <Virtualizer
            ref={runtime.vlistHandleRef}
            scrollRef={runtime.scrollerRef}
            data={runtime.wrappedItems}
            itemSize={100}
            bufferSize={2400}
            onScroll={runtime.scrollerProps.onScroll}
            onScrollEnd={runtime.scrollerProps.onScrollEnd}
            onResize={runtime.scrollerProps.onResize}>
            {runtime.wrappedRenderItem}
          </Virtualizer>
        </div>
        <div ref={runtime.freezeSpacerRef} data-freeze-spacer />
      </div>
    )
  }

  const measureAll = async () => {
    await act(async () => {
      await Promise.resolve()
      for (const [observer, { callback, targets }] of resizeObservers) {
        const entries = Array.from(targets, (target) => {
          const isLastItem = target.querySelector('[data-message-index="7"]') !== null
          return {
            target,
            contentRect: new DOMRect(
              0,
              0,
              600,
              target.hasAttribute('data-content')
                ? target.scrollHeight
                : target.getAttribute('role') === 'region'
                  ? 400
                  : isLastItem
                    ? lastItemHeight
                    : 100
            ),
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: []
          }
        })
        callback(entries, observer)
      }
      await Promise.resolve()
    })
  }

  render(<StreamingConversation />)
  await measureAll()
  act(() => runtimeRef!.scrollToBottom('instant'))
  await measureAll()

  const scroller = screen.getByRole('region', { name: 'Messages' })
  expect(scroller.scrollTop).toBe(400)

  const scrollWrites: number[] = []
  const origScrollTo = scroller.scrollTo.bind(scroller)
  Object.defineProperty(scroller, 'scrollTo', {
    configurable: true,
    value: (options: ScrollToOptions) => {
      if (options.top !== undefined) scrollWrites.push(options.top)
      origScrollTo(options)
    }
  })

  // User wheels up immediately after bottom-follow while streaming continues.
  act(() => {
    runtimeRef!.scrollerProps.onWheel(new WheelEvent('wheel', { deltaY: -40 }))
    scroller.scrollTop = 360
  })
  await act(async () => {
    await Promise.resolve()
  })

  lastItemHeight = 260
  await measureAll()

  expect(scrollWrites).toEqual([])
  expect(scroller.scrollTop).toBe(360)
})
