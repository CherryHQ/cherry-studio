import type { InstalledSkill } from '@shared/data/types/agent'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

// Deterministic IDs emitted by deriveDeterministicPluginId() for standalone skill installs.
const STANDALONE_SKILL_WRAPPER_ID_RE = /^(?:cherryin|sub|skill(?:-(?:zip|local|system))?)(?:-[a-z0-9-]+)?-[a-f0-9]{8}$/

export function isStandaloneSkillWrapperId(pluginId?: string | null): boolean {
  return Boolean(pluginId && STANDALONE_SKILL_WRAPPER_ID_RE.test(pluginId))
}

export function isStandaloneSkillWrapperPlugin(
  item: Pick<PluginCatalogItem, 'id' | 'builtin' | 'manifestSource' | 'skills' | 'mcpServers'>
): boolean {
  if (item.builtin || (item.mcpServers?.length ?? 0) > 0 || (item.skills?.length ?? 0) !== 1) {
    return false
  }
  if (item.manifestSource !== undefined) {
    return item.manifestSource === 'SKILL.md'
  }
  return isStandaloneSkillWrapperId(item.id)
}

export function isTruePlugin(
  item: Pick<PluginCatalogItem, 'id' | 'builtin' | 'manifestSource' | 'skills' | 'mcpServers'>
): boolean {
  return !isStandaloneSkillWrapperPlugin(item)
}

export function isPluginManagedSkill(
  skill: Pick<InstalledSkill, 'source' | 'sourcePluginId'>,
  truePluginIds?: ReadonlySet<string>
): boolean {
  if (skill.sourcePluginId) {
    if (truePluginIds?.has(skill.sourcePluginId)) return true
    return !isStandaloneSkillWrapperId(skill.sourcePluginId)
  }
  return skill.source === 'plugin'
}

export function resolveEffectiveSkillSource(
  skill: Pick<InstalledSkill, 'source' | 'sourceUrl' | 'sourcePluginId'>
): InstalledSkill['source'] {
  const pluginId = skill.sourcePluginId
  if (pluginId && isStandaloneSkillWrapperId(pluginId)) {
    if (pluginId.startsWith('skill-system-')) return 'system'
    if (pluginId.startsWith('skill-local-') || pluginId.startsWith('skill-zip-')) return 'local'
    return 'marketplace'
  }
  return skill.source
}
