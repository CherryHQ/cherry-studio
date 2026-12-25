import { automationPlugins } from '@main/services/plugins/builtinAgentPlugins'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'

export function isAutomationSkillAvailable(
  skill: Pick<InstalledSkill, 'source' | 'folderName'>,
  access: { browser: boolean; computer: boolean }
): boolean {
  if (skill.source !== 'builtin') return true
  const owner = automationPlugins.find((plugin) =>
    plugin.skills.some((folder) => folder === skill.folderName.toLowerCase())
  )
  return !owner || access[owner.surface]
}
