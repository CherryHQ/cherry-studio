import { ChevronRight, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { useOptionalIsAgentToolFlowActive } from '../../MessageListProvider'
import type { ToolInput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'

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
  const running = status === 'streaming' || status === 'invoking'
  const stopped = status === 'cancelled'
  const failed = hasError || status === 'error'
  const working = !failed && !stopped && (running || status === 'pending')
  const label = canonicalTool?.turnEnded
    ? t('local_agents.tool_result_unknown')
    : failed
      ? t('message.tools.status.failed')
      : running
        ? t('message.tools.status.running')
        : status === 'done'
          ? t('common.completed')
          : stopped
            ? t('message.tools.cancelled')
            : t('message.tools.pending')

  return (
    <Tooltip content={title} delay={600} asChild>
      <Button
        variant="ghost"
        aria-pressed={isSelected}
        onClick={onOpenFlow}
        className={cn(
          'h-8 w-full justify-start gap-1.5 rounded-md pr-2 pl-0 text-[13px] font-normal',
          (working || stopped) && 'text-muted-foreground',
          isSelected && 'bg-accent'
        )}>
        <Users aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className={cn('min-w-0 flex-1 truncate text-left', working && 'text-muted-foreground')}>{title}</span>
        {requestedModel && (
          <span className="max-w-[55%] truncate text-xs text-muted-foreground" title={requestedModel}>
            {t('message.tools.subagent.requestedModel', { model: requestedModel })}
          </span>
        )}
        {status === 'done' && !failed && !canonicalTool?.turnEnded ? (
          <span className="sr-only">{label}</span>
        ) : (
          <span
            className={cn(
              'shrink-0 text-xs',
              failed ? 'text-error' : working ? 'text-foreground-tertiary' : 'text-muted-foreground'
            )}>
            {label}
          </span>
        )}
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </Button>
    </Tooltip>
  )
}
