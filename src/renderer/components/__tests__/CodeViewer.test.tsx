// @vitest-environment jsdom
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as htmlToImage from 'html-to-image'
import type { ReactNode, RefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createMessageSearchNodeFilter } from '@renderer/components/chat/messages/list/messageSearchDom'
import { ScrollViewportOwnershipProvider } from '@renderer/components/ScrollViewportOwnershipProvider'
import { findRangesInScope } from '@renderer/utils/contentSearch'

import { captureScrollableAsBlob, captureScrollableAsDataUrl } from '../../utils/image'
import CodeViewer from '../CodeViewer'

vi.mock('html-to-image', () => ({ toCanvas: vi.fn() }))

const captureHighlight = vi.hoisted(() => ({ read: vi.fn(), cleanup: vi.fn() }))
vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({
    isCodeThemeDark: false,
    highlightRange: captureHighlight.read,
    cleanupTokenizers: captureHighlight.cleanup
  })
}))
vi.mock('@renderer/hooks/useCodeHighlight', () => ({
  useCodeHighlight: () => ({ tokens: null, highlightLines, resetHighlight })
}))
const highlightLines = async () => {}
const resetHighlight = () => {}
const originalDescriptors = Object.getOwnPropertyDescriptors(HTMLElement.prototype)
let prefixHeight = 0
let scrollHeight = 1200
let clientWidth = 640
let measuredRowHeight: (element: HTMLElement) => number = () => 21

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  captureHighlight.read.mockReset()
  captureHighlight.cleanup.mockReset()
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setMultiplePreferenceValues({
    'chat.code.show_line_numbers': false,
    'chat.message.font_size': 14
  })
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  prefixHeight = 0
  scrollHeight = 1200
  clientWidth = 640
  measuredRowHeight = () => 21
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: { configurable: true, get: () => clientWidth },
    clientHeight: { configurable: true, get: () => 300 },
    offsetWidth: { configurable: true, get: () => 640 },
    offsetHeight: {
      configurable: true,
      get() {
        return this.hasAttribute('data-index') ? measuredRowHeight(this) : 300
      }
    },
    scrollHeight: { configurable: true, get: () => scrollHeight },
    scrollTo: {
      configurable: true,
      value({ top }: { top: number }) {
        this.scrollTop = top
      }
    }
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const parent = this.closest<HTMLElement>('[data-testid="outer"]')
    const top = this.classList.contains('shiki-list') ? prefixHeight - (parent?.scrollTop ?? 0) : 0
    return { top, bottom: top + 300, left: 0, right: 640, width: 640, height: 300, x: 0, y: top, toJSON() {} }
  })
})
afterEach(async () => {
  cleanup()
  // Drain the virtualizer's scroll-end debounce before jsdom destroys window.
  await act(() => vi.runOnlyPendingTimers())
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const key of ['clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight', 'scrollHeight', 'scrollTo']) {
    const descriptor = originalDescriptors[key]
    if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, key)
  }
})

function stubResizeObserver() {
  const original = globalThis.ResizeObserver
  const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private record: { callback: ResizeObserverCallback; targets: Set<Element> }

      constructor(callback: ResizeObserverCallback) {
        this.record = { callback, targets: new Set() }
        observers.push(this.record)
      }

      observe(target: Element) {
        this.record.targets.add(target)
      }

      unobserve(target: Element) {
        this.record.targets.delete(target)
      }

      disconnect() {
        this.record.targets.clear()
      }
    }
  )
  return { observers, restore: () => vi.stubGlobal('ResizeObserver', original) }
}

function ScrollOwner({
  children,
  scrollContainerRef
}: {
  children?: ReactNode
  scrollContainerRef: RefObject<HTMLDivElement | null>
}) {
  return (
    <ScrollViewportOwnershipProvider scrollContainerRef={scrollContainerRef}>
      <div ref={scrollContainerRef} data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
        {children}
      </div>
    </ScrollViewportOwnershipProvider>
  )
}

// The translated row group and measured heights determine which source line intersects the viewport.
function firstVisibleLine(container: HTMLElement, offset: number) {
  const rows = [...container.querySelectorAll<HTMLElement>('[data-index]')]
  let top = Number(rows[0]?.parentElement?.style.transform.match(/translateY\((.+)px\)/)?.[1])
  for (const row of rows) {
    if (top + row.offsetHeight > offset) return row.querySelector('.line-content')?.textContent
    top += row.offsetHeight
  }
  return null
}

