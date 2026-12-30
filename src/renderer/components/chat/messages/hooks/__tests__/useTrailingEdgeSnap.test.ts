import { act, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import {
  isTrailingEdgeSnapped,
  TRAILING_EDGE_SNAP_RELEASE_BUFFER_PX,
  TRAILING_EDGE_SNAP_THRESHOLD_PX,
  useTrailingEdgeSnap
} from '../useTrailingEdgeSnap'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('keeps short rows inline and snaps only when content nears the trailing edge', () => {
  const available = 700
  expect(isTrailingEdgeSnapped(available, 600, false)).toBe(false)
  expect(isTrailingEdgeSnapped(available, available - TRAILING_EDGE_SNAP_THRESHOLD_PX + 1, false)).toBe(true)
  expect(isTrailingEdgeSnapped(available, available - TRAILING_EDGE_SNAP_THRESHOLD_PX, false)).toBe(true)
})

it('holds a snapped row until content clears the release buffer', () => {
  const available = 700
  const justOverThreshold = available - TRAILING_EDGE_SNAP_THRESHOLD_PX - 1
  expect(isTrailingEdgeSnapped(available, justOverThreshold, false)).toBe(false)
  expect(isTrailingEdgeSnapped(available, justOverThreshold, true)).toBe(true)
  const pastRelease = available - TRAILING_EDGE_SNAP_THRESHOLD_PX - TRAILING_EDGE_SNAP_RELEASE_BUFFER_PX
  expect(isTrailingEdgeSnapped(available, pastRelease, true)).toBe(true)
  expect(isTrailingEdgeSnapped(available, pastRelease - 1, true)).toBe(false)
})

it('defers initial layout measurement out of synchronous commit and skips redundant rAF on unchanged rerenders', () => {
  const frames: FrameRequestCallback[] = []
  const raf = vi.fn((cb: FrameRequestCallback) => {
    frames.push(cb)
    return frames.length
  })
  vi.stubGlobal('requestAnimationFrame', raf)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())

  const mockRect = {
    width: 300,
    height: 20,
    left: 0,
    right: 300,
    top: 0,
    bottom: 20,
    x: 0,
    y: 0,
    toJSON: () => ({})
  }
  const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(mockRect)
  const originalRangeRect = Range.prototype.getBoundingClientRect
  Range.prototype.getBoundingClientRect = vi.fn(() => mockRect)

  function Row({ tick }: { tick: number }) {
    const [ref, snapped] = useTrailingEdgeSnap<HTMLDivElement>(true)
    return createElement(
      'div',
      { 'data-tick': tick },
      createElement(
        'div',
        { ref, 'data-snapped': String(snapped) },
        createElement('span', null, 'Thinking'),
        createElement('svg')
      )
    )
  }

  try {
    const { rerender } = render(createElement(Row, { tick: 0 }))
    expect(rectSpy).not.toHaveBeenCalled()
    expect(raf).toHaveBeenCalledTimes(1)

    act(() => {
      frames.shift()?.(0)
    })
    expect(rectSpy).toHaveBeenCalled()

    raf.mockClear()
    rectSpy.mockClear()
    rerender(createElement(Row, { tick: 1 }))
    expect(rectSpy).not.toHaveBeenCalled()
    expect(raf).not.toHaveBeenCalled()
  } finally {
    Range.prototype.getBoundingClientRect = originalRangeRect
  }
})
