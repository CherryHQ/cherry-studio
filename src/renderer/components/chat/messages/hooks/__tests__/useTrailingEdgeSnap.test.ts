import { expect, it } from 'vitest'

import {
  isTrailingEdgeSnapped,
  TRAILING_EDGE_SNAP_RELEASE_BUFFER_PX,
  TRAILING_EDGE_SNAP_THRESHOLD_PX
} from '../useTrailingEdgeSnap'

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
