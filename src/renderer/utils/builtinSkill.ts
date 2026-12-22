import type { TFunction } from 'i18next'

import type { InstalledSkill } from '@shared/types/skill'

export function builtinSkillDescriptionKey(skillId: string): string {
  return `agent.skills.builtin.${skillId.toLowerCase()}.description`
}

export function getBuiltinSkillDescription(
  skillId: string,
  fallbackDescription: string | null | undefined,
  t: TFunction
): string | undefined {
  if (!fallbackDescription) return fallbackDescription ?? undefined
  return t(builtinSkillDescriptionKey(skillId), { defaultValue: fallbackDescription })
}

export function getSkillDescriptionForDisplay(
  skill: Pick<InstalledSkill, 'source' | 'folderName' | 'description'>,
  t: TFunction
): string {
  if (skill.source !== 'builtin') return skill.description ?? ''
  return getBuiltinSkillDescription(skill.folderName, skill.description, t) ?? ''
}
