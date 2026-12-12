// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { useSlidingIndicator } from '../use-sliding-indicator'

function SlidingHarness({
  axis,
  items,
  activeKey,
  getFallback
}: {
  axis: 'x' | 'y'
  items: readonly string[]
  activeKey: string
  getFallback?: (activeIndex: number) => { offset: number; size: number }
}) {
  const { containerRef, registerItem, indicator, animate } = useSlidingIndicator<HTMLDivElement, HTMLButtonElement>({
    axis,
    activeKey,
    itemsKey: items.join('\0'),
    getFallback
  })

  return (
    <div ref={containerRef} data-testid="container">
      <div
        data-testid="indicator"
        data-animate={String(animate)}
        data-offset={indicator ? String(indicator.offset) : 'null'}
        data-size={indicator ? String(indicator.size) : 'null'}
      />
      {items.map((key) => (
        <button key={key} ref={(el) => registerItem(key, el)} type="button">
          {key}
        </button>
      ))}
    </div>
  )
}

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('useSlidingIndicator', () => {
  it('snaps on mount, enables animation after rAF, and never cancels transition on same-value re-renders', () => {
    const rafCallbacks: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })

    const items = ['a', 'b', 'c']
    const { rerender } = render(
      <SlidingHarness
        axis="x"
        items={items}
        activeKey="a"
        getFallback={(index) => ({ offset: 2 + index * 50, size: 48 })}
      />
    )

    const indicator = screen.getByTestId('indicator')
    expect(indicator).toHaveAttribute('data-offset', '2')
    expect(indicator).toHaveAttribute('data-size', '48')
    expect(indicator).toHaveAttribute('data-animate', 'false')

    act(() => {
      rafCallbacks.forEach((cb) => cb(16))
    })
    expect(indicator).toHaveAttribute('data-animate', 'true')

    rerender(
      <SlidingHarness
        axis="x"
        items={[...items]}
        activeKey="b"
        getFallback={(index) => ({ offset: 2 + index * 50, size: 48 })}
      />
    )
    expect(indicator).toHaveAttribute('data-offset', '52')
    expect(indicator).toHaveAttribute('data-animate', 'true')

    // Re-rendering with the same activeKey and fresh array/callback references must keep animate=true.
    rerender(
      <SlidingHarness
        axis="x"
        items={[...items]}
        activeKey="b"
        getFallback={(index) => ({ offset: 2 + index * 50, size: 48 })}
      />
    )
    expect(indicator).toHaveAttribute('data-animate', 'true')

    // Changing item set snaps without sweeping and re-arms on next rAF.
    rerender(
      <SlidingHarness
        axis="x"
        items={['b', 'd']}
        activeKey="b"
        getFallback={(index) => ({ offset: 2 + index * 50, size: 48 })}
      />
    )
    expect(indicator).toHaveAttribute('data-offset', '2')
    expect(indicator).toHaveAttribute('data-animate', 'false')
  })

  it('measures real DOM rects along both x and y axes', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'container') {
        return { left: 10, top: 20, width: 200, height: 120, right: 210, bottom: 140, x: 10, y: 20, toJSON: () => {} }
      }
      if (this.textContent === 'second') {
        return { left: 82, top: 64, width: 70, height: 32, right: 152, bottom: 96, x: 82, y: 64, toJSON: () => {} }
      }
      return { left: 12, top: 26, width: 60, height: 32, right: 72, bottom: 58, x: 12, y: 26, toJSON: () => {} }
    })

    const { rerender } = render(<SlidingHarness axis="x" items={['first', 'second']} activeKey="second" />)
    expect(screen.getByTestId('indicator')).toHaveAttribute('data-offset', '72')
    expect(screen.getByTestId('indicator')).toHaveAttribute('data-size', '70')

    rerender(<SlidingHarness axis="y" items={['first', 'second']} activeKey="second" />)
    expect(screen.getByTestId('indicator')).toHaveAttribute('data-offset', '44')
    expect(screen.getByTestId('indicator')).toHaveAttribute('data-size', '32')
  })

  it('adds scrollLeft and scrollTop (minus clientLeft/clientTop) when measuring a scrolled container', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'container') {
        return { left: 10, top: 20, width: 200, height: 120, right: 210, bottom: 140, x: 10, y: 20, toJSON: () => {} }
      }
      if (this.textContent === 'second') {
        // An item at 72px content-x scrolled 40px right sits at viewport left 10 + 72 - 40 = 42.
        // Similarly at 84px content-y scrolled 30px down with 2px border/clientTop -> 20 + 84 - 30 + 2 = 76.
        return { left: 42, top: 76, width: 70, height: 32, right: 112, bottom: 108, x: 42, y: 76, toJSON: () => {} }
      }
      return { left: 12, top: 26, width: 60, height: 32, right: 72, bottom: 58, x: 12, y: 26, toJSON: () => {} }
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollLeft', { configurable: true, value: 40 })
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, value: 30 })
    Object.defineProperty(HTMLElement.prototype, 'clientTop', { configurable: true, value: 2 })

    const { rerender } = render(<SlidingHarness axis="x" items={['first', 'second']} activeKey="second" />)
    expect(screen.getByTestId('indicator')).toHaveAttribute('data-offset', '72')

    rerender(<SlidingHarness axis="y" items={['first', 'second']} activeKey="second" />)
    expect(screen.getByTestId('indicator')).toHaveAttribute('data-offset', '84')
  })
})
