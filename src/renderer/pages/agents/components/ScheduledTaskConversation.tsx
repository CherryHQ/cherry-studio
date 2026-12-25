import { AlarmClock, Clock3, LoaderCircle, Pause } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useScheduledTaskFormat } from '@renderer/components/ScheduledTask/useScheduledTaskFormat'
import { isTaskRunQueued, isTaskRunRunning, type TaskConversation } from '@renderer/hooks/agent/useTaskRuns'

import { useMinuteTick } from './ScheduledTaskRuns'

const ROW_STATUS_CLASS =
  'pointer-events-none flex shrink-0 items-center gap-0.5 text-[11px] leading-4 tabular-nums group-hover:hidden group-has-[[data-slot=hover-card-trigger][data-state=open]]:hidden group-has-[[data-resource-list-item-actions]:focus-within]:hidden group-has-[[data-resource-list-item-actions][data-active=true]]:hidden no-hover:flex!'

const isPaused = ({ task }: TaskConversation) => task.status === 'paused' || task.status === 'missed'

/** The task a row speaks for: one running, else one queued, else the next to run, else a paused one, else an ended one. */
function rowBinding(bindings: readonly TaskConversation[]): TaskConversation {
  const scheduled = bindings
    .filter((binding) => !isPaused(binding) && binding.task.status !== 'completed' && binding.task.nextRun)
    .sort((a, b) => new Date(a.task.nextRun!).getTime() - new Date(b.task.nextRun!).getTime())
  return (
    bindings.find(({ run }) => isTaskRunRunning(run)) ??
    bindings.find(({ run }) => isTaskRunQueued(run)) ??
    scheduled[0] ??
    bindings.find(isPaused) ??
    bindings[0]
  )
}

/** The end of a bound conversation's row: its tasks' running or queued state, next run, pause, or end. */
export function TaskConversationStatus({
  bindings,
  unread
}: {
  bindings: readonly TaskConversation[]
  unread?: boolean
}) {
  const { t } = useTranslation()
  const format = useScheduledTaskFormat()
  const { task, run } = rowBinding(bindings)
  const running = isTaskRunRunning(run)
  const queued = isTaskRunQueued(run)
  useMinuteTick(Boolean(task.nextRun))
  const text = running
    ? t('agent.tasks.runSummary.running')
    : queued
      ? t('scheduledTasks.conversation.queued')
      : task.status === 'paused' || task.status === 'missed'
        ? t('agent.tasks.status.paused')
        : task.status === 'completed'
          ? t('scheduledTasks.conversation.ended')
          : task.nextRun
            ? format.runWhen(task.nextRun)
            : null
  if (!text) return null
  const icon = running ? (
    <LoaderCircle aria-hidden className="size-3 shrink-0 text-info motion-safe:animate-spin" />
  ) : queued ? (
    <Clock3 aria-hidden className="size-3 shrink-0" />
  ) : task.status === 'paused' || task.status === 'missed' ? (
    <Pause aria-hidden className="size-3 shrink-0" />
  ) : !unread ? (
    <AlarmClock aria-hidden className="size-3 shrink-0" />
  ) : null

  return (
    <span data-testid="scheduled-task-conversation-status" className={ROW_STATUS_CLASS}>
      {unread && (
        <span
          role="img"
          aria-label={t('message.tools.status.done')}
          className="mr-0.5 size-1.5 shrink-0 rounded-full bg-primary"
        />
      )}
      {icon}
      <span className={`truncate text-foreground-tertiary${queued ? ' dark:text-foreground' : ''}`}>{text}</span>
    </span>
  )
}
