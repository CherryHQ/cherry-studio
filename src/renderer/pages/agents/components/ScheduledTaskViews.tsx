import {
  AlarmClock,
  ArrowUpRight,
  History,
  CalendarClock,
  CirclePlay,
  MoreHorizontal,
  Pause,
  PencilLine,
  Play,
  Trash2
} from 'lucide-react'
import { lazy, type ReactNode, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ScrollArea,
  SegmentedControl
} from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { TaskDeleteConfirmDialog } from '@renderer/components/ScheduledTask/TaskDeleteConfirmDialog'
import { useDeleteTask, useRunTask, useSetTaskEnabled, useUpdateTask } from '@renderer/hooks/agent/useTasks'
import type { AgentTaskRunListItem, ScheduledTaskDetail, ScheduledTaskListItem } from '@shared/data/api/schemas/agents'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

import { ScheduledTaskIcon } from './ScheduledTaskIcon'
import { formatRunWhen, TaskRunList, useMinuteTick } from './ScheduledTaskRuns'

const SelectableTaskFormDialog = lazy(() =>
  import('@renderer/components/ScheduledTask/SelectableTaskFormDialog').then((module) => ({
    default: module.SelectableTaskFormDialog
  }))
)

type RunListProps = Pick<
  Parameters<typeof TaskRunList>[0],
  | 'hasMore'
  | 'loading'
  | 'error'
  | 'onRetry'
  | 'onLoadMore'
  | 'onViewConversation'
  | 'onViewProcess'
  | 'tasks'
  | 'agentLabels'
>

export function RecentRunsFilter({
  value,
  onChange
}: {
  value: AgentTaskRunFilter
  onChange: (value: AgentTaskRunFilter) => void
}) {
  const { t } = useTranslation()
  return (
    <SegmentedControl
      size="sm"
      aria-label={t('scheduledTasks.recent.filter.label')}
      value={value}
      onValueChange={onChange}
      options={[
        { value: 'all', label: t('scheduledTasks.recent.filter.all') },
        { value: 'completed', label: t('scheduledTasks.recent.filter.completed') },
        { value: 'problems', label: t('scheduledTasks.recent.filter.problems') }
      ]}
    />
  )
}

function RunHistory({ children }: { children: ReactNode }) {
  return (
    <ScrollArea className="h-full" contentProps={{ className: 'px-5' }}>
      <div className="mx-auto flex max-w-[844px] flex-col gap-8 pt-3.5 pb-6">{children}</div>
    </ScrollArea>
  )
}

const sectionTitleClass = 'mb-3 flex items-center gap-2 text-[13px] leading-5 font-medium text-muted-foreground'
const summaryCardClass = 'flex items-center gap-3 rounded-xl border border-border-subtle bg-muted/35 p-4'

/** Runs across every task, with the next few scheduled runs above them. */
export function RecentRunsView({
  runs,
  upcoming,
  ...listProps
}: RunListProps & { runs: AgentTaskRunListItem[]; upcoming: ScheduledTaskListItem[] }) {
  const { t } = useTranslation()
  useMinuteTick(upcoming.length > 0)
  return (
    <RunHistory>
      {upcoming.length > 0 && (
        <section aria-labelledby="scheduled-tasks-upcoming">
          <h2 id="scheduled-tasks-upcoming" className={sectionTitleClass}>
            <CalendarClock aria-hidden className="size-4" />
            {t('scheduledTasks.recent.upcoming')}
          </h2>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-3.5">
            {upcoming.map((task) => (
              <div key={task.id} title={listProps.agentLabels.get(task.agentId)} className={summaryCardClass}>
                <ScheduledTaskIcon trigger={task.trigger} />
                <div className="min-w-0 flex-1">
                  <OverflowTitle title={task.name}>
                    <p className="truncate text-sm font-medium">{task.name}</p>
                  </OverflowTitle>
                  <span className="sr-only">{listProps.agentLabels.get(task.agentId)}</span>
                  <p className="mt-1 text-[13px] leading-5 text-muted-foreground tabular-nums">
                    {formatRunWhen(task.nextRun!, t)}
                  </p>
                </div>
                <AlarmClock aria-hidden className="size-4 shrink-0 text-foreground-tertiary" />
              </div>
            ))}
          </div>
        </section>
      )}
      <TaskRunList runs={runs} showTask {...listProps} />
    </RunHistory>
  )
}

