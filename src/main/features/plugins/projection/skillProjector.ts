import { skillService } from '@main/ai/skills/SkillService'

import type { ParsedPluginSkill } from '../package/parser'

export interface SyncPluginSkillsResult {
  readonly skillIds: readonly string[]
  readonly count: number
}

export interface PreparedPluginSkillsProjection extends SyncPluginSkillsResult {
  commit(): Promise<void>
  rollback(): Promise<void>
}

export async function preparePluginSkillsProjection(
  pluginId: string,
  skills: readonly ParsedPluginSkill[],
  sourceUrl: string | null,
  enabled: boolean
): Promise<PreparedPluginSkillsProjection> {
  const prepared = await skillService.preparePluginSkillsSync(
    pluginId,
    skills.map((skill) => ({
      folderName: skill.id,
      sourceDir: skill.absoluteDir,
      sourceUrl
    })),
    enabled
  )
  return {
    skillIds: prepared.skills.map((s) => s.id),
    count: prepared.skills.length,
    commit: () => prepared.commit(),
    rollback: () => prepared.rollback()
  }
}

/**
 * Projects a plugin package's discovered skills into `SkillService` (and therefore
 * `agent_global_skill` + managed `Data/Skills` + Claude mirror).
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
