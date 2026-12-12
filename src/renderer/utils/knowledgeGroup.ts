import { matchesSearchText } from '@renderer/utils/pinyin'
import type { KnowledgeBaseListItem } from '@shared/data/api/schemas/knowledges'
import type { Group } from '@shared/data/types/group'

export interface KnowledgePageBaseGroupSection {
  groupId: string | null
  items: KnowledgeBaseListItem[]
}

export const DEFAULT_KNOWLEDGE_GROUP_LABEL_KEY = 'knowledge.groups.default'

export const buildKnowledgeBaseGroupSections = (
  bases: ReadonlyArray<KnowledgeBaseListItem>,
  groups: ReadonlyArray<Group>,
  searchValue: string
): KnowledgePageBaseGroupSection[] => {
  const normalizedSearch = searchValue.trim().toLowerCase()
  const includeEmptyKnownGroups = normalizedSearch.length === 0
  const groupedBases = new Map<string | null, KnowledgeBaseListItem[]>()
  const knownGroupIds = new Set(groups.map((group) => group.id))
  const unknownGroupIds: string[] = []

  for (const base of bases) {
    if (normalizedSearch && !matchesSearchText(base.name, normalizedSearch)) {
      continue
    }

    const groupId = base.groupId ?? null
    const groupItems = groupedBases.get(groupId)

    if (groupItems) {
      groupItems.push(base)
      continue
    }

    groupedBases.set(groupId, [base])

    if (groupId != null && !knownGroupIds.has(groupId)) {
      unknownGroupIds.push(groupId)
    }
  }

  const sections: KnowledgePageBaseGroupSection[] = []

  const defaultGroupItems = groupedBases.get(null)
  if (defaultGroupItems || includeEmptyKnownGroups) {
    sections.push({ groupId: null, items: defaultGroupItems ?? [] })
  }

  for (const group of groups) {
    const items = groupedBases.get(group.id)
    if (items || includeEmptyKnownGroups) {
      sections.push({ groupId: group.id, items: items ?? [] })
    }
  }

  for (const groupId of unknownGroupIds) {
    const items = groupedBases.get(groupId)
    if (items) {
      sections.push({ groupId, items })
    }
  }

  return sections
}

export interface KnowledgeBasePickerSection {
  groupId: string | null
  label: string
  items: KnowledgeBaseListItem[]
}

export function buildKnowledgeBasePickerSections(
  bases: readonly KnowledgeBaseListItem[],
  groups: readonly Group[],
  ungroupedLabel: string
): KnowledgeBasePickerSection[] {
  if (bases.length === 0) return []

  const groupById = new Map(groups.map((group) => [group.id, group]))
  const sections: KnowledgeBasePickerSection[] = []

  for (const section of buildKnowledgeBaseGroupSections(bases, groups, '')) {
    if (section.groupId === null) continue
    const group = groupById.get(section.groupId)
    if (!group || section.items.length === 0) continue
    sections.push({ groupId: section.groupId, label: group.name, items: section.items })
  }

  // Filter the original list so orphaned and ungrouped bases keep their relative order.
  const ungroupedItems = bases.filter((base) => base.groupId == null || !groupById.has(base.groupId))
  if (ungroupedItems.length > 0) {
    sections.push({ groupId: null, label: ungroupedLabel, items: ungroupedItems })
  }

  return sections
}
