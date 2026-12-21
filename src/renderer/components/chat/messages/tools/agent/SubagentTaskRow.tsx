import { useTranslation } from 'react-i18next'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'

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
  const requestedModel =
    (canonicalTool?.kind === 'subagent' ? canonicalTool.model?.trim() : undefined) ||
    (input && typeof input === 'object' && 'model' in input && typeof input.model === 'string'
      ? input.model.trim()
      : '')
  const presentation = subagentStatus(hasError ? 'error' : status)

  return (
    <TaskStatusRow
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
