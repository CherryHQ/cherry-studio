import { type PreparedPluginSkillComponentEntry, skillService } from '@main/ai/skills/SkillService'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'

import type { ParsedPluginSkill } from '../package/parser'

export interface PluginSkillProjectionOverride {
  readonly sourceUrl?: string | null
  readonly namespace?: string | null
  readonly existingSkillId?: string | null
  readonly matchByProvenance?: boolean
}

export interface SyncPluginSkillsResult {
  readonly skillIds: readonly string[]
  readonly count: number
}

export interface PreparedPluginSkillsProjection extends SyncPluginSkillsResult {
  readonly projectedSkills: readonly InstalledSkill[]
  readonly componentEntries: readonly PreparedPluginSkillComponentEntry[]
  commit(): Promise<void>
  rollback(): Promise<void>
}

export async function preparePluginSkillsProjection(
  pluginId: string,
  skills: readonly ParsedPluginSkill[],
  sourceUrl: string | null,
  enabled: boolean,
  skillOverrides?: ReadonlyMap<string, PluginSkillProjectionOverride>,
  options?: { readonly deferRollbackMirrorRelink?: boolean }
): Promise<PreparedPluginSkillsProjection> {
  const prepared = await skillService.preparePluginSkillsSync(
    pluginId,
    skills.map((skill) => {
      const override = skillOverrides?.get(skill.relativeDir) ?? skillOverrides?.get(skill.id)
      return {
        componentKey: skill.id,
        folderName: skill.id,
        relativeDir: skill.relativeDir,
        sourceDir: skill.absoluteDir,
        sourceUrl: override && override.sourceUrl !== undefined ? override.sourceUrl : sourceUrl,
        ...(override && override.namespace !== undefined ? { namespace: override.namespace } : {}),
        ...(override && override.existingSkillId !== undefined ? { existingSkillId: override.existingSkillId } : {}),
        ...(override?.matchByProvenance ? { matchByProvenance: true } : {})
      }
    }),
    enabled,
    options
  )
  return {
    skillIds: prepared.skills.map((s) => s.id),
    projectedSkills: prepared.skills,
    componentEntries: prepared.componentEntries,
    count: prepared.skills.length,
    commit: () => prepared.commit(),
    rollback: () => prepared.rollback()
  }
}

export async function relinkPluginSkillsMirrors(pluginId: string): Promise<void> {
  await skillService.relinkPluginSkillMirrors(pluginId)
}

/**
 * Projects a plugin package's discovered skills into `SkillService` (`agent_global_skill`
 * metadata backed directly by `Data/PluginsPackages/` + Claude/external mirror).
 */
export async function syncPluginSkillsProjection(
  pluginId: string,
  skills: readonly ParsedPluginSkill[],
  sourceUrl: string | null,
  enabled: boolean
): Promise<SyncPluginSkillsResult> {
  const prepared = await preparePluginSkillsProjection(pluginId, skills, sourceUrl, enabled)
  try {
    await prepared.commit()
    return { skillIds: prepared.skillIds, count: prepared.count }
  } catch (error) {
    await prepared.rollback()
    throw error
  }
}

export async function setPluginSkillsProjectionEnabled(pluginId: string, enabled: boolean): Promise<void> {
  await skillService.setPluginSkillsEnabled(pluginId, enabled)
}

export async function removePluginSkillsProjection(pluginId: string): Promise<void> {
  await skillService.removePluginSkills(pluginId)
}
