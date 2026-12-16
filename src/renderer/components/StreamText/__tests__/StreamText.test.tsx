import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { technical, translation, writing } from '../settings'
import { StreamFollow } from '../StreamFollow'
import { StreamText } from '../StreamText'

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
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows a readable loading label until the first translation arrives', () => {
    vi.useFakeTimers()
    const view = render(<StreamText wait live paced settings={translation} source="" />)
    expect(view.queryByRole('status')).toBeNull()
    act(() => {
      vi.advanceTimersByTime(300)
    })
    const label = view.getByTestId('message-status-text')
    expect(view.getByRole('status')).toContainElement(label)
    expect(label).toBeVisible()
    expect(label).toHaveTextContent(/\S/)
    expect(label).toHaveClass('animation-shimmer', 'motion-reduce:animate-none!', 'motion-reduce:text-foreground!')
    expect(parseFloat(label.style.animationDuration)).toBeGreaterThan(0)

    view.rerender(<StreamText wait live paced settings={translation} source="Hello" />)
    expect(view.queryByRole('status')).toBeNull()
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

  it('does not overlay Decode outside the reasoning scrollport', () => {
    const highlights = mockHighlights()
    vi.stubGlobal(
      'Range',
      class extends Range {
        override getBoundingClientRect() {
          return new DOMRect(15, 160, 10, 18)
        }
      }
    )
    const view = render(<div style={{ overflowY: 'auto' }} />)
    vi.spyOn(view.container.firstElementChild!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 240, 100))
    view.rerender(
      <div style={{ overflowY: 'auto' }}>
        <StreamText live paced settings={technical} source="Thinking" />
      </div>
    )
    expect(highlights.size).toBe(0)
    expect(document.body.querySelector('canvas')).toBeNull()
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
