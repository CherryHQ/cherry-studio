import { buildSkillCommandPrompt } from '@cherrystudio/agent-runtime'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { isAgentSkillName, parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { runtimeDriverRegistry } from './registry'

export async function withRuntimeSkillPrompt(sessionId: string, message: AgentSessionMessageEntity) {
  const parts = message.data.parts
  const first = parts?.find((part) => part.type === 'text')
  if (!first || !parts || message.delivery) return message
  const invocation = parseAgentSlashCommand(first.text)
  if (!invocation || !isAgentSkillName(invocation.name)) return message

  const session = agentSessionService.getById(sessionId)
  const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
  if (!agent) return message
  const runtimeType = agentSessionContextService.resolveRuntimeType(sessionId, agent.type, message.id)
  const catalog = await runtimeDriverRegistry.getAgentSessionDriver(runtimeType)?.commands?.({ agent, session })
  const skill = (await catalog?.listOffline?.())?.find(({ name }) => name === invocation.name)
  if (!skill) return message
  const text = buildSkillCommandPrompt(skill.skillPath, invocation.args)
  return {
    ...message,
    data: { ...message.data, parts: parts.map((part) => (part === first ? { ...first, text } : part)) }
  }
}
