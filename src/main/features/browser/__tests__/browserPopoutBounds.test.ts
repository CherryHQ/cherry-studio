import { describe, expect, it } from 'vitest'

import { normalizePopoutBounds, recordPopoutDisplayBounds, resolvePopoutRestoreBounds } from '../browserPopoutBounds'

describe('browser pop-out bounds', () => {
  const primary = { id: 1, workArea: { x: 0, y: 24, width: 1440, height: 876 } }
  const secondary = { id: 2, workArea: { x: -1920, y: -120, width: 1920, height: 1080 } }
  const primaryBounds = { x: 340, y: 140, width: 1000, height: 700 }
  const secondaryBounds = { x: -1000, y: -70, width: 980, height: 770, isMaximized: true }

  it('restores the most recently used display even when the source window is elsewhere', () => {
    const cache = recordPopoutDisplayBounds(
      recordPopoutDisplayBounds({ byDisplay: {} }, '1', primaryBounds),
      '2',
      secondaryBounds
    )
    expect(cache).toEqual({ lastDisplayId: '2', byDisplay: { '1': primaryBounds, '2': secondaryBounds } })
    const { isMaximized, ...bounds } = secondaryBounds
    expect(resolvePopoutRestoreBounds(cache, [primary, secondary], primary)).toEqual({
      bounds,
      displayId: '2',
      isMaximized
    })
    expect(resolvePopoutRestoreBounds(cache, [primary], primary)).toEqual({
      bounds: primaryBounds,
      displayId: '1',
      isMaximized: false
    })
  })

  it('centers defaults after a display disconnect when the source display has no record', () => {
    const cache = recordPopoutDisplayBounds({ byDisplay: {} }, '2', secondaryBounds)
    expect(resolvePopoutRestoreBounds(cache, [primary], primary)).toEqual({
      bounds: { x: 200, y: 82, width: 1040, height: 760 },
      displayId: '1',
      isMaximized: false
    })
  })

  it('fits the saved outer rectangle after a resolution change and respects smaller work areas', () => {
    const smaller = { id: 2, workArea: { x: -600, y: 20, width: 600, height: 400 } }
    const cache = recordPopoutDisplayBounds({ byDisplay: {} }, '2', secondaryBounds)
    expect(resolvePopoutRestoreBounds(cache, [primary, smaller], primary).bounds).toEqual(smaller.workArea)
    const tiny = recordPopoutDisplayBounds({ byDisplay: {} }, '1', { x: 500, y: 700, width: 100, height: 100 })
    expect(resolvePopoutRestoreBounds(tiny, [primary], primary).bounds).toEqual({
      x: 500,
      y: 420,
      width: 640,
      height: 480
    })
  })

  it.each([{ width: 0 }, { height: -1 }, { x: NaN }, { y: Infinity }])(
    'preserves valid geometry when the snapshot is invalid (%j)',
    (invalid) => {
      const cache = recordPopoutDisplayBounds({ byDisplay: {} }, '2', secondaryBounds)
      const bounds = { ...secondaryBounds, ...invalid }
      expect(normalizePopoutBounds(bounds)).toBeUndefined()
      expect(recordPopoutDisplayBounds(cache, '2', bounds)).toBe(cache)
    }
  )
})