describe('CodeViewer', () => {
  it('allows Chat Find to target the code literal when line numbers are visible', () => {
    const { container, getByText } = render(
      <CodeViewer
        value={'const alpha = true\n  // beta\nconst value = 2'}
        language="javascript"
        options={{ lineNumbers: true }}
        expanded={false}
      />
    )
    expect(getByText('2')).toBeVisible()
    const matches = findRangesInScope(
      container,
      '2',
      { wholeWord: true, caseSensitive: false },
      createMessageSearchNodeFilter()
    )
    expect(matches).toHaveLength(1)
    expect(matches[0].startContainer).toBe(getByText('const value = 2').firstChild)
    expect(matches[0].toString()).toBe('2')
  })

  it('folds JSON objects and arrays independently and copies the original source across a fold', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const value = JSON.stringify(
      { messages: [{ text: 'brackets in a string } ]' }], status: 'visible sibling' },
      null,
      4
    )
    const { getAllByRole, getByRole, getByText, queryByText } = render(
      <CodeViewer value={value} language="JSON" expanded={false} height={300} />
    )

    await waitFor(() => expect(getAllByRole('button', { expanded: true })).toHaveLength(3))
    await user.click(getAllByRole('button', { expanded: true })[2])
    expect(queryByText(/brackets in a string/)).not.toBeInTheDocument()
    await user.click(getByRole('button', { expanded: false }))
    expect(getByText(/brackets in a string/)).toBeInTheDocument()

    await user.click(getAllByRole('button', { expanded: true })[1])
    expect(queryByText(/brackets in a string/)).not.toBeInTheDocument()
    const start = getByText('"messages": [').firstChild!
    const end = getByText(/visible sibling/).firstChild!
    const selection = window.getSelection()!
    fireEvent.pointerDown(start.parentElement!, { button: 0 })
    selection.setBaseAndExtent(start, 0, end, end.textContent!.length)
    fireEvent.pointerUp(end.parentElement!, { button: 0 })
    const writeText = vi.fn()
    const event = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { setData: writeText } })
    fireEvent(start.parentElement!, event)
    expect(writeText).toHaveBeenCalledWith('text/plain', value.split('\n').slice(1, -1).join('\n'))
    selection.removeAllRanges()
  })

  it('shows short code immediately when a continuing scroll returns it to the viewport', () => {
    prefixHeight = 600
    const scrollContainerRef: RefObject<HTMLDivElement | null> = { current: null }
    const { container } = render(
      <ScrollOwner scrollContainerRef={scrollContainerRef}>
        <CodeViewer value="const answer = 42" language="typescript" expanded />
      </ScrollOwner>
    )
    const outer = scrollContainerRef.current!
    outer.scrollTop = 1200
    fireEvent.scroll(outer)
    expect(container.querySelector('.line-content')).toBeNull()

    outer.scrollTop = 600
    fireEvent.scroll(outer)
    expect(container.querySelector('.line-content')?.textContent).toBe('const answer = 42')
  })

  it.each([0, 1650])('observes a fresh managed attachment at offset %i without another scroll event', (offset) => {
    prefixHeight = offset === 0 ? 0 : 600
    const scrollContainerRef: RefObject<HTMLDivElement | null> = { current: null }
    const { container, rerender } = render(<ScrollOwner scrollContainerRef={scrollContainerRef} />)
    const outer = scrollContainerRef.current!
    outer.scrollTop = offset
    rerender(
      <ScrollOwner scrollContainerRef={scrollContainerRef}>
        <CodeViewer
          value={Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n')}
          language="text"
          expanded
          wrapped={false}
        />
      </ScrollOwner>
    )
    expect(outer.scrollTop).toBe(offset)
    expect(firstVisibleLine(container, offset - prefixHeight)).toBe(offset === 0 ? 'line 0' : 'line 50')
    expect(container.querySelector('.line-content')?.textContent).toBe(offset === 0 ? 'line 0' : 'line 30')
    expect(container.querySelectorAll('[data-index]').length).toBeLessThan(80)
  })

  it('observes the outer position on each surviving-instance reattachment, including a cached nonzero local offset', () => {
    prefixHeight = 600
    const scrollContainerRef: RefObject<HTMLDivElement | null> = { current: null }
    const value = Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n')
    const viewer = (expanded: boolean) => (
      <ScrollOwner scrollContainerRef={scrollContainerRef}>
        <CodeViewer value={value} language="text" expanded={expanded} wrapped={false} height={300} />
      </ScrollOwner>
    )
    const { container, rerender } = render(viewer(false))
    const outer = scrollContainerRef.current!
    const local = container.querySelector<HTMLElement>('.shiki-scroller')!
    local.scrollTop = 2
    fireEvent.scroll(local)
    outer.scrollTop = 1650
    rerender(viewer(true))
    expect(outer.scrollTop).toBe(1650)
    expect(firstVisibleLine(container, 1050)).toBe('line 50')

    rerender(viewer(false))
    local.scrollTop = 210
    fireEvent.scroll(local)
    expect(firstVisibleLine(container, 210)).toBe('line 10')
    outer.scrollTop = 2070
    rerender(viewer(true))
    expect(outer.scrollTop).toBe(2070)
    expect(firstVisibleLine(container, 1470)).toBe('line 70')
    expect(container.querySelector('.line-content')?.textContent).toBe('line 50')
  })

  it('observes a new parent element without transferring the previous parent offset', () => {
    const scrollContainerRef: RefObject<HTMLDivElement | null> = { current: null }
    const firstRef: RefObject<HTMLDivElement | null> = { current: null }
    const secondRef: RefObject<HTMLDivElement | null> = { current: null }
    const value = Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n')
    const viewer = (expanded: boolean, nested: boolean) => (
      <ScrollViewportOwnershipProvider scrollContainerRef={scrollContainerRef}>
        <div ref={firstRef} data-testid={nested ? undefined : 'outer'} style={{ overflowY: 'auto', height: 300 }}>
          <div
            ref={secondRef}
            data-testid={nested ? 'outer' : undefined}
            style={{ overflowY: nested ? 'auto' : 'visible' }}>
            <CodeViewer value={value} language="text" expanded={expanded} wrapped={false} height={300} />
          </div>
        </div>
      </ScrollViewportOwnershipProvider>
    )
    const { container, rerender } = render(viewer(false, false))
    scrollContainerRef.current = firstRef.current
    firstRef.current!.scrollTop = 1050
    rerender(viewer(true, false))
    expect(firstRef.current!.scrollTop).toBe(1050)
    expect(firstVisibleLine(container, 1050)).toBe('line 50')

    rerender(viewer(false, true))
    const local = container.querySelector<HTMLElement>('.shiki-scroller')!
    local.scrollTop = 210
    fireEvent.scroll(local)
    scrollContainerRef.current = secondRef.current
    secondRef.current!.scrollTop = 1470
    rerender(viewer(true, true))
    expect(secondRef.current!.scrollTop).toBe(1470)
    expect(firstRef.current!.scrollTop).toBe(1050)
    expect(firstVisibleLine(container, 1470)).toBe('line 70')
  })

  it('does not reveal an offscreen block when expanding', () => {
    prefixHeight = 5000
    const scrollContainerRef: RefObject<HTMLDivElement | null> = { current: null }
    const value = Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n')
    const viewer = (expanded: boolean) => (
      <ScrollOwner scrollContainerRef={scrollContainerRef}>
        <CodeViewer value={value} language="text" expanded={expanded} wrapped={false} height={300} />
      </ScrollOwner>
    )
    const { container, rerender } = render(viewer(false))
    const local = container.querySelector<HTMLElement>('.shiki-scroller')!
    local.scrollTop = 210
    fireEvent.scroll(local)
    scrollContainerRef.current!.scrollTop = 630
    rerender(viewer(true))
    expect(scrollContainerRef.current!.scrollTop).toBe(630)
    expect(container.querySelectorAll('[data-index]')).toHaveLength(0)
    expect(container.querySelector<HTMLElement>('.shiki-list')!.style.height).toBe('2520px')
  })

  it('updates managed code geometry on width remeasurement without compensating the outer position', () => {
    const { observers, restore } = stubResizeObserver()
    const scrollContainerRef: RefObject<HTMLDivElement | null> = { current: null }
    try {
      const { container } = render(
        <ScrollOwner scrollContainerRef={scrollContainerRef}>
          <CodeViewer
            value={Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n')}
            language="text"
            expanded
            wrapped
          />
        </ScrollOwner>
      )
      const outer = scrollContainerRef.current!
      outer.scrollTop = 1050
      fireEvent.scroll(outer)
      expect(firstVisibleLine(container, 1050)).toBe('line 50')
      const probe = container.querySelector('[data-width-probe]')!
      const list = container.querySelector<HTMLElement>('.shiki-list')!
      expect(list.style.height).toBe('2520px')
      expect(container.querySelector('[data-index="40"]')).not.toBeNull()
      measuredRowHeight = (element) => (element.dataset.index === '40' ? 63 : 21)
      clientWidth = 610
      act(() => {
        for (const observer of observers.filter((observer) => observer.targets.has(probe))) {
          observer.callback([], {} as ResizeObserver)
        }
        expect(list.style.height).toBe('2562px')
      })
      expect(outer.scrollTop).toBe(1050)
      expect(firstVisibleLine(container, 1050)).toBe('line 48')
      expect(list.style.height).toBe('2562px')
    } finally {
      restore()
    }
  })

  it('retains local resize compensation for a nested scroller under an ownership provider', () => {
    const { observers, restore } = stubResizeObserver()
    const scrollContainerRef: RefObject<HTMLDivElement | null> = { current: null }
    try {
      const { container, getByTestId } = render(
        <ScrollViewportOwnershipProvider scrollContainerRef={scrollContainerRef}>
          <div ref={scrollContainerRef} style={{ overflowY: 'auto', height: 300 }}>
            <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
              <CodeViewer
                value={Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n')}
                language="text"
                expanded
                wrapped
              />
            </div>
          </div>
        </ScrollViewportOwnershipProvider>
      )
      const outer = scrollContainerRef.current!
      outer.scrollTop = 999
      const local = getByTestId('outer')
      local.scrollTop = 1050
      fireEvent.scroll(local)
      expect(firstVisibleLine(container, 1050)).toBe('line 50')
      const probe = container.querySelector('[data-width-probe]')!
      measuredRowHeight = (element) => (element.dataset.index === '40' ? 63 : 21)
      clientWidth = 610
      act(() => {
        for (const observer of observers.filter((observer) => observer.targets.has(probe))) {
          observer.callback([], {} as ResizeObserver)
        }
      })
      expect(local.scrollTop).toBe(1092)
      expect(firstVisibleLine(container, local.scrollTop)).toBe('line 50')
      expect(container.querySelector<HTMLElement>('.shiki-list')!.style.height).toBe('2562px')
      expect(outer.scrollTop).toBe(999)
    } finally {
      restore()
    }
  })

  it.each(['data-url', 'blob', 'failure', 'offscreen-highlighted'] as const)(
    'captures every source line and restores virtualization after %s',
    async (mode) => {
      const lines = [...Array.from({ length: 120 }, (_, index) => `line ${index}  `), '']
      lines[119] = 'final line 🍒  '
      const highlighted = mode === 'offscreen-highlighted'
      if (highlighted) prefixHeight = 5000
      captureHighlight.read.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return { start: 0, lines: lines.map((content) => [{ content, offset: 0, className: 'code-syntax-keyword' }]) }
      })
      const { container } = render(
        <CodeViewer value={lines.join('\n')} language="text" expanded options={{ highlight: highlighted }} />
      )
      expect(container.querySelectorAll('.line-content').length).toBeLessThan(lines.length)
      vi.mocked(htmlToImage.toCanvas).mockImplementation(async (root) => {
        expect([...root.querySelectorAll('.line-content')].map((line) => line.textContent)).toEqual(lines)
        if (highlighted)
          expect(root.querySelector('[data-index="119"] .line-content span')).toHaveClass('code-syntax-keyword')
        if (mode === 'failure') throw new Error('rasterization failed')
        return Object.assign(document.createElement('canvas'), { toDataURL: () => 'data:image/png;base64,dGVzdA==' })
      })
      const result =
        mode === 'blob'
          ? captureScrollableAsBlob({ current: container }, (blob) => {
              expect(blob?.type).toBe('image/png')
              expect(blob?.size).toBe(4)
            })
          : captureScrollableAsDataUrl({ current: container })
      if (mode === 'failure') {
        await waitFor(() => expect(result).rejects.toThrow('rasterization failed'))
      } else {
        await waitFor(() =>
          expect(result).resolves.toBe(mode === 'blob' ? undefined : 'data:image/png;base64,dGVzdA==')
        )
      }
      expect(container.querySelectorAll('.line-content').length).toBeLessThan(lines.length)
    }
  )

  it('restores prepared viewers when another viewer cannot prepare its capture', async () => {
    const value = Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n')
    captureHighlight.read.mockRejectedValueOnce(new Error('preparation failed'))
    const { container } = render(
      <>
        <CodeViewer value={value} language="text" expanded options={{ highlight: false }} />
        <CodeViewer value={value} language="text" expanded />
      </>
    )
    const result = captureScrollableAsDataUrl({ current: container })
    await waitFor(() => expect(result).rejects.toThrow('preparation failed'))
    for (const viewer of container.querySelectorAll('.code-viewer')) {
      expect(viewer.querySelectorAll('.line-content').length).toBeLessThan(120)
      expect(viewer.querySelector('[data-index="119"]')).toBeNull()
    }
  })

  it('keeps expanded documents virtualized and scrolls using the outer viewport and list offset', async () => {
    prefixHeight = 600
    const lines = Array.from({ length: 10000 }, (_, index) => `line ${index}`)
    const { container, getByTestId } = render(
      <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
        <div style={{ height: prefixHeight }} />
        <CodeViewer value={lines.join('\n')} language="text" expanded wrapped={false} />
      </div>
    )
    const outer = getByTestId('outer')
    expect(container.querySelectorAll('[data-index]')).toHaveLength(0)
    outer.scrollTop = prefixHeight
    fireEvent.scroll(outer)
    await waitFor(() => expect(container.querySelector('.line-content')?.textContent).toBe('line 0'))
    expect(container.querySelectorAll('[data-index]').length).toBeLessThan(80)
    outer.scrollTop = prefixHeight + 10000 * 21 - 300
    fireEvent.scroll(outer)
    await waitFor(() => expect(container.querySelector('[data-index="9999"]')?.textContent).toBe('line 9999'))
    expect(container.querySelectorAll('[data-index]').length).toBeLessThan(80)
    const first = container.querySelector<HTMLElement>('[data-index]')!
    expect(first.parentElement?.style.transform).toBe(`translateY(${Number(first.dataset.index) * 21}px)`)
  })

  it('scrolls visible rows without remeasuring the document origin', async () => {
    const lines = Array.from({ length: 1000 }, (_, index) => `line ${index}`)
    const { container, getByTestId } = render(
      <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
        <CodeViewer value={lines.join('\n')} language="text" expanded wrapped={false} />
      </div>
    )
    await act(async () => {})
    const list = container.querySelector<HTMLElement>('.shiki-list')!
    const measureBounds = vi.mocked(HTMLElement.prototype.getBoundingClientRect)
    measureBounds.mockClear()
    const outer = getByTestId('outer')
    outer.scrollTop = 100 * 21
    fireEvent.scroll(outer)
    await waitFor(() => expect(container.querySelector('[data-index="100"]')).toHaveTextContent('line 100'))
    expect(container.querySelector('[data-index="0"]')).toBeNull()
    // Ordinary scrolling must not force a layout read of the unchanged document origin.
    expect(measureBounds.mock.contexts).not.toContain(list)
  })

  it('updates visible rows when a preceding sibling resizes inside a fixed-height parent', async () => {
    const { observers, restore } = stubResizeObserver()
    try {
      prefixHeight = 600
      const { container, getByTestId } = render(
        <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
          <div style={{ height: 1000 }}>
            <div data-testid="prefix" />
            <CodeViewer value="first line\nlast line" language="text" expanded wrapped={false} />
          </div>
        </div>
      )
      expect(container.querySelector('.line-content')).toBeNull()
      const prefix = getByTestId('prefix')
      prefixHeight = 0
      act(() => {
        for (const { callback, targets } of observers) {
          if (targets.has(prefix)) callback([], {} as ResizeObserver)
        }
      })
      await waitFor(() => expect(container.querySelector('.line-content')).toHaveTextContent('first line'))
      expect(getByTestId('outer').scrollTop).toBe(0)
    } finally {
      restore()
    }
  })

  it('updates visible rows after ancestor repositioning and sibling insertion or removal without scrolling', async () => {
    prefixHeight = 600
    const { container, getByTestId } = render(
      <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
        <div data-testid="item" style={{ position: 'absolute', top: 600 }}>
          <CodeViewer value="first line\nlast line" language="text" expanded wrapped={false} />
        </div>
      </div>
    )
    expect(container.querySelector('.line-content')).toBeNull()
    prefixHeight = 0
    getByTestId('item').style.top = '0px'
    await waitFor(() => expect(container.querySelector('.line-content')).toHaveTextContent('first line'))
    const prefix = document.createElement('div')
    prefixHeight = 600
    getByTestId('item').prepend(prefix)
    await waitFor(() => expect(container.querySelector('.line-content')).toBeNull())
    prefixHeight = 0
    prefix.remove()
    await waitFor(() => expect(container.querySelector('.line-content')).toHaveTextContent('first line'))
    expect(getByTestId('outer').scrollTop).toBe(0)
  })

  it('preserves trailing whitespace and blank lines with highlighting disabled', () => {
    const { container } = render(
      <CodeViewer
        value={'hello  \n\t🍒\n'}
        language="text"
        expanded={false}
        height={300}
        options={{ highlight: false }}
      />
    )
    const lines = [...container.querySelectorAll('.line-content')]
    expect(lines).toHaveLength(3)
    expect(lines[0].textContent).toBe('hello  ')
    expect(lines[1].textContent).toBe('\t🍒')
    expect(lines[0].querySelector('span')).not.toHaveStyle({ opacity: '0.35' })
  })

  it('copies complete line contents when selection endpoints are elements', () => {
    const { container } = render(
      <CodeViewer value={'const first = "🍒"\nconst last = 42'} language="text" expanded={false} height={300} />
    )
    const lines = container.querySelectorAll('.line-content')
    const range = document.createRange()
    range.setStart(lines[0], 0)
    range.setEnd(lines[1], lines[1].childNodes.length)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    let copied = ''
    const event = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: {
        setData(type: string, value: string) {
          if (type === 'text/plain') copied = value
        }
      }
    })
    lines[0].dispatchEvent(event)
    selection.removeAllRanges()
    expect(copied).toBe('const first = "🍒"\nconst last = 42')
    expect(event.defaultPrevented).toBe(true)
  })

  it('copies a new selection immediately after saving a different range on scroll', () => {
    const { container, getByText } = render(
      <div style={{ overflowY: 'auto', height: 300 }}>
        <CodeViewer value={'line 1\nline 2\nline 3'} language="text" expanded />
      </div>
    )
    const selection = window.getSelection()!
    const select = (text: string) => {
      const range = document.createRange()
      range.selectNodeContents(getByText(text))
      selection.removeAllRanges()
      selection.addRange(range)
    }
    select('line 3')
    fireEvent.scroll(container.querySelector('.shiki-scroller')!)
    select('line 2')
    let copied = ''
    const event = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: {
        setData: (_type: string, value: string) => {
          copied = value
        }
      }
    })
    getByText('line 2').dispatchEvent(event)
    selection.removeAllRanges()
    expect(copied).toBe('line 2')
  })

  it('retains the source range when virtualization removes a selection endpoint', async () => {
    const lines = Array.from({ length: 100 }, (_, index) => `line ${index}`)
    const { container, getByText, queryByText } = render(
      <CodeViewer value={lines.join('\n')} language="text" expanded={false} wrapped={false} height={300} />
    )
    const range = document.createRange()
    range.setStart(getByText('line 2').firstChild!, 0)
    range.setEnd(getByText('line 30').firstChild!, 7)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const scroller = container.querySelector<HTMLElement>('.shiki-scroller')!
    scroller.scrollTop = 900
    fireEvent.scroll(scroller)
    await waitFor(() => expect(queryByText('line 2')).toBeNull())
    let copied = ''
    const event = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: {
        setData: (_type: string, value: string) => {
          copied = value
        }
      }
    })
    scroller.dispatchEvent(event)
    selection.removeAllRanges()
    expect(copied).toBe(lines.slice(2, 31).join('\n'))
  })

  it('copies the logical range after both endpoints unmount, until the user starts another selection', async () => {
    const lines = Array.from({ length: 10_000 }, (_, index) => `line ${index}`)
    const { getByText, queryByText, getByTestId } = render(
      <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
        <CodeViewer value={lines.join('\n')} language="text" expanded wrapped={false} />
      </div>
    )
    const range = document.createRange()
    range.setStart(getByText('line 2').firstChild!, 0)
    range.setEnd(getByText('line 10').firstChild!, 7)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const outer = getByTestId('outer')
    outer.scrollTop = 3000
    fireEvent.scroll(outer)
    await waitFor(() => expect(queryByText('line 10')).toBeNull())
    expect(queryByText('line 2')).toBeNull()
    expect(selection.isCollapsed).toBe(true)
    fireEvent(document, new Event('selectionchange'))
    await act(() => vi.advanceTimersByTimeAsync(120))
    const copy = () => {
      let copied = ''
      const event = new Event('copy', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', {
        value: {
          setData: (_type: string, value: string) => {
            copied = value
          }
        }
      })
      document.body.dispatchEvent(event)
      return { copied, prevented: event.defaultPrevented }
    }
    expect(copy()).toEqual({ copied: lines.slice(2, 11).join('\n'), prevented: true })
    fireEvent.pointerDown(outer)
    expect(copy()).toEqual({ copied: '', prevented: false })
    selection.removeAllRanges()
  })

  it.each(['forward', 'backward'] as const)(
    'copies the original anchor through a held %s drag and allows immediate reselection',
    async (direction) => {
      const lines = Array.from({ length: 1000 }, (_, index) => `line ${index}`)
      const { getByText, queryByText, getByTestId } = render(
        <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
          <CodeViewer value={lines.join('\n')} language="text" expanded wrapped={false} />
        </div>
      )
      const outer = getByTestId('outer')
      const selection = window.getSelection()!
      const forward = direction === 'forward'
      if (!forward) {
        outer.scrollTop = 3000
        fireEvent.scroll(outer)
        await waitFor(() => expect(getByText('line 145')).toBeInTheDocument())
      }
      const anchorLine = forward ? 2 : 145
      const anchor = getByText(lines[anchorLine]).firstChild!
      fireEvent(getByText(lines[anchorLine]), new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      selection.setBaseAndExtent(anchor, 1, anchor, 1)
      fireEvent(document, new Event('selectionchange'))
      const initialFocus = getByText(lines[forward ? 10 : 140]).firstChild!
      selection.setBaseAndExtent(anchor, 1, initialFocus, 3)
      fireEvent(document, new Event('selectionchange'))
      outer.scrollTop = forward ? 3000 : 0
      fireEvent.scroll(outer)
      await waitFor(() => expect(queryByText(lines[anchorLine])).toBeNull())
      const focusLine = forward ? 150 : 5
      // Chromium reanchors to a mounted row when the original anchor is evicted.
      selection.setBaseAndExtent(
        getByText(lines[forward ? 125 : 30]).firstChild!,
        0,
        getByText(lines[focusLine]).firstChild!,
        3
      )
      fireEvent(document, new Event('selectionchange'))
      fireEvent(document, new MouseEvent('pointerup', { bubbles: true, button: 0 }))
      const copy = () => {
        let text = ''
        const event = new Event('copy', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'clipboardData', {
          value: {
            setData: (_type: string, value: string) => {
              text = value
            }
          }
        })
        document.body.dispatchEvent(event)
        return text
      }
      const expected = forward
        ? [lines[2].slice(1), ...lines.slice(3, 150), lines[150].slice(0, 3)]
        : [lines[5].slice(3), ...lines.slice(6, 145), lines[145].slice(0, 1)]
      expect(copy()).toBe(expected.join('\n'))
      const fresh = getByText(lines[focusLine])
      fireEvent(fresh, new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      selection.setBaseAndExtent(fresh.firstChild!, 1, fresh.firstChild!, 4)
      fireEvent(document, new MouseEvent('pointerup', { bubbles: true, button: 0 }))
      expect(copy()).toBe(lines[focusLine].slice(1, 4))
      selection.removeAllRanges()
    }
  )

  it.each(['unchanged', 'changed-with-event', 'changed-before-copy', 'collapsed-before-copy'] as const)(
    'reconciles a secondary click after anchor eviction when the native range is %s',
    async (scenario) => {
      const lines = Array.from({ length: 1000 }, (_, index) => `line ${index}`)
      const { getByText, queryByText, getByTestId } = render(
        <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
          <CodeViewer value={lines.join('\n')} language="text" expanded wrapped={false} />
        </div>
      )
      const selection = window.getSelection()!
      const anchor = getByText('line 2')
      fireEvent(anchor, new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      selection.setBaseAndExtent(anchor.firstChild!, 0, getByText('line 30').firstChild!, 7)
      fireEvent(document, new Event('selectionchange'))
      fireEvent(document, new MouseEvent('pointerup', { bubbles: true, button: 0 }))
      const outer = getByTestId('outer')
      outer.scrollTop = 600
      fireEvent.scroll(outer)
      await waitFor(() => expect(queryByText('line 2')).toBeNull())
      // Chromium retains a shortened native range while the complete source range is saved.
      selection.setBaseAndExtent(getByText('line 10').firstChild!, 0, getByText('line 30').firstChild!, 7)
      const target = getByText('line 25')
      fireEvent(target, new MouseEvent('pointerdown', { bubbles: true, button: 2 }))
      if (scenario === 'unchanged') {
        fireEvent(target, new MouseEvent('pointerup', { bubbles: true, button: 2 }))
      } else {
        selection.setBaseAndExtent(target.firstChild!, 1, target.firstChild!, 4)
        if (scenario === 'collapsed-before-copy') selection.collapse(target.firstChild, 1)
        if (scenario === 'changed-with-event') fireEvent(document, new Event('selectionchange'))
      }
      let copied = ''
      const event = new Event('copy', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', {
        value: {
          setData: (_type: string, value: string) => {
            copied = value
          }
        }
      })
      document.body.dispatchEvent(event)
      expect(copied).toBe(
        scenario === 'unchanged' ? lines.slice(2, 31).join('\n') : scenario === 'collapsed-before-copy' ? '' : 'ine'
      )
      expect(event.defaultPrevented).toBe(scenario !== 'collapsed-before-copy')
      selection.removeAllRanges()
    }
  )

  it('does not copy an obsolete range after dragging back to the original anchor', () => {
    const { getByText } = render(<CodeViewer value={'first line\nsecond line'} language="text" />)
    const anchor = getByText('first line').firstChild!
    const focus = getByText('second line').firstChild!
    const selection = window.getSelection()!
    fireEvent(getByText('first line'), new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    selection.setBaseAndExtent(anchor, 2, focus, 3)
    fireEvent(document, new Event('selectionchange'))
    selection.setBaseAndExtent(anchor, 2, anchor, 2)
    fireEvent(document, new Event('selectionchange'))
    fireEvent(document, new MouseEvent('pointerup', { bubbles: true, button: 0 }))
    const event = new Event('copy', { bubbles: true, cancelable: true })
    document.body.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    selection.removeAllRanges()
  })

  it('keeps a growing collapsed viewer pinned until the user scrolls away', () => {
    const props = { language: 'text', expanded: false, height: 300, autoScrollToBottom: true } as const
    const { container, rerender } = render(<CodeViewer {...props} value="first" />)
    const scroller = container.querySelector<HTMLElement>('.shiki-scroller')!
    expect(scroller.scrollTop).toBe(1200)
    scrollHeight = 1400
    rerender(<CodeViewer {...props} value={'first\nsecond'} />)
    expect(scroller.scrollTop).toBe(1400)
    scroller.scrollTop = 100
    fireEvent.scroll(scroller)
    scrollHeight = 1600
    rerender(<CodeViewer {...props} value={'first\nsecond\nthird'} />)
    expect(scroller.scrollTop).toBe(100)
  })

  it('recalculates the document height when line wrapping is toggled', () => {
    const value = Array.from({ length: 100 }, () => 'x'.repeat(100)).join('\n')
    const props = { language: 'text', expanded: false, height: 300, value } as const
    measuredRowHeight = () => 42
    const { container, rerender } = render(<CodeViewer {...props} wrapped />)
    const list = container.querySelector<HTMLElement>('.shiki-list')!
    expect(list.style.height).toBe('4200px')
    measuredRowHeight = () => 21
    rerender(<CodeViewer {...props} wrapped={false} />)
    expect(list.style.height).toBe('2100px')
    measuredRowHeight = () => 42
    rerender(<CodeViewer {...props} wrapped />)
    expect(list.style.height).toBe('4200px')
  })

  it('uses measured wrapped heights after streaming changes a row', () => {
    const streamedLine = 'y'.repeat(200)
    measuredRowHeight = (element) => (element.textContent === streamedLine ? 105 : 42)
    const lines = Array.from({ length: 100 }, () => 'x'.repeat(100))
    const props = { language: 'text', expanded: false, height: 300, wrapped: true } as const
    const { container, rerender } = render(<CodeViewer {...props} value={lines.join('\n')} />)
    const list = container.querySelector<HTMLElement>('.shiki-list')!
    expect(list.style.height).toBe('4200px')
    rerender(<CodeViewer {...props} value={[streamedLine, ...lines.slice(1)].join('\n')} />)
    expect(list.style.height).toBe('4263px')
    const scroller = container.querySelector<HTMLElement>('.shiki-scroller')!
    scroller.scrollTop = 2000
    fireEvent.scroll(scroller)
    const first = container.querySelector<HTMLElement>('[data-index]')!
    const index = Number(first.dataset.index)
    expect(index).toBeGreaterThan(0)
    expect(first.parentElement?.style.transform).toBe(`translateY(${105 + (index - 1) * 42}px)`)
  })

  it('keeps mounted rows measured when the scroller width changes', () => {
    const { observers, restore } = stubResizeObserver()

    // Two visual lines as far as layout is concerned, one estimated line at either width.
    const wrappedLine = 'x'.repeat(70)
    measuredRowHeight = (element) => (element.textContent === wrappedLine ? 42 : 21)
    try {
      const { container } = render(
        <CodeViewer
          value={[wrappedLine, 'second', 'third'].join('\n')}
          language="text"
          expanded={false}
          height={300}
          wrapped
        />
      )
      const probe = container.querySelector<HTMLElement>('[data-width-probe]')!
      const list = container.querySelector<HTMLElement>('.shiki-list')!
      expect(list.style.height).toBe('84px')

      // Only the probe observer: triggering row observers would re-measure the rows for us.
      const widthObservers = observers.filter((observer) => observer.targets.has(probe))
      expect(widthObservers.length).toBeGreaterThan(0)

      // The height must be synced inside the callback, before React commits.
      measuredRowHeight = (element) => (element.textContent === wrappedLine ? 63 : 21)
      clientWidth = 610
      act(() => {
        for (const observer of widthObservers) observer.callback([], {} as ResizeObserver)
        expect(list.style.height).toBe('105px')
      })
      expect(list.style.height).toBe('105px')

      measuredRowHeight = (element) => (element.textContent === wrappedLine ? 42 : 21)
      clientWidth = 640
      act(() => {
        for (const observer of widthObservers) observer.callback([], {} as ResizeObserver)
        expect(list.style.height).toBe('84px')
      })
      expect(list.style.height).toBe('84px')
    } finally {
      restore()
      clientWidth = 640
    }
  })

  it('keeps a scrolled viewer anchored while remeasuring on width changes', () => {
    const { observers, restore } = stubResizeObserver()

    // 30 short lines: every row measures 63px but estimates a single 21px line at both widths.
    measuredRowHeight = () => 63
    try {
      const { container } = render(
        <CodeViewer
          value={Array.from({ length: 30 }, () => 'x'.repeat(10)).join('\n')}
          language="text"
          expanded={false}
          height={300}
          wrapped
        />
      )
      const scroller = container.querySelector<HTMLElement>('.shiki-scroller')!
      const probe = container.querySelector<HTMLElement>('[data-width-probe]')!
      const list = container.querySelector<HTMLElement>('.shiki-list')!
      scroller.scrollTop = 450
      fireEvent.scroll(scroller)

      const widthObservers = observers.filter((observer) => observer.targets.has(probe))
      expect(widthObservers.length).toBeGreaterThan(0)
      clientWidth = 610
      act(() => {
        for (const observer of widthObservers) observer.callback([], {} as ResizeObserver)
        expect(list.style.height).toBe('1890px')
      })
      expect(scroller.scrollTop).toBe(450)
      expect(list.style.height).toBe('1890px')
    } finally {
      restore()
      clientWidth = 640
    }
  })

  it('selects a closer overflow-auto container inside an outer scroll-area-viewport and skips horizontal-only viewports', async () => {
    const lines = Array.from({ length: 200 }, (_, index) => `line ${index}`)
    const { getByTestId, getByText } = render(
      <div data-slot="scroll-area-viewport" style={{ overflowY: 'auto', height: 600 }}>
        <div data-testid="outer" style={{ overflowY: 'auto', height: 300 }}>
          <div data-slot="scroll-area-viewport" style={{ overflowX: 'scroll', overflowY: 'hidden' }}>
            <CodeViewer value={lines.join('\n')} language="text" expanded wrapped={false} />
          </div>
        </div>
      </div>
    )

    const innerScroller = getByTestId('outer')
    innerScroller.scrollTop = 1050
    fireEvent.scroll(innerScroller)

    await waitFor(() => expect(getByText('line 50')).toBeInTheDocument())
  })
})
