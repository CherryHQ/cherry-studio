import { buildSkillCommandPrompt } from '@cherrystudio/agent-runtime'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { isAgentSkillName, parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import { readCherryMeta } from '@shared/data/types/uiParts'

import { runtimeDriverRegistry } from './registry'

const SKILL_PREFIX = 'skill:'

export type SkillChipDescriptorResolver = (folderName: string) => Promise<string | undefined>

export async function expandComposerSkillChips(
  message: AgentSessionMessageEntity,
  createResolver: () => Promise<SkillChipDescriptorResolver | undefined>,
  formatPrompt: (descriptor: string) => string = (descriptor) => buildSkillCommandPrompt(descriptor, '')
): Promise<AgentSessionMessageEntity> {
  const parts = message.data.parts
  if (!parts || message.delivery) return message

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
  if (!tokensByPart.some((tokens) => tokens?.length)) return message

  const resolveDescriptor = await createResolver()
  if (!resolveDescriptor) return message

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

      const descriptor = await resolveDescriptor(token.id.slice(SKILL_PREFIX.length))
      if (!descriptor) continue

      text += part.text.slice(cursor, textOffset) + formatPrompt(descriptor)
      cursor = textOffset + promptText.length
    }

    if (cursor > 0) {
      if (result === parts) result = [...parts]
      result[index] = { ...part, text: text + part.text.slice(cursor) }
    }
  }

  return result === parts ? message : { ...message, data: { ...message.data, parts: result } }
}

export async function withRuntimeSkillPrompt(
  sessionId: string,
  message: AgentSessionMessageEntity
): Promise<AgentSessionMessageEntity> {
  const parts = message.data.parts
  const first = parts?.find((part) => part.type === 'text')
  if (!first || !parts || message.delivery) return message
  const invocation = parseAgentSlashCommand(first.text)
  if (!invocation || !isAgentSkillName(invocation.name)) return message

  const session = agentSessionService.getById(sessionId)
  const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
  if (!agent) return message
  const catalog = await runtimeDriverRegistry.getAgentSessionDriver(agent.type)?.commands?.({ agent, session })
  const skill = (await catalog?.listOffline?.())?.find(({ name }) => name === invocation.name)
  if (!skill) return message
  const text = buildSkillCommandPrompt(skill.skillPath, invocation.args)
  return {
    ...message,
    data: { ...message.data, parts: parts.map((part) => (part === first ? { ...first, text } : part)) }
  }
}
