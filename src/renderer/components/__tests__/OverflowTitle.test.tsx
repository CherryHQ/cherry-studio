import { act, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { OverflowTitle } from '../OverflowTitle'

it('offers full text only while a label is horizontally or vertically clipped', () => {
  const label = 'The complete model name'
  const originalObserver = globalThis.ResizeObserver
  let resize: ((target: Element) => void) | undefined
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = (target) =>
          callback(
            [
              {
                target,
                contentRect: target.getBoundingClientRect(),
                borderBoxSize: [],
                contentBoxSize: [],
                devicePixelContentBoxSize: []
              }
            ],
            this
          )
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(180)
  const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(24)
  const scrollWidth = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(180)
  const scrollHeight = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(24)

  try {
    render(
      <OverflowTitle title={label}>
        <span>{label}</span>
      </OverflowTitle>
    )
    const element = screen.getByText(label)
    const notifyResize = () => act(() => resize?.(element))
    expect(screen.queryByTitle(label)).not.toBeInTheDocument()

    width.mockReturnValue(110)
    notifyResize()
    expect(screen.getByTitle(label)).toBe(element)

    width.mockReturnValue(180)
    height.mockReturnValue(16)
    notifyResize()
    expect(screen.getByTitle(label)).toBe(element)

    height.mockReturnValue(24)
    notifyResize()
    expect(screen.queryByTitle(label)).not.toBeInTheDocument()
  } finally {
    width.mockRestore()
    height.mockRestore()
    scrollWidth.mockRestore()
    scrollHeight.mockRestore()
    vi.stubGlobal('ResizeObserver', originalObserver)
  }
})
