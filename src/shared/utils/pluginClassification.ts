import type { InstalledSkill } from '@shared/data/types/agent'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import { isHttpUrl } from '@shared/utils/httpUrl'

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

export interface SkillOwnershipContext {
  readonly truePluginIds?: ReadonlySet<string>
  readonly standaloneWrapperIds?: ReadonlySet<string>
  readonly localStandaloneWrapperIds?: ReadonlySet<string>
}

function isReadonlySet(value: ReadonlySet<string> | SkillOwnershipContext): value is ReadonlySet<string> {
  return typeof (value as ReadonlySet<string>).has === 'function'
}

export function isPluginManagedSkill(
  skill: Pick<InstalledSkill, 'source' | 'sourcePluginId'>,
  context?: ReadonlySet<string> | SkillOwnershipContext
): boolean {
  if (skill.sourcePluginId) {
    if (context) {
      if (isReadonlySet(context)) {
        return context.has(skill.sourcePluginId) || !isStandaloneSkillWrapperId(skill.sourcePluginId)
      }
      if (context.standaloneWrapperIds) {
        return !context.standaloneWrapperIds.has(skill.sourcePluginId)
      }
      if (context.truePluginIds?.has(skill.sourcePluginId)) return true
      return true
    }
    // Fail closed when live plugin membership has not been resolved.
    return true
  }
  return skill.source === 'plugin'
}

export function resolveEffectiveSkillSource(
  skill: Pick<InstalledSkill, 'source' | 'sourceUrl' | 'sourcePluginId'> & Partial<Pick<InstalledSkill, 'namespace'>>,
  context?: ReadonlySet<string> | SkillOwnershipContext
): InstalledSkill['source'] {
  const pluginId = skill.sourcePluginId
  if (!pluginId) return skill.source

  const ownership = context && isReadonlySet(context) ? { localStandaloneWrapperIds: context } : context
  if (ownership?.truePluginIds?.has(pluginId)) return skill.source
  if (ownership?.localStandaloneWrapperIds?.has(pluginId)) {
    // System imports retain their discovery namespace; folder installs use the plugin ID.
    if (
      isStandaloneSkillWrapperId(pluginId) &&
      pluginId.startsWith('skill-system-') &&
      skill.namespace &&
      skill.namespace !== pluginId
    )
      return 'system'
    return 'local'
  }
  const isConfirmedWrapper = ownership?.standaloneWrapperIds?.has(pluginId)
  if (isConfirmedWrapper === false) return skill.source
  const hasWrapperId = isStandaloneSkillWrapperId(pluginId)
  if (hasWrapperId) {
    // System imports retain their discovery namespace; local installs can use a name-shaped ID.
    if (pluginId.startsWith('skill-system-')) {
      if (skill.namespace !== pluginId) return 'system'
    } else if (pluginId.startsWith('skill-local-') || pluginId.startsWith('skill-zip-')) {
      return 'local'
    }
  }
  // Catalog-confirmed ZIP installs can use the skill name as their ID.
  if ((isConfirmedWrapper || hasWrapperId) && skill.sourceUrl && !isHttpUrl(skill.sourceUrl)) return 'local'
  return hasWrapperId ? 'marketplace' : skill.source
}
