import path from 'node:path'

import type { Options } from '@anthropic-ai/claude-agent-sdk'

import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { BUILTIN_AGENT_PLUGIN_NAME } from '@main/ai/agents/builtin/builtinAgentDefinition'
import {
  getBuiltinAgentPluginDirectory,
  loadBuiltinAgentDefinition
} from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import { listPiSessionSkillSources } from '@main/ai/skills/piSessionSkills'
import { skillService } from '@main/ai/skills/SkillService'
import { enabledRoleSkills } from '@main/services/plugins/builtinAgentPlugins'
import { findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { resolveLinkedNotifyChannel } from '../linkedNotifyChannel'
import { expandComposerSkillChips, type SkillChipDescriptorResolver } from '../skillCommands'

/**
 * Expand user-selected composer skill chips into direct `SKILL.md` read instructions when the
 * active Claude skill declares `disable-model-invocation: true`, leaving ordinary skills as prose
 * so they continue using the native `Skill` tool.
 */
export function expandClaudeSkillChips(
  sessionId: string,
  message: AgentSessionMessageEntity,
  allowedSkillNames: Options['skills']
): Promise<AgentSessionMessageEntity> {
  return expandComposerSkillChips(message, () => createClaudeSkillChipResolver(sessionId, allowedSkillNames))
}

async function createClaudeSkillChipResolver(
  sessionId: string,
  allowedSkillNames: Options['skills']
): Promise<SkillChipDescriptorResolver | undefined> {
  if (!allowedSkillNames || allowedSkillNames.length === 0) return undefined

  const session = agentSessionService.getById(sessionId)
  const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
  if (!agent || agent.type !== 'claude-code') return undefined

  const sealed = resolveAgentCapabilities(agent).environment === 'sealed'
  const builtinRole = agent.configuration?.builtin_role
  const bundledNames = builtinRole && enabledRoleSkills(loadBuiltinAgentDefinition(builtinRole)?.skills)
  const pluginDir = bundledNames?.length && builtinRole ? getBuiltinAgentPluginDirectory(builtinRole) : undefined
  const sources =
    !sealed && session.workspace?.path
      ? await listPiSessionSkillSources(agent, session, resolveLinkedNotifyChannel(session.id, agent.id) !== null)
      : undefined

  return async (folderName) => {
    const allowedName = sealed ? `${BUILTIN_AGENT_PLUGIN_NAME}:${folderName}` : folderName
    if (allowedSkillNames !== 'all' && !allowedSkillNames.includes(allowedName)) return undefined

    const bundledDir =
      pluginDir && bundledNames?.includes(folderName) ? path.join(pluginDir, 'skills', folderName) : undefined
    const managed = sources?.enabledSkills.find((skill) => skill.folderName === folderName)
    const workspaceDir = sources?.workspaceSkillPaths.find((dir) => path.basename(dir) === folderName)
    const skillDir = bundledDir ?? (managed ? skillService.getInstalledSkillDirectory(managed) : workspaceDir)
    if (!skillDir) return undefined

    const descriptor = await findSkillMdPath(skillDir)
    if (!descriptor) return undefined

    try {
      const metadata = await parseSkillMetadata(skillDir, folderName, 'skills', { calculateSize: false })
      if (metadata.disableModelInvocation !== true) return undefined
    } catch {
      return undefined
    }

    return descriptor
  }
}
