import { agentChannelService } from '@data/services/AgentChannelService'
import { resolveAutomationAccess } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { automationPreferences } from '@main/services/plugins/builtinAgentPlugins'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'

import { isAutomationSkillAvailable } from './automationSkills'
import { skillService } from './SkillService'

export type SessionSkillAgent = Pick<AgentEntity, 'id' | 'configuration' | 'disabledTools'> &
  Partial<Pick<AgentEntity, 'type' | 'localRuntime'>>

export interface SessionSkillOptions {
  readonly channelLinked?: boolean
  readonly sessionId?: string
  readonly headless?: boolean
}

function isSessionChannelLinked(options: SessionSkillOptions): boolean {
  if (options.channelLinked !== undefined) return options.channelLinked
  if (!options.sessionId) return false
  try {
    return Boolean(agentChannelService.findBySessionId(options.sessionId))
  } catch {
    return false
  }
}

/**
 * Filter config-eligible skills down to the set usable in an active session across all runtimes
 * (`claude-code`, `pi-durable`, and `local`).
 */
export function filterSessionEnabledSkills(
  skills: readonly InstalledSkill[],
  agent: SessionSkillAgent,
  options: SessionSkillOptions = {}
): InstalledSkill[] {
  const access = options.headless
    ? { browser: false, computer: false }
    : resolveAutomationAccess(agent, {
        channelLinked: isSessionChannelLinked(options),
        ...automationPreferences()
      })
  return skills.filter((skill) => skill.isEnabled && isAutomationSkillAvailable(skill, access))
}

/** List session-eligible skills asynchronously (used by session startup across all runtimes). */
export async function listSessionEnabledSkills(
  agent: SessionSkillAgent,
  options: SessionSkillOptions = {}
): Promise<InstalledSkill[]> {
  const skills = await skillService.list({ agentId: agent.id })
  return filterSessionEnabledSkills(skills, agent, options)
}

/** List session-eligible skills synchronously (used by signature checks during runtime reconcile). */
export function listSessionEnabledSkillsSync(agent: AgentEntity, options: SessionSkillOptions = {}): InstalledSkill[] {
  const skills = skillService.listSync({ agentId: agent.id }, agent)
  return filterSessionEnabledSkills(skills, agent, options)
}
