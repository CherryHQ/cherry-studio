import path from 'node:path'

import { buildSkillCommandPrompt } from '@cherrystudio/agent-runtime'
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
import { findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import { isAgentSkillName, parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta, type ComposerMessageToken } from '@shared/data/types/uiParts'

import { resolveLinkedNotifyChannel } from './linkedNotifyChannel'
import { runtimeDriverRegistry } from './registry'

const SKILL_PREFIX = 'skill:'
type SkillWhitelist = readonly string[] | 'all'

export async function withRuntimeSkillPrompt(
  sessionId: string,
  message: AgentSessionMessageEntity,
  options?: { allowedSkillNames?: SkillWhitelist }
) {
  const parts = message.data.parts
  if (!parts || message.delivery) return message
  const firstIndex = parts.findIndex((part) => part.type === 'text')
  const first = parts[firstIndex]
  if (first?.type !== 'text') return message
  const invocation = parseAgentSlashCommand(first.text)
  const leadingSkill = invocation && isAgentSkillName(invocation.name) ? invocation : undefined
  const tokensByPart = parts.map((part) =>
    part.type === 'text'
      ? readCherryMeta(part)?.composer?.tokens.filter(
          ({ kind, id }) =>
            kind === 'skill' &&
            id.startsWith(SKILL_PREFIX) &&
            id.length > SKILL_PREFIX.length &&
            !id.startsWith('skill:/')
        )
      : undefined
  )
  const hasListChips = tokensByPart.some((tokens) => tokens?.length)
  // Claude supplies options and lets the SDK handle typed slash commands.
  if (!hasListChips && (options !== undefined || !leadingSkill)) return message

  const session = agentSessionService.getById(sessionId)
  const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
  if (!agent) return message
  let result = parts
  if (hasListChips && (agent.type === 'pi-durable' || agent.type === 'claude-code')) {
    result = await expandListChips(parts, tokensByPart, agent, session, options?.allowedSkillNames)
  }

  if (leadingSkill && (agent.type === 'pi-durable' || agent.type === 'local')) {
    const catalog = await runtimeDriverRegistry.getAgentSessionDriver(agent.type)?.commands?.({ agent, session })
    const skill = (await catalog?.listOffline?.())?.find(({ name }) => name === leadingSkill.name)
    const leadingPart = result[firstIndex]
    if (skill && leadingPart.type === 'text') {
      const expandedInvocation = leadingPart === first ? leadingSkill : parseAgentSlashCommand(leadingPart.text)
      if (expandedInvocation?.name === leadingSkill.name) {
        const text = buildSkillCommandPrompt(skill.skillPath, expandedInvocation.args)
        if (result === parts) result = [...parts]
        result[firstIndex] = { ...leadingPart, text }
      }
    }
  }

  return result === parts ? message : { ...message, data: { ...message.data, parts: result } }
}

async function expandListChips(
  parts: CherryMessagePart[],
  tokensByPart: (ComposerMessageToken[] | undefined)[],
  agent: AgentEntity,
  session: AgentSessionEntity,
  allowedSkillNames: SkillWhitelist | undefined
) {
  const claude = agent.type === 'claude-code'
  if (claude && (!allowedSkillNames || allowedSkillNames.length === 0)) return parts

  const sealed = resolveAgentCapabilities(agent).environment === 'sealed'
  const builtinRole = agent.configuration?.builtin_role
  const bundledNames = builtinRole && loadBuiltinAgentDefinition(builtinRole)?.skills
  const pluginDir = bundledNames?.length && builtinRole ? getBuiltinAgentPluginDirectory(builtinRole) : undefined
  const sources =
    !sealed && session.workspace?.path
      ? await listPiSessionSkillSources(agent, session, resolveLinkedNotifyChannel(session.id, agent.id) !== null)
      : undefined

  let result = parts
  for (const [index, part] of parts.entries()) {
    const tokens = tokensByPart[index]
    if (part.type !== 'text' || !tokens?.length) continue

    let cursor = 0
    let text = ''
    for (const token of tokens.sort((a, b) => a.textOffset - b.textOffset || a.index - b.index)) {
      const { promptText, textOffset } = token
      if (
        !promptText ||
        !Number.isInteger(textOffset) ||
        textOffset < cursor ||
        !part.text.startsWith(promptText, textOffset)
      ) {
        continue
      }

      const folderName = token.id.slice(SKILL_PREFIX.length)
      const allowedName = sealed ? `${BUILTIN_AGENT_PLUGIN_NAME}:${folderName}` : folderName
      if (claude && allowedSkillNames !== 'all' && !allowedSkillNames?.includes(allowedName)) continue
      const managed = sources?.enabledSkills.find((skill) => skill.folderName === folderName)
      const workspaceDir = sources?.workspaceSkillPaths.find((dir) => path.basename(dir) === folderName)
      const bundledDir =
        pluginDir && bundledNames?.includes(folderName) ? path.join(pluginDir, 'skills', folderName) : undefined
      const skillDir = managed ? skillService.getInstalledSkillDirectory(managed) : (workspaceDir ?? bundledDir)
      if (!skillDir) continue
      const descriptor = await findSkillMdPath(skillDir)
      if (!descriptor) continue
      if (claude) {
        try {
          const metadata = await parseSkillMetadata(skillDir, folderName, 'skills', { calculateSize: false })
          if (metadata.disableModelInvocation !== true) continue
        } catch {
          continue
        }
      }

      text += part.text.slice(cursor, textOffset) + buildSkillCommandPrompt(descriptor, '')
      cursor = textOffset + promptText.length
    }

    if (cursor > 0) {
      if (result === parts) result = [...parts]
      result[index] = { ...part, text: text + part.text.slice(cursor) }
    }
  }
  return result
}
