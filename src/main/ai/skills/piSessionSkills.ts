import { resolveAutomationAccess } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { automationPreferences } from '@main/services/plugins/builtinAgentPlugins'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'

import { isAutomationSkillAvailable } from './automationSkills'
import { skillService } from './SkillService'

export async function listPiSessionSkillSources(
  agent: AgentEntity,
  session: AgentSessionEntity,
  channelLinked: boolean
) {
  const [skills, workspaceSkillPaths] = await Promise.all([
    skillService.list({ agentId: agent.id }),
    skillService.listLocalSkillPaths(getSessionWorkingDirectory(session))
  ])
  const access = resolveAutomationAccess(agent, {
    channelLinked,
    ...automationPreferences()
  })
  const enabledSkills = skills.filter((skill) => skill.isEnabled && isAutomationSkillAvailable(skill, access))
  return { enabledSkills, workspaceSkillPaths }
}
