import { AlarmClock, LoaderCircle, Pause } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { type TaskConversation, useTaskConversations } from '@renderer/hooks/agent/useTaskRuns'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { cn } from '@renderer/utils/style'

import { formatRunWhen, useMinuteTick } from './ScheduledTaskRuns'

const openTask = (taskId: string) => openRoute('/app/scheduled-tasks', { taskId })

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

/** Opens the bound task of the conversation on the scheduled tasks page. */
export function TaskConversationButton({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation()
  const binding = useTaskConversations().get(sessionId)
  if (!binding) return null
  return (
    <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => openTask(binding.task.id)}>
      <AlarmClock aria-hidden />
      {t('scheduledTasks.conversation.button')}
    </Button>
  )
}

/** Lines a notice up with the composer below it. */
function ComposerNotice({ live, children }: { live?: boolean; children: ReactNode }) {
  const { railGutterPx, sidePaddingPx } = useChatLayoutMode()
  const [narrowMode] = usePreference('chat.narrow_mode')
  return (
    <NarrowLayout
      narrowMode={narrowMode}
      withSidePadding
      style={{ paddingLeft: sidePaddingPx + railGutterPx, paddingRight: sidePaddingPx + railGutterPx }}>
      <div
        role={live ? 'status' : undefined}
        className="pointer-events-auto mb-2 flex items-center gap-2.5 rounded-xl border border-border px-3 py-2.5 text-[13px]">
        {children}
      </div>
    </NarrowLayout>
  )
}

/** Above the composer of a bound conversation: its task's run in progress, or that the task is paused. */
export function TaskConversationNotice({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation()
  const binding = useTaskConversations().get(sessionId)
  useMinuteTick(!!binding?.run)
  if (!binding) return null
  const { task, run } = binding
  if (run) {
    const minutes = run.startedAt
      ? Math.max(1, Math.round((Date.now() - new Date(run.startedAt).getTime()) / 60_000))
      : null
    return (
      <ComposerNotice live>
        <LoaderCircle aria-hidden className="size-4 shrink-0 text-info motion-safe:animate-spin" />
        <span className="min-w-0">
          {minutes === null
            ? t('scheduledTasks.conversation.notice.queued', { name: task.name })
            : t('scheduledTasks.conversation.notice.running', { name: task.name, minutes })}
        </span>
      </ComposerNotice>
    )
  }
  if (task.status !== 'paused' && task.status !== 'missed') return null
  return (
    <ComposerNotice>
      <Pause aria-hidden className="size-4 shrink-0 text-foreground-tertiary" />
      <span className="min-w-0 flex-1 text-muted-foreground">
        {t('scheduledTasks.conversation.notice.paused', { name: task.name })}
      </span>
      <Button variant="outline" size="sm" onClick={() => openTask(task.id)}>
        {t('scheduledTasks.conversation.manage')}
      </Button>
    </ComposerNotice>
  )
}
