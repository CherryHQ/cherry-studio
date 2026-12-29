import { skillService, type PreparedPluginSkillsSync } from '@main/ai/skills/SkillService'

import type { ParsedPluginSkill } from '../package/parser'

export interface PluginSkillProjectionOverride {
  readonly sourceUrl?: string | null
  readonly namespace?: string | null
  readonly existingSkillId?: string | null
  readonly matchByProvenance?: boolean
  /** Checked digest of the staged tree; persisted as the baseline instead of hashing the live installed tree. */
  readonly expectedContentHash?: string
}

export async function preparePluginSkillsProjection(
  pluginId: string,
  skills: readonly ParsedPluginSkill[],
  sourceUrl: string | null,
  enabled: boolean,
  skillOverrides?: ReadonlyMap<string, PluginSkillProjectionOverride>,
  options?: { readonly deferRollbackMirrorRelink?: boolean }
): Promise<PreparedPluginSkillsSync> {
  return skillService.preparePluginSkillsSync(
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
        ...(override?.matchByProvenance ? { matchByProvenance: true } : {}),
        ...(override && override.expectedContentHash !== undefined
          ? { expectedContentHash: override.expectedContentHash }
          : {})
      }
    }),
    enabled,
    options
  )
}
