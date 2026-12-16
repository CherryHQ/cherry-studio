import type { ResourceListSection } from '@renderer/components/chat/resourceList/base'
import type { Group } from '@shared/data/types/group'

import { compareResourceOrderKey } from './resourceListBase'

type GroupTreeRow = { group: Group; ancestorIds: readonly string[]; name: string; path: string }

/** Use the stored IDs for relationships and the paths only as display labels. */
export function projectAssistantGroupTree(groups: readonly Group[]): GroupTreeRow[] {
  const ordered = [...groups].sort((a, b) => compareResourceOrderKey(a.orderKey, b.orderKey))
  const byId = new Map(ordered.map((group) => [group.id, group]))
  const children = new Map<string | null, Group[]>()
  for (const group of ordered) {
    const parent = group.parentId ? byId.get(group.parentId) : undefined
    const parentId = group.entityType === 'assistant' && parent?.entityType === 'assistant' ? parent.id : null
    const siblings = children.get(parentId) ?? []
    siblings.push(group)
    children.set(parentId, siblings)
  }
  const rows: GroupTreeRow[] = []
  const seen = new Set<string>()
  const visit = (start: Group) => {
    const pending: Array<{ group: Group; parent?: GroupTreeRow }> = [{ group: start }]
    while (pending.length > 0) {
      const { group, parent } = pending.pop()!
      if (seen.has(group.id)) continue
      seen.add(group.id)
      const row = {
        group,
        ancestorIds: parent ? [...parent.ancestorIds, parent.group.id] : [],
        name: group.name,
        path: parent ? `${parent.path} / ${group.name}` : group.name
      }
      rows.push(row)
      const nested = children.get(group.id) ?? []
      for (let index = nested.length - 1; index >= 0; index--) pending.push({ group: nested[index], parent: row })
    }
  }
  for (const root of children.get(null) ?? []) visit(root)
  // Tolerate stale or malformed reads without hiding entries or recursing on a cycle.
  for (const group of ordered) if (!seen.has(group.id)) visit(group)

  const samePaths = new Map<string, GroupTreeRow[]>()
  for (const row of rows) {
    const peers = samePaths.get(row.path) ?? []
    peers.push(row)
    samePaths.set(row.path, peers)
  }
  const displayedNames = new Map<string, string>()
  return rows.map((row) => {
    const { id } = row.group
    const matches = samePaths.get(row.path) ?? []
    let name = row.name
    if (matches.length > 1 && row.group.entityType === 'assistant') {
      let length = Math.min(6, id.length)
      while (
        length < id.length &&
        matches.some(({ group }) => group.id !== id && group.id.startsWith(id.slice(0, length)))
      ) {
        length++
      }
      name = `${name} (${id.slice(0, length)})`
    }
    displayedNames.set(id, name)
    return {
      ...row,
      name,
      path: [...row.ancestorIds.map((ancestor) => displayedNames.get(ancestor)), name].join(' / ')
    }
  })
}

export function toAssistantFolderSection(
  row: GroupTreeRow,
  sectionId: (groupId: string) => string
): ResourceListSection {
  return {
    id: sectionId(row.group.id),
    label: row.name,
    tree: { ancestorSectionIds: row.ancestorIds.map(sectionId), path: row.path }
  }
}
