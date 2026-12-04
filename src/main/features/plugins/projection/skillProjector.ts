import { skillService } from '@main/ai/skills/SkillService'

import type { ParsedPluginSkill } from '../package/parser'

export interface SyncPluginSkillsResult {
  readonly skillIds: readonly string[]
  readonly count: number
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
  const installed = await skillService.syncPluginSkills(
    pluginId,
    skills.map((skill) => ({
      folderName: skill.id,
      sourceDir: skill.absoluteDir,
      sourceUrl
    })),
    enabled
  )
  return {
    skillIds: installed.map((s) => s.id),
    count: installed.length
  }
}

export async function setPluginSkillsProjectionEnabled(pluginId: string, enabled: boolean): Promise<void> {
  await skillService.setPluginSkillsEnabled(pluginId, enabled)
}

export async function removePluginSkillsProjection(pluginId: string): Promise<void> {
  await skillService.removePluginSkills(pluginId)
}
