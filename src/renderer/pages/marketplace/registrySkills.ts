import type { RepositorySkillRegistry, SkillSearchResult } from '@shared/types/skill'
import {
  isGithubRepositoryPart,
  parseRepositorySkillSource,
  parseSkillSourceUrl,
  repositorySkillSource
} from '@shared/utils/skillMarketplace'

export const SKILL_REGISTRY_SOURCES = ['skills.sh', 'claude-plugins.dev', 'clawhub.ai'] as const
export type SkillRegistrySource = (typeof SKILL_REGISTRY_SOURCES)[number]

export type DisplayRegistryItem = SkillSearchResult & { readonly id: string; readonly supported: boolean }
export type RepositoryGroup = {
  id: string
  registry: RepositorySkillRegistry
  repository: string
  members: DisplayRegistryItem[]
}
export type RegistryEntry = DisplayRegistryItem | RepositoryGroup

export function skillKey(installSource: string) {
  return parseRepositorySkillSource(installSource)?.key ?? installSource
}

export function displaySkillAliasKeys(
  item: Pick<SkillSearchResult, 'sourceRegistry' | 'installSource' | 'name'>
): string[] {
  if (item.sourceRegistry !== 'skills.sh') return []
  const source = parseRepositorySkillSource(item.installSource)
  if (
    !source ||
    item.name === source.member ||
    !isGithubRepositoryPart(item.name) ||
    item.name.toLowerCase() !== source.member
  ) {
    return []
  }
  return [repositorySkillSource('skills.sh', source.repository.toLowerCase(), item.name)]
}

export function catalogEntries(items: SkillSearchResult[]): RegistryEntry[] {
  const entries: RegistryEntry[] = []
  const groups = new Map<string, RepositoryGroup>()
  const seen = new Set<string>()
  for (const item of items) {
    const parsed = parseSkillSourceUrl(item.sourceUrl ?? '')
    const supported = parsed?.installSource === item.installSource
    const source = parseRepositorySkillSource(item.installSource)
    if (item.sourceRegistry === 'skills.sh' && (!supported || !source)) continue
    const id = source?.key ?? item.installSource
    if (seen.has(id)) continue
    seen.add(id)
    const display = { ...item, id, supported }
    if (!supported || !source || source.registry !== item.sourceRegistry) {
      entries.push(display)
      continue
    }
    const { repository, registry } = source
    const key = registry + ':' + repository.toLowerCase()
    let group = groups.get(key)
    if (!group) {
      group = { id: key, registry, repository, members: [] }
      groups.set(key, group)
      entries.push(group)
    }
    group.members.push(display)
  }
  return entries.map((entry) => ('members' in entry && entry.members.length === 1 ? entry.members[0] : entry))
}

type RepositoryMember = Pick<SkillSearchResult, 'name' | 'installSource'> & {
  downloads?: number
  description?: string | null
  aliasInstallSources?: readonly string[]
}

export function repositoryMembers(group: RepositoryGroup, discovered: RepositoryMember[] = []) {
  const members = new Map<string, RepositoryMember>()
  const combined: RepositoryMember[] = [...group.members, ...discovered]
  for (const member of combined) {
    const key = skillKey(member.installSource)
    const aliasMatchKey = !members.has(key)
      ? member.aliasInstallSources?.map(skillKey).find((aliasKey) => members.has(aliasKey))
      : undefined
    const existingKey = aliasMatchKey ?? key
    const existing = members.get(existingKey)
    if (!existing) {
      members.set(key, member)
      continue
    }
    const aliases = new Set<string>([
      ...(existing.aliasInstallSources ?? []),
      ...(member.aliasInstallSources ?? []),
      ...(aliasMatchKey ? [existing.installSource] : [])
    ])
    const merged: RepositoryMember = {
      ...existing,
      ...(aliasMatchKey ? { name: member.name, installSource: member.installSource } : {}),
      ...(member.description ? { description: member.description } : {}),
      ...(aliases.size ? { aliasInstallSources: [...aliases] } : {})
    }
    if (aliasMatchKey) members.delete(aliasMatchKey)
    members.set(key, merged)
  }
  return Array.from(members, ([key, { name, installSource, description, downloads = 0, aliasInstallSources }]) => ({
    key,
    aliasKeys: [...new Set((aliasInstallSources ?? []).map(skillKey).filter((aliasKey) => aliasKey !== key))],
    name,
    installSource,
    downloads,
    description,
    directory: group.registry === 'claude-plugins.dev' ? parseRepositorySkillSource(installSource)?.member : undefined
  }))
}
