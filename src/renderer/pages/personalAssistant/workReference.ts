import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'

export function referencesFor<T>(items: readonly T[], getId: (item: T) => string, getName: (item: T) => string) {
  const references = new Map<string, string>()
  for (const sameName of Map.groupBy(items, getName).values()) {
    const ids = new Set(sameName.map(getId))
    if (ids.size < 2) continue

    const counts = new Map<string, number>()
    for (const id of ids) {
      const suffix = id.slice(-8)
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1)
    }
    for (const id of ids) {
      const short = id.slice(-8)
      const collision = (counts.get(short) ?? 0) > 1
      references.set(id, `#${collision ? id : short}`)
    }
  }
  return references
}

export function workReferences(works: readonly WorkCardData[]): ReadonlyMap<string, string> {
  return referencesFor(
    works,
    (work) => work.workRef,
    (work) => work.title
  )
}
