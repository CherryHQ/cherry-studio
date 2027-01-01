import type { UniqueModelId } from '@shared/data/types/model'

export function computePinnedModelReorder({
  pinnedIds,
  pinIdByEntityId,
  activeModelId,
  targetModelId,
  side
}: {
  pinnedIds: readonly UniqueModelId[]
  pinIdByEntityId: ReadonlyMap<string, string>
  activeModelId: UniqueModelId
  targetModelId: UniqueModelId
  side: 'before' | 'after'
}) {
  const from = pinnedIds.indexOf(activeModelId)
  const target = pinnedIds.indexOf(targetModelId)
  const targetPinId = pinIdByEntityId.get(targetModelId)
  if (from < 0 || target < 0 || from === target || !targetPinId || !pinIdByEntityId.has(activeModelId)) return null

  // Resolve the insertion slot after removing the source, including filtered-out pins.
  const to = target - (from < target ? 1 : 0) + (side === 'after' ? 1 : 0)
  if (from === to) return null
  const nextPinnedIds = [...pinnedIds]
  nextPinnedIds.splice(from, 1)
  nextPinnedIds.splice(to, 0, activeModelId)
  return { nextPinnedIds, anchor: side === 'before' ? { before: targetPinId } : { after: targetPinId } }
}
