import path from 'node:path'

import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import {
  getBuiltinAgentPluginDirectory,
  loadBuiltinAgentDefinition
} from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import { enabledRoleSkills } from '@main/services/plugins/builtinAgentPlugins'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'

import { listSessionEnabledSkills } from './sessionSkills'
import { skillService } from './SkillService'

export function piRoleSkillPaths(agent: Pick<AgentEntity, 'configuration'>) {
  const role = agent.configuration?.builtin_role
  const pluginDir = role && getBuiltinAgentPluginDirectory(role)
  if (!role || !pluginDir) return []
  return enabledRoleSkills(loadBuiltinAgentDefinition(role)?.skills).map((name) => path.join(pluginDir, 'skills', name))
}

export async function listPiSessionSkillSources(
  agent: AgentEntity,
  session: AgentSessionEntity,
  channelLinked: boolean
) {
  if (resolveAgentCapabilities(agent).environment === 'sealed') return { enabledSkills: [], workspaceSkillPaths: [] }
  const [enabledSkills, workspaceSkillPaths] = await Promise.all([
    listSessionEnabledSkills(agent, { channelLinked }),
    skillService.listLocalSkillPaths(getSessionWorkingDirectory(session))
  ])
  return { enabledSkills, workspaceSkillPaths }
}
