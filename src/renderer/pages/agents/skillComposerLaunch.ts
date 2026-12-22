import type { TFunction } from 'i18next'

import type { AgentComposerLaunchOptions } from '@renderer/components/composer/variants/AgentComposer'
import { agentSkillToComposerToken } from '@renderer/components/composer/variants/agentComposerTokens'
import { getSkillDescriptionForDisplay } from '@renderer/utils/builtinSkill'
import type { InstalledSkill } from '@shared/data/types/agent'

export const SKILL_INTENT_GUARD_TTL_MS = 5 * 60 * 1000

export type SkillComposerLaunch = Omit<AgentComposerLaunchOptions, 'onQueued' | 'onSent'> & { sessionId: string }

export function getSkillIntentGuardCacheKey(tabId: string): string {
  return `agent-skill-intent-${tabId}`
}

export function createSkillComposerLaunch(sessionId: string, skill: InstalledSkill, t: TFunction): SkillComposerLaunch {
  const skillToken = agentSkillToComposerToken({
    name: skill.name,
    filename: skill.folderName,
    description: getSkillDescriptionForDisplay(skill, t) || undefined
  })
  return {
    sessionId,
    initialDraft: {
      text: t('settings.skills.launchDraft', { name: skill.name }),
      tokens: [{ ...skillToken, index: 0, textOffset: 0 }]
    }
  }
}
