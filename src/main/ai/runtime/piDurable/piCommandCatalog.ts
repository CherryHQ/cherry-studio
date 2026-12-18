import path from 'node:path'

import { application } from '@application'
import { type RuntimeSkillCommand, skillCommand } from '@cherrystudio/agent-runtime'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import {
  getBuiltinAgentPluginDirectory,
  loadBuiltinAgentDefinition
} from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import { listPiSessionSkillSources } from '@main/ai/skills/piSessionSkills'
import { skillService } from '@main/ai/skills/SkillService'
import { enabledRoleSkills } from '@main/services/plugins/builtinAgentPlugins'
import { findSkillMdPath } from '@main/utils/markdownParser'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'

import { resolveLinkedNotifyChannel } from '../linkedNotifyChannel'
import { expandComposerSkillChips, type SkillChipDescriptorResolver, withRuntimeSkillPrompt } from '../skillCommands'
import type { RuntimeCommandContext } from '../types'
import { loadPiSdk } from './piSdk'

/** Expand explicit composer skill chips and leading `/skill:<name>` prompts for Pi Durable turns. */
export async function expandPiSkillPrompt(
  sessionId: string,
  message: AgentSessionMessageEntity
): Promise<AgentSessionMessageEntity> {
  const expanded = await expandComposerSkillChips(message, () => createPiSkillChipResolver(sessionId))
  return withRuntimeSkillPrompt(sessionId, expanded)
}

async function createPiSkillChipResolver(sessionId: string): Promise<SkillChipDescriptorResolver | undefined> {
  const session = agentSessionService.getById(sessionId)
  const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
  if (!agent || agent.type !== 'pi-durable') return undefined

  const sealed = resolveAgentCapabilities(agent).environment === 'sealed'
  const builtinRole = agent.configuration?.builtin_role
  const bundledNames = builtinRole && enabledRoleSkills(loadBuiltinAgentDefinition(builtinRole)?.skills)
  const pluginDir = bundledNames?.length && builtinRole ? getBuiltinAgentPluginDirectory(builtinRole) : undefined
  const sources =
    !sealed && session.workspace?.path
      ? await listPiSessionSkillSources(agent, session, resolveLinkedNotifyChannel(session.id, agent.id) !== null)
      : undefined

  return async (folderName) => {
    const bundledDir =
      pluginDir && bundledNames?.includes(folderName) ? path.join(pluginDir, 'skills', folderName) : undefined
    const managed = sources?.enabledSkills.find((skill) => skill.folderName === folderName)
    const workspaceDir = sources?.workspaceSkillPaths.find((dir) => path.basename(dir) === folderName)
    const skillDir = bundledDir ?? (managed ? skillService.getInstalledSkillDirectory(managed) : workspaceDir)
    if (!skillDir) return undefined
    return (await findSkillMdPath(skillDir)) ?? undefined
  }
}

export async function listPiSkillCommands({ agent, session }: RuntimeCommandContext): Promise<RuntimeSkillCommand[]> {
  if (agent.type === 'pi-durable' && resolveAgentCapabilities(agent).environment === 'sealed') return []

  const cwd = getSessionWorkingDirectory(session)
  const { enabledSkills, workspaceSkillPaths } = await listPiSessionSkillSources(
    agent,
    session,
    resolveLinkedNotifyChannel(session.id, agent.id) !== null
  )
  const skillPaths = [
    ...enabledSkills.map((skill) => skillService.getInstalledSkillDirectory(skill)),
    ...workspaceSkillPaths
  ]
  if (skillPaths.length === 0) return []
  const { loadSkills } = await loadPiSdk()
  return loadSkills({
    cwd,
    agentDir: application.getPath('feature.agents.pi.root'),
    skillPaths,
    includeDefaults: false
  }).skills.flatMap((skill) => {
    const command = skillCommand(skill)
    return command ? [command] : []
  })
}

export function piCommandCapabilities(context: RuntimeCommandContext) {
  return {
    listOffline: () => (context.session.workspace?.path ? listPiSkillCommands(context) : Promise.resolve([]))
  }
}
