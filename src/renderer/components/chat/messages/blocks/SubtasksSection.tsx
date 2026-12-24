import { CheckCircle2, ChevronDown } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'
import type { CherryMessagePart } from '@shared/data/types/message'

import { useMessageDisclosureState } from '../hooks/useMessageDisclosureState'
import { useOptionalIsAgentToolFlowActive } from '../MessageListProvider'
import type { ToolCallView } from '../tools/model/toolCallView'
import { toolPhaseToStatus } from '../tools/shared/GenericTools'
import { MessageDisclosure } from './MessageDisclosure'
import type { PartEntry } from './messagePartLayouts'
import { SubagentStatusContext } from './SubagentStatusContext'

export interface SubtasksSectionProps {
  messageId: string
  entries: readonly PartEntry[]
  title?: string
  isActiveTurnProcessing: boolean
  getToolCall: (part: CherryMessagePart, partId: string) => ToolCallView | undefined
  isAgentToolFlowActive?: (toolCallId: string) => boolean
  renderEntry: (entry: PartEntry) => React.ReactNode
}

export function SubtasksSection({
  messageId,
  entries,
  title,
  isActiveTurnProcessing,
  getToolCall,
  isAgentToolFlowActive,
  renderEntry
}: SubtasksSectionProps) {
  const { t } = useTranslation()
  const contextIsAgentToolFlowActive = useOptionalIsAgentToolFlowActive()
  const resolvedIsAgentToolFlowActive = isAgentToolFlowActive ?? contextIsAgentToolFlowActive
  const taskStatus = entries.length ? React.use(SubagentStatusContext) : undefined
  const subagentStatuses = entries.map(({ part, partId, index }) => {
    const view = getToolCall(part, partId ?? `${messageId}-part-${index}`)
    if (!view) return undefined
    const status = toolPhaseToStatus(view.execution.phase)
    return taskStatus?.(view.identity.toolCallId, status) ?? status
  })
  const completedSubagents = subagentStatuses.filter((status) => status === 'done').length
  const failedSubagents = subagentStatuses.filter((status) => status === 'error').length
  const stoppedSubagents = subagentStatuses.filter((status) => status === 'cancelled').length
  const allSubagentsCompleted = entries.length > 0 && completedSubagents === entries.length
  const viewingSubagent = entries.some(({ part, partId, index }) => {
    const view = getToolCall(part, partId ?? `${messageId}-part-${index}`)
    return view?.identity.toolCallId && resolvedIsAgentToolFlowActive?.(view.identity.toolCallId)
  })
  const [showSubagents, setSubagentsExpanded] = useMessageDisclosureState(
    'subtasks',
    isActiveTurnProcessing || !allSubagentsCompleted || viewingSubagent,
    messageId
  )
  React.useEffect(() => {
    if (viewingSubagent) setSubagentsExpanded(true)
  }, [viewingSubagent, setSubagentsExpanded])

  return (
    <MessageDisclosure.Root
      expanded={showSubagents}
      onExpandedChange={setSubagentsExpanded}
      className="mb-3 overflow-hidden rounded-xl border border-border-subtle bg-muted/20">
      <MessageDisclosure.Header>
        <MessageDisclosure.Trigger
          chevron="none"
          className={cn(
            'h-9 min-h-0 w-full justify-between gap-2 rounded-none px-3 py-0 text-xs font-normal text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground',
            showSubagents && 'border-b border-border-subtle/70'
          )}>
          <span className="flex min-w-0 items-center gap-2">
            <ChevronDown
              className={cn('size-3.5 shrink-0 transition-transform duration-150', !showSubagents && '-rotate-90')}
              aria-hidden="true"
            />
            <span className="truncate font-medium text-foreground">{title ?? t('agent.right_pane.flow.subtasks')}</span>
            <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
              {entries.length}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-xs">
            <span>
              {allSubagentsCompleted
                ? t('agent.right_pane.status.tasks_completed', { count: completedSubagents })
                : t('agent.right_pane.status.task_count', {
                    completed: completedSubagents,
                    total: entries.length
                  })}
              {failedSubagents > 0 && (
                <>
                  {' '}
                  · {failedSubagents} {t('message.tools.status.failed')}
                </>
              )}
              {stoppedSubagents > 0 && (
                <>
                  {' '}
                  · {stoppedSubagents} {t('message.tools.cancelled')}
                </>
              )}
            </span>
            {allSubagentsCompleted && <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />}
          </span>
        </MessageDisclosure.Trigger>
      </MessageDisclosure.Header>
      <MessageDisclosure.Content lazy className="flex flex-col gap-0.5 p-1.5">
        {entries.map(renderEntry)}
      </MessageDisclosure.Content>
    </MessageDisclosure.Root>
  )
}
