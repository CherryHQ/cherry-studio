import { type CanonicalToolCall, isPlainRecord, nonEmptyString } from '@cherrystudio/agent-runtime/tools'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import { deriveCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import { AssistantAvatarImage, AvatarGlyph } from './AssistantAvatarImage'

export interface SubagentAvatarIdentity {
  readonly agentId?: string
  readonly role?: string
}

export function extractSubagentAvatarIdentity(
  input?: unknown,
  canonicalTool?: CanonicalToolCall
): SubagentAvatarIdentity {
  const args: Record<string, unknown> = isPlainRecord(input) ? input : {}
  const subagent = canonicalTool?.kind === 'subagent' ? canonicalTool : undefined
  return {
    agentId: nonEmptyString(args.agentId ?? args.agent_id),
    role: nonEmptyString(subagent?.subagentType ?? args.subagent_type)
  }
}

function ResolvedSubagentAvatar({
  agentId,
  role,
  fallback,
  size
}: {
  agentId?: string
  role?: string
  fallback: string
  size: number
}) {
  const { agents } = useAgents({ includeDisabledLocal: true })
  const named = !agentId && role ? agents.filter((agent) => agent.name === role) : []
  const agent = agentId ? agents.find((agent) => agent.id === agentId) : named.length === 1 ? named[0] : undefined
  const emoji = agent ? getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id) : fallback
  return (
    <AssistantAvatarImage
      src={agent?.avatarSrc}
      alt=""
      size={size}
      className="rounded-full object-cover"
      fallback={<AvatarGlyph emoji={emoji} size={size} />}
    />
  )
}

export function SubagentAvatar({
  toolCallId,
  title,
  agentId,
  role,
  size = 16,
  className
}: {
  toolCallId?: string
  title?: string
  agentId?: string
  role?: string
  size?: number
  className?: string
}) {
  const fallback = deriveCherryIpAvatar(toolCallId || title || '')
  return (
    <span
      aria-hidden="true"
      className={cn('flex shrink-0 items-center justify-center', className)}
      style={{ width: size, height: size }}>
      {agentId || role ? (
        <ResolvedSubagentAvatar agentId={agentId} role={role} fallback={fallback} size={size} />
      ) : (
        <AvatarGlyph emoji={fallback} size={size} />
      )}
    </span>
  )
}
