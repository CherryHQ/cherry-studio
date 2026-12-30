import { act, cleanup, render } from '@testing-library/react'
import { Profiler } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { chat, sourceCode, translation, writing } from '../settings'
import { StreamFollow } from '../StreamFollow'
import { StreamText } from '../StreamText'
import { StreamWait } from '../StreamWait'

const resizeObserver = ResizeObserver

function mockHighlights() {
  const highlights = new Map()
  vi.stubGlobal('CSS', { ...CSS, highlights })
  vi.stubGlobal('Highlight', class {})
  vi.stubGlobal('matchMedia', () => new EventTarget())
  return highlights
}

describe('stream presentation', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows only a delayed text status until the first reply appears', async () => {
    vi.useFakeTimers()
    const view = render(<StreamText live wait markdown source="" />)
    await act(async () => vi.advanceTimersByTimeAsync(299))
    expect(view.queryByRole('status')).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(1))
    const status = view.getByRole('status')
    expect(status.textContent).toBeTruthy()
    expect(status.querySelector('canvas')).toBeNull()
    view.rerender(<StreamText live wait markdown source="Hi " />)
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(view.queryByRole('status')).toBeNull()
    expect(view.getByText('Hi')).toBeVisible()
  })

  it.each(['', '   '])(
    'falls back to the default waiting text when StreamWait receives blank label %j',
    async (label) => {
      vi.useFakeTimers()
      const view = render(<StreamWait label={label} />)
      await act(async () => vi.advanceTimersByTimeAsync(299))
      expect(view.queryByRole('status')).toBeNull()
      await act(async () => vi.advanceTimersByTimeAsync(1))
      const status = view.getByRole('status')
      expect(status.textContent?.trim()).toBeTruthy()
    }
  )

  it('reveals short Markdown replies progressively and stops painting after the last word', async () => {
    vi.useFakeTimers()
    const highlights = mockHighlights()
    const source = '我们先看一个例子，算一下购物车的总价。'
    const view = render(
      <StreamText live markdown source={source}>
        {(text) => <p>{text}</p>}
      </StreamText>
    )
    await act(async () => vi.advanceTimersByTimeAsync(200))
    const prefix = view.container.textContent ?? ''
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(source.length)
    expect(source.startsWith(prefix)).toBe(true)
    expect(highlights.size).toBeGreaterThan(0)
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(view.container).toHaveTextContent(source)
    await act(async () => vi.advanceTimersByTimeAsync(500))
    expect(highlights.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('advances and drains Markdown when animation frames are suspended', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', () => 1)
    const source = '持续更新的消息正文。'.repeat(10)
    const view = render(<StreamText live markdown source={source} />)
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(view.container.textContent?.length).toBeGreaterThan(0)
    expect(view.container.textContent?.length).toBeLessThan(source.length)
    view.rerender(<StreamText live={false} markdown source={source} />)
    await act(async () => vi.advanceTimersByTimeAsync(900))
    expect(view.container).toHaveTextContent(source)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels a pending Markdown update on unmount', () => {
    vi.useFakeTimers()
    const view = render(<StreamText live markdown source="still streaming " />)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('paces large Markdown bursts independently of the display refresh rate', async () => {
    vi.useFakeTimers()
    const source = '流式正文'.repeat(80)
    const children = vi.fn((text: string) => <p>{text}</p>)
    const view = render(
      <StreamText live markdown source={source}>
        {children}
      </StreamText>
    )
    for (let frame = 0; frame < 12; frame++) await act(async () => vi.advanceTimersByTimeAsync(16))
    const updates = new Set(children.mock.calls.map(([text]) => text).filter(Boolean))
    expect(updates.size).toBeGreaterThan(0)
    expect(updates.size).toBeLessThanOrEqual(Math.floor((12 * 16) / 25))
    view.rerender(
      <StreamText live={false} markdown source={source}>
        {children}
      </StreamText>
    )
    await act(async () => vi.advanceTimersByTimeAsync(1500))
    expect(view.container).toHaveTextContent(source)
  })

  it.each([chat, writing])('keeps $effect styles stable as mixed text and code advance', async (settings) => {
    vi.useFakeTimers()
    const highlights = mockHighlights()
    const before = document.head.innerHTML
    const view = render(
      <StreamText live paced source="Red Blue code" settings={settings}>
        {() => (
          <p>
            <span style={{ color: 'red' }}>Red</span> <span style={{ color: 'blue' }}>Blue</span> <code>code</code>
          </p>
        )}
      </StreamText>
    )
    const styles = document.head.innerHTML
    const first = [...highlights.keys()]
    expect(first.length).toBeGreaterThanOrEqual(3)
    await act(async () => vi.advanceTimersByTimeAsync(96))
    expect([...highlights.keys()]).not.toEqual(first)
    expect(document.head.innerHTML).toBe(styles)
    await act(async () => vi.advanceTimersByTimeAsync(120))
    expect(highlights.size).toBeGreaterThan(0)
    expect(document.head.innerHTML).toBe(styles)
    view.unmount()
    expect(document.head.innerHTML).toBe(before)
    expect(highlights.size).toBe(0)
  })

  it('settles the soft edge on a stalled live answer and stops requesting frames', () => {
    vi.useFakeTimers()
    const highlights = mockHighlights()
    const view = render(<StreamText live paced settings={writing} source="A complete phrase." />)
    expect(highlights.size).toBeGreaterThan(0)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(highlights.size).toBe(0)
    expect(view.container).toHaveTextContent('A complete phrase.')
    expect(view.container.querySelector('[aria-busy=true]')).not.toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not render a queued prefix again before the first frame', () => {
    vi.useFakeTimers()
    const commit = vi.fn()
    const stream = (source: string) => (
      <Profiler id="stream" onRender={commit}>
        <StreamText live markdown source={source} />
      </Profiler>
    )
    const view = render(stream(''))
    commit.mockClear()
    view.rerender(stream('Next '))
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('fades the original technical text in place without measuring individual glyphs', async () => {
    vi.useFakeTimers()
    const highlights = mockHighlights()
    const measure = vi.fn(() => new DOMRect(10, 10, 8, 16))
    vi.stubGlobal(
      'Range',
      class extends Range {
        override getBoundingClientRect() {
          return measure()
        }
      }
    )
    const source = '读取 index.ts 👩‍💻'
    const view = render(<StreamText live paced settings={{ ...sourceCode }} source={source} />)
    expect(view.container).toHaveTextContent(source)
    expect(highlights.size).toBeGreaterThan(0)
    expect(document.body.querySelector('canvas')).toBeNull()
    const before = document.head.innerHTML
    await act(async () => vi.advanceTimersByTimeAsync(64))
    expect(document.head.innerHTML).toBe(before)
    await act(async () => vi.advanceTimersByTimeAsync(136))
    expect(measure).not.toHaveBeenCalled()
    expect(highlights.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('guards an automatic scroll so synchronized panes ignore it', () => {
    vi.useFakeTimers()
    vi.stubGlobal('ResizeObserver', resizeObserver)
    const viewport = document.createElement('div')
    Object.defineProperties(viewport, { clientHeight: { value: 100 }, scrollHeight: { value: 350 } })
    const guard = { current: false }
    render(<StreamFollow viewport={{ current: viewport }} scrollGuard={guard} />)
    expect(viewport.scrollTop).toBe(250)
    expect(guard.current).toBe(true)
    act(() => {
      vi.advanceTimersByTime(32)
    })
    expect(guard.current).toBe(false)
  })

  it('coalesces streamed follow mutations into one frame', async () => {
    vi.stubGlobal('ResizeObserver', resizeObserver)
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame
    const originalCancelAnimationFrame = globalThis.cancelAnimationFrame
    let frameId = 0
    const frames = new Map<number, FrameRequestCallback>()
    globalThis.requestAnimationFrame = (callback) => {
      const id = ++frameId
      frames.set(id, callback)
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      frames.delete(id)
    }
    try {
      const viewport = document.createElement('div')
      let scrollTopValue = 0
      let scrollHeightValue = 350
      let writes = 0
      let reads = 0
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 })
      Object.defineProperty(viewport, 'scrollHeight', {
        configurable: true,
        get: () => {
          reads++
          return scrollHeightValue
        }
      })
      Object.defineProperty(viewport, 'scrollTop', {
        configurable: true,
        get: () => scrollTopValue,
        set: (value: number) => {
          writes++
          scrollTopValue = value
        }
      })
      render(<StreamFollow viewport={{ current: viewport }} />)
      expect(viewport.scrollTop).toBe(250)
      writes = 0
      reads = 0

      const text = document.createTextNode('a')
      viewport.append(text)
      await act(async () => {
        text.data += 'b'
        text.data += 'c'
        await Promise.resolve()
      })
      expect(writes).toBe(0)
      expect(reads).toBe(0)
      expect(frames.size).toBe(1)

      scrollHeightValue = 420
      const pending = [...frames.values()]
      frames.clear()
      act(() => pending.forEach((callback) => callback(0)))
      expect(writes).toBe(1)
      expect(viewport.scrollTop).toBe(320)
    } finally {
      globalThis.requestAnimationFrame = originalRequestAnimationFrame
      globalThis.cancelAnimationFrame = originalCancelAnimationFrame
    }
  })

  it('holds the announcement until the unpunctuated tail is visible and keeps settled edits immediate', async () => {
    vi.useFakeTimers()
    const settled = vi.fn()
    const text = 'A final phrase without a stop'
    const view = render(<StreamText settings={translation} source={text} live onSettled={settled} />)
    const region = view.container.querySelector('[aria-live="polite"]')
    expect(region).toHaveAttribute('aria-busy', 'true')
    expect(region).toHaveAttribute('aria-atomic', 'true')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(650)
    })
    expect(region).toBeEmptyDOMElement()
    view.rerender(<StreamText settings={translation} source={text} live={false} onSettled={settled} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(305)
    })
    expect(region).toHaveTextContent(text)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(64)
    })
    expect(region).toHaveAttribute('aria-busy', 'false')
    view.rerender(<StreamText settings={translation} source="Edited answer" live={false} onSettled={settled} />)
    expect(region).toHaveTextContent('Edited answer')
    expect(settled.mock.calls).toEqual([[false], [true]])
  })

  it('shows history immediately without replaying the answer on a parent render', () => {
    const view = render(<StreamText source="Saved reply" live={false} />)
    expect(view.container).toHaveTextContent('Saved reply')
    view.rerender(<StreamText source="Saved reply" live={false} />)
    expect(view.container.querySelector('[aria-busy=true]')).toBeNull()
    expect(view.container).toHaveTextContent('Saved reply')
  })
})
