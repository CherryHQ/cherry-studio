import { expect, it } from 'vitest'

import { computePinnedModelReorder } from '../pinnedOrder'

const [a, b, c, missing] = ['p::a', 'p::b', 'p::c', 'p::missing'] as const
const pinnedIds = [a, b, c]
const pinIdByEntityId = new Map([
  [a, 'first'],
  [b, 'second'],
  [c, 'third']
])
it.each([
  [a, c, 'after', [b, c, a], { after: 'third' }],
  [c, a, 'before', [c, a, b], { before: 'first' }]
] as const)('moves %s relative to %s using its pin id', (activeModelId, targetModelId, side, nextPinnedIds, anchor) => {
  expect(computePinnedModelReorder({ pinnedIds, pinIdByEntityId, activeModelId, targetModelId, side })).toEqual({
    nextPinnedIds,
    anchor
  })
})
it.each([
  [a, a, 'after'],
  [a, b, 'before'],
  [b, a, 'after'],
  [missing, b, 'after'],
  [b, missing, 'before']
] as const)('skips stale or unchanged moves of %s %s %s', (activeModelId, targetModelId, side) => {
  expect(computePinnedModelReorder({ pinnedIds, pinIdByEntityId, activeModelId, targetModelId, side })).toBeNull()
})
