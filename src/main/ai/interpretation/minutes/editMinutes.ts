import type { MinutesPoint, MinutesPointEdit, MinutesVersion } from '@shared/ai/interpretationMinutes'

/** Undefined if it deletes the point. What a person wrote needs no comparison with what was said. */
function editPoint(point: MinutesPoint, edit: MinutesPointEdit): MinutesPoint | undefined {
  if ('deleted' in edit) return undefined
  if ('text' in edit) {
    const { unverified: _, ...rest } = point
    return { ...rest, text: edit.text }
  }
  if ('owner' in edit) {
    const { owner: _, ...rest } = point
    return edit.owner ? { ...rest, owner: edit.owner } : rest
  }
  const { due: _, ...rest } = point
  return edit.due ? { ...rest, due: edit.due } : rest
}

/** Undefined if the point does not exist, or cannot have what it should get. */
export function editMinutes(
  version: MinutesVersion,
  pointId: string,
  edit: MinutesPointEdit
): MinutesVersion | undefined {
  let found = false
  const sections = version.minutes.sections.map(({ section, points }) => ({
    section,
    points: points.flatMap((point) => {
      if (point.id !== pointId || (('owner' in edit || 'due' in edit) && section !== 'tasks')) return [point]
      found = true
      return editPoint(point, edit) ?? []
    })
  }))
  return found ? { ...version, edited: true, minutes: { ...version.minutes, sections } } : undefined
}
