import { useTranslation } from 'react-i18next'

import { type CanonicalToolCall, isPlainRecord, nonEmptyString } from '@cherrystudio/agent-runtime/tools'
import { AssistantAvatarImage, AvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { deriveCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import { useOptionalIsAgentToolFlowActive } from '../../MessageListProvider'
import type { ToolInput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { TaskStatusRow } from '../shared/TaskStatusRow'

export interface SubagentTaskRowProps {
  toolCallId?: string
  toolName?: string
  title: string
  input?: ToolInput | Record<string, unknown>
  canonicalTool?: CanonicalToolCall
  status?: ToolStatus
  hasError?: boolean
  selected?: boolean
  onOpenFlow: () => void
}

function SubagentAvatar({ agentId, role, fallback }: { agentId?: string; role?: string; fallback: string }) {
  const { agents } = useAgents({ includeDisabledLocal: true })
  const named = !agentId && role ? agents.filter((agent) => agent.name === role) : []
  const agent = agentId ? agents.find((agent) => agent.id === agentId) : named.length === 1 ? named[0] : undefined
  const emoji = agent ? getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id) : fallback
  return (
    <AssistantAvatarImage
      src={agent?.avatarSrc}
      alt=""
      size={16}
      className="rounded-full object-cover"
      fallback={<AvatarGlyph emoji={emoji} size={16} />}
    />
  )
}

export function SubagentTaskRow({
  toolCallId,
  input,
  canonicalTool,
  status,
  hasError = false,
  title,
  selected,
  onOpenFlow
}: SubagentTaskRowProps) {
  const { t } = useTranslation()
  const isToolFlowActive = useOptionalIsAgentToolFlowActive()
  const isSelected = selected ?? (toolCallId ? (isToolFlowActive?.(toolCallId) ?? false) : false)
  const args: Record<string, unknown> = isPlainRecord(input) ? input : {}
  const subagent = canonicalTool?.kind === 'subagent' ? canonicalTool : undefined
  const agentId = nonEmptyString(args.agentId ?? args.agent_id)
  const role = nonEmptyString(subagent?.subagentType ?? args.subagent_type)
  const fallback = deriveCherryIpAvatar(toolCallId || title)
  const requestedModel = nonEmptyString(subagent?.model) ?? nonEmptyString(args.model)
  const presentation = subagentStatus(hasError ? 'error' : status)

  return (
    <TaskStatusRow
      leading={
        agentId || role ? (
          <SubagentAvatar agentId={agentId} role={role} fallback={fallback} />
        ) : (
          <AvatarGlyph emoji={fallback} size={16} />
        )
      }
      title={title}
      detail={requestedModel ? t('message.tools.subagent.requestedModel', { model: requestedModel }) : undefined}
      status={presentation.status}
      statusLabel={canonicalTool?.turnEnded ? t('local_agents.tool_result_unknown') : t(presentation.label)}
      hideStatusLabel={presentation.status === 'completed' && !canonicalTool?.turnEnded}
      selected={isSelected}
      onOpen={onOpenFlow}
    />
  )
}

function subagentStatus(status: ToolStatus | undefined) {
  switch (status) {
    case 'error':
      return { status: 'failed', label: 'message.tools.status.failed' } as const
    case 'cancelled':
      return { status: 'cancelled', label: 'message.tools.cancelled' } as const
    case 'invoking':
    case 'streaming':
      return { status: 'running', label: 'message.tools.status.running' } as const
    case 'pending':
      return { status: 'running', label: 'message.tools.pending' } as const
    case 'done':
      return { status: 'completed', label: 'common.completed' } as const
    default:
      return { status: 'pending', label: 'message.tools.pending' } as const
  }
}
