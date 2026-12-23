import path from 'node:path'

import { listPaSkills, resolveSessionAgentSettings } from '@data/services/paSettings'
import {
  resolveAgentMcpToolExposure,
  resolveAutomationAccess,
  resolveAgentCapabilities
} from '@main/ai/agents/builtin/builtinAgentCapabilities'
import {
  getBuiltinAgentPluginDirectory,
  loadBuiltinAgentDefinition
} from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import {
  allowsBuiltinSkill,
  automationPreferences,
  enabledRoleSkills
} from '@main/services/plugins/builtinAgentPlugins'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'

import { isAutomationSkillAvailable } from './automationSkills'
import { skillService } from './SkillService'

export function piRoleSkillPaths(agent: Pick<AgentEntity, 'configuration'>) {
  const role = agent.configuration?.builtin_role
  const pluginDir = role && getBuiltinAgentPluginDirectory(role)
  if (!role || !pluginDir) return []
  return enabledRoleSkills(loadBuiltinAgentDefinition(role)?.skills).map((name) => path.join(pluginDir, 'skills', name))
}

export async function listPiSessionSkillSources(
  source: AgentEntity,
  session: AgentSessionEntity,
  channelLinked: boolean,
  shared?: ReturnType<typeof resolveSessionAgentSettings>['settings']
) {
  const { agent, settings } = shared
    ? { agent: source, settings: shared }
    : resolveSessionAgentSettings(session.id, source)
  if (resolveAgentCapabilities(agent).environment === 'sealed') return { enabledSkills: [], workspaceSkillPaths: [] }
  const hostTools = settings && resolveAgentMcpToolExposure(agent, { channelLinked }).hostTools
  const [skills, workspaceSkillPaths] = await Promise.all([
    settings
      ? listPaSkills(settings.agentId).filter((skill) => allowsBuiltinSkill(skill, agent.disabledTools, hostTools))
      : skillService.list({ agentId: agent.id }),
    skillService.listLocalSkillPaths(getSessionWorkingDirectory(session))
  ])
  const access = resolveAutomationAccess(agent, {
    channelLinked,
    ...automationPreferences()
  })
  const enabledSkills = skills.filter((skill) => skill.isEnabled && isAutomationSkillAvailable(skill, access))
  return { enabledSkills, workspaceSkillPaths }
}
