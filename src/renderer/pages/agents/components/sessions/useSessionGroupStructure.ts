import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import {
  type ResourceListGroupSeed,
  type ResourceListSection,
  SESSION_DISPLAY_LABEL_KEYS
} from '@renderer/components/chat/resourceList/base'
import type { ResourceListGroupResolver } from '@renderer/utils/chat/resourceListBase'
import {
  type AgentSessionDisplayMode,
  getSessionAgentGroupId,
  getSessionCustomGroupId,
  isSessionCustomGroupId,
  SESSION_AGENT_SECTION_ID,
  SESSION_CUSTOM_SECTION_ID,
  SESSION_NO_PROJECT_GROUP_ID,
  SESSION_NO_PROJECT_SECTION_ID,
  SESSION_PINNED_GROUP_ID,
  SESSION_PINNED_SECTION_ID,
  SESSION_WORKDIR_SECTION_ID,
  type SessionListItem,
  type SessionWorkdirDisplayMaps
} from '@renderer/utils/chat/sessionListHelpers'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

interface UseSessionGroupStructureOptions {
  pinnedGroupIds: ReadonlySet<string>
  sessionGroupBy: ResourceListGroupResolver<SessionListItem>

  agentsForDisplay: readonly { id: string; name: string }[]
  customGroups?: readonly { id: string; name: string }[]
  displayMode: AgentSessionDisplayMode
  filteredGroupedSessions: readonly SessionListItem[]
  hasPinnedSessions?: boolean
  isRightPanel?: boolean
  workdirDisplay: SessionWorkdirDisplayMaps
  workspaceRowsForDisplay: readonly AgentWorkspaceEntity[]
}

function getSectionOrderRank(sectionId: string | undefined): number {
  if (sectionId === SESSION_PINNED_SECTION_ID) return 0
  if (sectionId === SESSION_CUSTOM_SECTION_ID) return 1
  return sectionId === SESSION_NO_PROJECT_SECTION_ID ? 3 : 2
}

export function useSessionGroupStructure({
  pinnedGroupIds,
  sessionGroupBy,
  agentsForDisplay,
  customGroups = [],
  displayMode,
  filteredGroupedSessions,
  hasPinnedSessions = false,
  isRightPanel = false,
  workdirDisplay,
  workspaceRowsForDisplay
}: UseSessionGroupStructureOptions) {
  const { t } = useTranslation()
  const getSessionGroupSection = useCallback(
    (groupId: string): ResourceListSection => {
      if (groupId === SESSION_PINNED_GROUP_ID || pinnedGroupIds.has(groupId)) {
        return { id: SESSION_PINNED_SECTION_ID, label: t('selector.common.pinned_title') }
      }
      if (isSessionCustomGroupId(groupId)) {
        return { id: SESSION_CUSTOM_SECTION_ID, label: t('chat.list.custom_groups.section_title') }
      }
      if (groupId === SESSION_NO_PROJECT_GROUP_ID) {
        return { id: SESSION_NO_PROJECT_SECTION_ID, label: t('agent.session.group.tasks') }
      }
      return {
        id: displayMode === 'agent' ? SESSION_AGENT_SECTION_ID : SESSION_WORKDIR_SECTION_ID,
        label: t(SESSION_DISPLAY_LABEL_KEYS[displayMode])
      }
    },
    [displayMode, pinnedGroupIds, t]
  )
  const sessionSectionBy = useMemo(() => {
    if (displayMode === 'time' || displayMode === 'status') return undefined
    return (session: SessionListItem) => getSessionGroupSection(sessionGroupBy(session)?.id ?? '')
  }, [displayMode, getSessionGroupSection, sessionGroupBy])

  const sessionGroupSeeds = useMemo<ResourceListGroupSeed[]>(() => {
    const includeEmptyCustomGroups = !isRightPanel || filteredGroupedSessions.length > 0
    const visibleCustomGroups = includeEmptyCustomGroups ? customGroups : []
    const groupSeeds: ResourceListGroupSeed[] = []
    if (displayMode === 'time' || displayMode === 'status') {
      if (hasPinnedSessions) {
        groupSeeds.push({ id: SESSION_PINNED_GROUP_ID, label: t('selector.common.pinned_title') })
      }
      for (const group of visibleCustomGroups) {
        groupSeeds.push({ id: getSessionCustomGroupId(group.id), label: group.name })
      }
      return groupSeeds
    }

    for (const group of visibleCustomGroups) {
      const id = getSessionCustomGroupId(group.id)
      groupSeeds.push({ id, label: group.name, section: getSessionGroupSection(id) })
    }
    if (displayMode === 'agent') {
      for (const agent of agentsForDisplay) {
        const id = getSessionAgentGroupId(agent.id)
        groupSeeds.push({ id, label: agent.name, section: getSessionGroupSection(id) })
      }
    }
    if (displayMode === 'workdir') {
      for (const workspace of workspaceRowsForDisplay) {
        const id = workdirDisplay.groupIdByWorkspaceId.get(workspace.id)
        const label = id ? workdirDisplay.labelByGroupId.get(id) : undefined
        if (id && label) groupSeeds.push({ id, label, section: getSessionGroupSection(id) })
      }
    }
    const seededIds = new Set(groupSeeds.map((group) => group.id))
    for (const session of filteredGroupedSessions) {
      const group = sessionGroupBy(session)
      if (!group || seededIds.has(group.id)) continue
      groupSeeds.push({ ...group, section: getSessionGroupSection(group.id) })
      seededIds.add(group.id)
    }
    return groupSeeds.sort((a, b) => getSectionOrderRank(a.section?.id) - getSectionOrderRank(b.section?.id))
  }, [
    agentsForDisplay,
    customGroups,
    displayMode,
    filteredGroupedSessions,
    getSessionGroupSection,
    hasPinnedSessions,
    isRightPanel,
    sessionGroupBy,
    t,
    workdirDisplay,
    workspaceRowsForDisplay
  ])

  const sessionSectionSeeds = useMemo(() => {
    if (displayMode !== 'workdir' || isRightPanel) return undefined
    const sections = new Map<string, ResourceListSection>()
    for (const group of sessionGroupSeeds) {
      if (group.section) sections.set(group.section.id, group.section)
    }
    sections.set(SESSION_WORKDIR_SECTION_ID, getSessionGroupSection(''))
    return [...sections.values()].sort((a, b) => getSectionOrderRank(a.id) - getSectionOrderRank(b.id))
  }, [displayMode, getSessionGroupSection, isRightPanel, sessionGroupSeeds])

  return { sessionGroupSeeds, sessionSectionBy, sessionSectionSeeds }
}