/** Run now, pause or resume, edit and delete, for the task shown in the detail view. */
export function TaskDetailActions({
  task,
  agentName,
  onDeleted
}: {
  task: ScheduledTaskListItem
  agentName: string
  onDeleted: () => void | Promise<void>
}) {
  const { t } = useTranslation()
  const { setTaskEnabled } = useSetTaskEnabled()
  const { runTask } = useRunTask()
  const { updateTask } = useUpdateTask()
  const { deleteTask } = useDeleteTask()
  const [busy, setBusy] = useState(false)
  // Keep dialogs mounted after first use so they can finish their exit animations.
  const [editOpen, setEditOpen] = useState<boolean>()
  const [deleteOpen, setDeleteOpen] = useState<boolean>()
  const paused = task.status === 'paused'
  const perform = async (command: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try {
      await command()
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {task.status !== 'completed' && (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={busy}
          onClick={() => void perform(() => runTask(task.agentId, task.id))}>
          <Play aria-hidden />
          {t('scheduledTasks.runNow')}
        </Button>
      )}
      {(task.status === 'active' || paused) && (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={busy}
          onClick={() => void perform(() => setTaskEnabled(task.agentId, task.id, paused))}>
          {paused ? <CirclePlay aria-hidden /> : <Pause aria-hidden />}
          {t(paused ? 'scheduledTasks.resume' : 'agent.tasks.pause')}
        </Button>
      )}
      {task.status !== 'completed' && (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={busy}
          onClick={() => setEditOpen(true)}>
          <PencilLine aria-hidden />
          {t('common.edit')}
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground"
            disabled={busy}
            aria-label={t('common.more')}>
            <MoreHorizontal aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => setDeleteOpen(true)}>
            <Trash2 />
            {t('agent.tasks.delete.label')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {editOpen !== undefined && (
        <Suspense fallback={null}>
          <SelectableTaskFormDialog
            open={editOpen}
            task={task}
            agents={[{ id: task.agentId, name: agentName }]}
            onOpenChange={setEditOpen}
            onUpdate={async (patch) => !!(await updateTask(task.agentId, task.id, patch))}
          />
        </Suspense>
      )}
      {deleteOpen !== undefined && (
        <TaskDeleteConfirmDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          taskId={task.id}
          busy={busy}
          onConfirm={async ({ deleteConversations }) => {
            if (busy) return false
            setBusy(true)
            try {
              return await deleteTask(task.agentId, task.id, { onDeleted, deleteConversations })
            } finally {
              setBusy(false)
            }
          }}
        />
      )}
    </>
  )
}

function taskStateLine(task: ScheduledTaskListItem, t: ReturnType<typeof useTranslation>['t']): ReactNode {
  if (task.status === 'active' && task.nextRun) {
    return (
      <>
        <span className="text-foreground-tertiary">{t('scheduledTasks.detail.nextRun')}</span>{' '}
        <span className="tabular-nums">{formatRunWhen(task.nextRun, t)}</span>
      </>
    )
  }
  const label =
    task.status === 'missed'
      ? t('scheduledTasks.missedTime')
      : t(task.status === 'paused' ? 'agent.tasks.status.paused' : 'agent.tasks.status.completed')
  return <span className="text-foreground-tertiary">{label}</span>
}

/** One task: its settings at a glance, its bound conversation, and its run history. */
export function TaskDetailView({
  task,
  agentLabel,
  runs,
  focusRunId,
  onOpenConversation,
  ...listProps
}: RunListProps & {
  task: ScheduledTaskDetail
  agentLabel: ReactNode
  runs: AgentTaskRunListItem[]
  focusRunId?: string
  onOpenConversation: (conversationId: string) => void
}) {
  const { t } = useTranslation()
  useMinuteTick(Boolean(task.nextRun))
  const { recentOutcomes } = task
  const counts = [
    [recentOutcomes.completed, 'scheduledTasks.detail.count.completed'],
    [recentOutcomes.failed, 'scheduledTasks.detail.count.failed'],
    [recentOutcomes.missed, 'scheduledTasks.detail.count.missed']
  ] as const
  const summary = counts
    .filter(([count]) => count > 0)
    .map(([count, key]) => t(key, { count }))
    .join(' · ')

  return (
    <RunHistory>
      <section>
        <h2 className={sectionTitleClass}>
          <History aria-hidden className="size-4" />
          {t('scheduledTasks.detail.runs')}
        </h2>
        <div className={`${summaryCardClass} flex-wrap`}>
          <div className="flex min-w-0 flex-[1_1_14rem] items-center gap-3">
            <ScheduledTaskIcon trigger={task.trigger} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{agentLabel}</p>
              <div className="mt-1 flex flex-wrap items-baseline gap-x-4 text-[13px] leading-5 text-muted-foreground">
                <span>{taskStateLine(task, t)}</span>
                {summary && <span>{t('scheduledTasks.detail.recent', { summary })}</span>}
              </div>
              {task.reuseSession && !task.reuseSessionId && (
                <p className="mt-1 text-xs text-muted-foreground">{t('agent.tasks.reuseSession.pending')}</p>
              )}
            </div>
          </div>
          {task.reuseSession && task.reuseSessionId && (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto text-muted-foreground hover:text-accent-foreground focus-visible:text-accent-foreground"
              onClick={() => onOpenConversation(task.reuseSessionId!)}>
              {t('scheduledTasks.detail.openConversation')}
              <ArrowUpRight aria-hidden />
            </Button>
          )}
        </div>
      </section>
      <TaskRunList runs={runs} showTask={false} focusRunId={focusRunId} {...listProps} />
    </RunHistory>
  )
}
