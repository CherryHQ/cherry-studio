import { AlarmClock, LoaderCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import { cn } from '@renderer/utils/style'

import { formatRunWhen } from './ScheduledTaskRuns'

// Hides like the row's approval badge, so hover and focus reveal the row actions instead.
const ROW_STATUS_CLASS =
  'pointer-events-none flex shrink-0 items-center gap-0.5 text-[11px] leading-4 tabular-nums group-hover:hidden group-has-[[data-slot=hover-card-trigger][data-state=open]]:hidden group-has-[[data-resource-list-item-actions]:focus-within]:hidden group-has-[[data-resource-list-item-actions][data-active=true]]:hidden no-hover:flex!'

/** The end of a bound conversation's row: its task's run in progress, pause, end, or next run. */
export function TaskConversationStatus({ binding, unread }: { binding: TaskConversation; unread?: boolean }) {
  const { t } = useTranslation()
  const { task, run } = binding
  const text = run
    ? t('agent.tasks.runSummary.running')
    : task.status === 'paused' || task.status === 'missed'
      ? t('agent.tasks.status.paused')
      : task.status === 'completed'
        ? t('scheduledTasks.conversation.ended')
        : task.nextRun
          ? formatRunWhen(task.nextRun, t)
          : null
  return (
    <span
      data-testid="scheduled-task-conversation-status"
      className={cn(ROW_STATUS_CLASS, run ? 'text-info' : 'text-foreground-tertiary')}>
      {text}
      {run && (
        <span className="flex size-5 items-center justify-center">
          <LoaderCircle aria-hidden className="size-3 motion-safe:animate-spin" />
        </span>
      )}
      {/* An unread conversation keeps its dot beside a run in progress, and in place of the alarm clock. */}
      {(unread || !run) && (
        <span className="flex size-5 items-center justify-center">
          {unread ? (
            <span
              role="img"
              aria-label={t('message.tools.status.done')}
              className="size-1.25 rounded-full bg-success"
            />
          ) : (
            <AlarmClock aria-hidden className="size-3" />
          )}
        </span>
      )}
    </span>
  )
}
