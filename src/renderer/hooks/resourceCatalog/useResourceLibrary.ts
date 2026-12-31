import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import type { AgentDetail, ResourceItem, ResourceType, SortKey } from '@renderer/types/resourceCatalog'
import { getAgentAvatarFromConfiguration, getAgentDescriptionForDisplay } from '@renderer/utils/agent'
import type { InstalledSkill } from '@shared/data/types/agent'
import type { Prompt } from '@shared/data/types/prompt'

import { agentAdapter } from './agentAdapter'
import { promptAdapter } from './promptAdapter'
import { skillAdapter } from './skillAdapter'

function compareItems(a: ResourceItem, b: ResourceItem, sort: SortKey): number {
  if (sort === 'name') return a.name.localeCompare(b.name, 'zh')
  const aKey = sort === 'createdAt' ? a.createdAt : a.updatedAt
  const bKey = sort === 'createdAt' ? b.createdAt : b.updatedAt
  return bKey.localeCompare(aKey)
}

export interface UseResourceLibraryOptions {
  resourceType: ResourceType
  search: string
  sort: SortKey
}

export interface UseResourceLibraryResult {
  resources: ResourceItem[]
  allResources: ResourceItem[]
  isLoading: boolean
  isRefreshing: boolean
  error?: Error
  refetch: () => void
}

export function useResourceLibrary({
  resourceType,
  search,
  sort
}: UseResourceLibraryOptions): UseResourceLibraryResult {
  const { t } = useTranslation()

  const trimmedSearch = search.trim() || undefined
  const isAgent = resourceType === 'agent'
  const isSkill = resourceType === 'skill'
  const isPrompt = resourceType === 'prompt'

  // Agent search stays server-side so matching spans the full database, not only the
  // current page. The main service resolves the builtin fallback description for this predicate.
  const agents = agentAdapter.useList({ enabled: isAgent, search: isAgent ? trimmedSearch : undefined })
  const baseSkills = skillAdapter.useList({ enabled: isSkill })
  const skills = skillAdapter.useList({ enabled: isSkill, search: isSkill ? trimmedSearch : undefined })
  const prompts = promptAdapter.useList({ enabled: isPrompt, search: isPrompt ? trimmedSearch : undefined })

  const buildAgentItem = useCallback(
    (a: AgentDetail): ResourceItem => {
      return {
        id: a.id,
        type: 'agent',
        name: a.name ?? '',
        description: getAgentDescriptionForDisplay(a, t),
        avatar: getAgentAvatarFromConfiguration(a.configuration, undefined, a.id),
        avatarSrc: a.avatarSrc,
        model: a.modelName ?? undefined,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
        raw: a
      }
    },
    [t]
  )

  const buildSkillItem = useCallback((s: InstalledSkill): ResourceItem => {
    return {
      id: s.id,
      type: 'skill',
      name: s.name,
      description: s.description ?? '',
      // No emoji on InstalledSkill — fall back to the lightning glyph.
      avatar: '⚡',
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      raw: s
    }
  }, [])

  const buildPromptItem = useCallback((p: Prompt): ResourceItem => {
    return {
      id: p.id,
      type: 'prompt',
      name: p.title,
      description: p.content.replace(/\s+/g, ' ').trim(),
      avatar: 'Aa',
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      raw: p
    }
  }, [])

  const allResources = useMemo<ResourceItem[]>(() => {
    if (isAgent) return agents.data.map(buildAgentItem)
    if (isPrompt) return prompts.data.map(buildPromptItem)
    return baseSkills.data.map(buildSkillItem)
  }, [isAgent, isPrompt, agents.data, baseSkills.data, prompts.data, buildAgentItem, buildSkillItem, buildPromptItem])

  const agentItems = useMemo(() => agents.data.map(buildAgentItem), [agents.data, buildAgentItem])
  const skillItems = useMemo(() => skills.data.map(buildSkillItem), [skills.data, buildSkillItem])
  const promptItems = useMemo(() => prompts.data.map(buildPromptItem), [prompts.data, buildPromptItem])

  const resources = useMemo<ResourceItem[]>(() => {
    let list: ResourceItem[]
    if (isAgent) list = agentItems
    else if (isPrompt) list = promptItems
    else list = skillItems

    return [...list].sort((a, b) => compareItems(a, b, sort))
  }, [isAgent, isPrompt, agentItems, promptItems, skillItems, sort])

  const isLoading = isAgent ? agents.isLoading : isPrompt ? prompts.isLoading : baseSkills.isLoading || skills.isLoading
  const isRefreshing = isAgent
    ? agents.isRefreshing
    : isPrompt
      ? prompts.isRefreshing
      : baseSkills.isRefreshing || skills.isRefreshing
  const error = isAgent ? agents.error : isPrompt ? prompts.error : (baseSkills.error ?? skills.error)

  const agentsRefetch = agents.refetch
  const baseSkillsRefetch = baseSkills.refetch
  const skillsRefetch = skills.refetch
  const promptsRefetch = prompts.refetch

  const refetch = useCallback(() => {
    if (isAgent) {
      agentsRefetch()
    } else if (isPrompt) {
      promptsRefetch()
    } else {
      baseSkillsRefetch()
      skillsRefetch()
    }
  }, [isAgent, isPrompt, agentsRefetch, baseSkillsRefetch, skillsRefetch, promptsRefetch])

  return {
    resources,
    allResources,
    isLoading,
    isRefreshing,
    error,
    refetch
  }
}
