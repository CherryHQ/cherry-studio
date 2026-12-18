import { AlarmClock, ArrowUpRight } from 'lucide-react'
import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Markdown, Tooltip } from '@cherrystudio/ui'
import type { AgentSessionScheduledRun } from '@shared/ai/agentSessionDelivery'

import { useMessageListActions } from '../MessageListProvider'
import type { MessageListItem } from '../types'
import { scheduledRunReportTaskName } from '../utils/scheduledRunReport'
import { MessageDisclosure } from './MessageDisclosure'

/**
 * Left-aligned single-line marker for a scheduled task run report. Collapsed by default so the
 * conversation highlights the Agent's relay reply; expanding reveals the raw report (useful
 * when inspecting details or recovering from a failed relay).
 */
export function ScheduledRunReportCard({
  message,
  delivery,
  scheduledRun,
  reportText,
  footer
}: {
  message: MessageListItem
  /** Absent on a forked copy, which keeps only the report part's run metadata. */
  delivery: MessageListItem['delivery']
  scheduledRun: AgentSessionScheduledRun
  reportText?: string
  footer?: React.ReactNode
}): React.ReactElement {
  const { t } = useTranslation()
  const failed = delivery?.status === 'failed' || delivery?.outcome === 'failed'
  const errorMessage = delivery?.error?.message
  const trimmedReport = reportText?.trim() ?? ''
  const hasDetails = Boolean(trimmedReport || (failed && errorMessage))
  const label = t('agent.session_delivery.scheduled_run.label')
  const taskName = scheduledRunReportTaskName(scheduledRun, delivery?.senderSnapshot?.sessionName)

  return (
    <MessageDisclosure.Root
      disclosureKey={`scheduled-run-report:${message.id}`}
      messageId={message.id}
      defaultExpanded={false}
      expandInCapture={false}
      className="my-1 flex w-full flex-col items-start"
      data-testid="scheduled-run-report-marker">
      <div className="flex max-w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <MessageDisclosure.Trigger
          expandable={hasDetails}
          chevron={hasDetails ? 'always' : 'none'}
          className="h-6 min-w-0 max-w-[min(36rem,85%)] shrink-0 rounded-full px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground">
          <AlarmClock aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="shrink-0">{label}</span>{' '}
          {/* Clip sideways only: overflow:hidden also cut off focus indicators below the task name. */}
          <span className="ml-1 min-w-0 overflow-x-clip text-ellipsis whitespace-nowrap">{taskName}</span>
        </MessageDisclosure.Trigger>
        {failed && (
          <Tooltip content={errorMessage ?? label}>
            <Badge
              variant="outline"
              className="h-5 shrink-0 border-error-border bg-error-subtle px-1.5 text-error-subtle-foreground">
              {t('agent.session_delivery.status.failed')}
            </Badge>
          </Tooltip>
        )}
        <RunLink key={scheduledRun.runId} taskId={scheduledRun.taskId} runId={scheduledRun.runId} />
      </div>
      {hasDetails && (
        <MessageDisclosure.Content
          data-testid="scheduled-run-report-content"
          className="mt-1.5 mb-2 max-h-[min(28rem,55dvh)] w-full max-w-[min(42rem,100%)] space-y-2.5 overflow-auto rounded-lg border border-border-subtle bg-muted/40 px-3.5 py-2.5 text-xs">
          {failed && errorMessage && (
            <div className="rounded-md border border-error-border bg-error-subtle px-2.5 py-1.5 text-error-subtle-foreground">
              {errorMessage}
            </div>
          )}
          {trimmedReport && (
            <div className="prose-sm text-foreground">
              <Markdown id={`scheduled-run-report-${message.id}`} footnoteLabel={t('common.footnotes')}>
                {trimmedReport}
              </Markdown>
            </div>
          )}
        </MessageDisclosure.Content>
      )}
      {footer}
    </MessageDisclosure.Root>
  )
}

function RunLink({ taskId, runId }: Pick<AgentSessionScheduledRun, 'taskId' | 'runId'>) {
  const { t } = useTranslation()
  const { openScheduledTaskRun, navigateToRoute } = useMessageListActions()
  const [state, setState] = useState<'idle' | 'opening' | 'unavailable'>('idle')

  if (!openScheduledTaskRun && !navigateToRoute) return null
  if (state === 'unavailable') {
    return (
      <Tooltip content={t('agent.session_delivery.scheduled_run.expired')}>
        <span role="status">{t('agent.session_delivery.scheduled_run.expiredLabel')}</span>
      </Tooltip>
    )
  }

  async function openRun() {
    const target = { taskId, runId }
    if (!openScheduledTaskRun) {
      return navigateToRoute?.({ path: '/app/scheduled-tasks', query: target })
    }
    setState('opening')
    const result = await openScheduledTaskRun(target)
    setState(result === 'unavailable' ? 'unavailable' : 'idle')
  }

  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-6 shrink-0 gap-0.5 px-1.5 text-xs font-normal text-muted-foreground"
      disabled={state === 'opening'}
      onClick={() => void openRun()}>
      {t('agent.session_delivery.scheduled_run.open')}
      <ArrowUpRight aria-hidden className="size-3" />
    </Button>
  )
}
