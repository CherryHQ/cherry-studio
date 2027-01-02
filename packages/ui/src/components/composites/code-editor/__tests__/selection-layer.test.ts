import { Direction } from '@codemirror/view'
import { describe, expect, it } from 'vitest'

import {
  type CoordsAtPosition,
  bidiSpanHorizontalBounds,
  lineTextSelection,
  mergeHorizontalSpans,
  splitRangeIntoVisualLines,
  visibleSelectionSegments
} from '../selection-layer'

const ROW_HEIGHT = 20
const GLYPH_HEIGHT = 16

function rowCoords(rows: readonly number[]): CoordsAtPosition {
  return (pos, side) => {
    const index = Math.min(Math.max(side === 1 ? pos : pos - 1, 0), rows.length - 1)
    const top = rows[index] * ROW_HEIGHT
    return { left: pos * 10, right: pos * 10, top, bottom: top + GLYPH_HEIGHT }
  }
}

describe('splitRangeIntoVisualLines', () => {
  // Characters 0..2 sit on row 0, 3..4 on row 1 and 5 on row 2.
  const coords = rowCoords([0, 0, 0, 1, 1, 2])

  it('keeps a selection within one visual row as a single chunk', () => {
    expect(splitRangeIntoVisualLines(0, 2, coords)).toEqual([{ from: 0, to: 2 }])
  })

  it('splits a wrapped selection at visual row boundaries', () => {
    expect(splitRangeIntoVisualLines(0, 6, coords)).toEqual([
      { from: 0, to: 3 },
      { from: 3, to: 5 },
      { from: 5, to: 6 }
    ])
  })

  it('handles ranges that start or end exactly on a soft-wrap boundary', () => {
    expect(splitRangeIntoVisualLines(3, 5, coords)).toEqual([{ from: 3, to: 5 }])
    expect(splitRangeIntoVisualLines(0, 3, coords)).toEqual([{ from: 0, to: 3 }])
  })

  it('splits a range starting and ending inside wrapped rows', () => {
    expect(splitRangeIntoVisualLines(1, 4, coords)).toEqual([
      { from: 1, to: 3 },
      { from: 3, to: 4 }
    ])
  })

  it('returns nothing for empty ranges or unavailable layout coordinates', () => {
    expect(splitRangeIntoVisualLines(2, 2, coords)).toEqual([])
    expect(splitRangeIntoVisualLines(0, 3, () => null)).toEqual([])
  })
})

describe('visibleSelectionSegments', () => {
  it('clips to the viewport and splits around folded ranges', () => {
    expect(
      visibleSelectionSegments(
        5,
        50,
        [
          { from: 10, to: 30 },
          { from: 40, to: 60 }
        ],
        { from: 0, to: 100 }
      )
    ).toEqual([
      { from: 10, to: 30 },
      { from: 40, to: 50 }
    ])
  })

  it('drops selections outside the viewport', () => {
    expect(visibleSelectionSegments(0, 10, [{ from: 30, to: 50 }], { from: 20, to: 60 })).toEqual([])
  })
})

describe('lineTextSelection', () => {
  it('skips blank lines and line-break-only ranges', () => {
    expect(lineTextSelection(5, 6, 5, 5)).toBeNull()
    expect(lineTextSelection(5, 10, 10, 15)).toBeNull()
  })

  it('keeps trailing spaces because they are selected characters', () => {
    expect(lineTextSelection(0, 8, 0, 8)).toEqual({ from: 0, to: 8 })
    expect(lineTextSelection(2, 9, 0, 8)).toEqual({ from: 2, to: 8 })
  })
})

describe('bidiSpanHorizontalBounds', () => {
  const coords: CoordsAtPosition = (pos, side) => {
    // Distinct values per side make the chosen side for each bidi direction observable.
    const x = pos * 100 + (side === 1 ? 1 : 0)
    return { left: x, right: x, top: 0, bottom: 10 }
  }

  it('reads left-to-right spans from the logical start and end sides', () => {
    expect(bidiSpanHorizontalBounds(2, 5, Direction.LTR, coords)).toEqual({ left: 201, right: 500 })
  })

  it('reverses right-to-left spans so the rectangle still has positive width', () => {
    const rtlCoords: CoordsAtPosition = (pos, side) => {
      const x = 1000 - pos * 100 + (side === 1 ? 10 : -10)
      return { left: x, right: x, top: 0, bottom: 10 }
    }
    // Right edge comes from the logical start boundary, left edge from the logical end boundary.
    expect(bidiSpanHorizontalBounds(2, 5, Direction.RTL, rtlCoords)).toEqual({ left: 490, right: 810 })
  })

  it('returns null when a boundary has no layout coordinates', () => {
    expect(bidiSpanHorizontalBounds(2, 5, Direction.LTR, () => null)).toBeNull()
  })
})

describe('mergeHorizontalSpans', () => {
  it('merges touching spans so translucent colors do not stack', () => {
    expect(
      mergeHorizontalSpans([
        { left: 10, right: 20 },
        { left: 20, right: 35 },
        { left: 50, right: 60 }
      ])
    ).toEqual([
      { left: 10, right: 35 },
      { left: 50, right: 60 }
    ])
  })

  it('drops empty spans', () => {
    expect(mergeHorizontalSpans([{ left: 5, right: 5 }])).toEqual([])
  })
})
