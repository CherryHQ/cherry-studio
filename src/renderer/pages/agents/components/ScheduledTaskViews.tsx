import { AlarmClock, ArrowUpRight, CirclePlay, MoreHorizontal, Pause, PencilLine, Play, Trash2 } from 'lucide-react'
import { lazy, type ReactNode, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  SegmentedControl,
  Tooltip
} from '@cherrystudio/ui'
import { getTriggerSummary } from '@renderer/components/ScheduledTask/scheduleForm'
import { useDeleteTask, useRunTask, useSetTaskEnabled, useUpdateTask } from '@renderer/hooks/agent/useTasks'
import type { AgentTaskRunListItem, AgentType, ScheduledTaskListItem } from '@shared/data/api/schemas/agents'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

import { formatRunWhen, TaskRunList } from './ScheduledTaskRuns'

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
        { value: 'reported', label: t('scheduledTasks.recent.filter.reported') },
        { value: 'problems', label: t('scheduledTasks.recent.filter.problems') }
      ]}
    />
  )
}

/** Runs across every task, with the next few scheduled runs above them. */
export function RecentRunsView({
  runs,
  upcoming,
  ...listProps
}: RunListProps & { runs: AgentTaskRunListItem[]; upcoming: ScheduledTaskListItem[] }) {
  const { t } = useTranslation()
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-1 px-6 py-5">
        {upcoming.length > 0 && (
          <section aria-labelledby="scheduled-tasks-upcoming" className="mb-2">
            <h2 id="scheduled-tasks-upcoming" className="px-2.5 pb-1 text-xs font-medium text-foreground-tertiary">
              {t('scheduledTasks.recent.upcoming')}
            </h2>
            {upcoming.map((task) => (
              <div key={task.id} className="flex items-center gap-2.5 px-2.5 py-1.5 text-[13px]">
                <AlarmClock aria-hidden className="size-4 shrink-0 text-foreground-tertiary" />
                <span className="w-28 shrink-0 tabular-nums">{formatRunWhen(task.nextRun!, t)}</span>
                <span className="min-w-0 truncate">{task.name}</span>
                <span className="min-w-0 truncate text-muted-foreground">
                  {listProps.agentLabels.get(task.agentId)}
                </span>
              </div>
            ))}
          </section>
        )}
        <TaskRunList runs={runs} showTask {...listProps} />
      </div>
    </div>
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
          disabled={busy}
          onClick={() => void perform(() => setTaskEnabled(task.agentId, task.id, paused))}>
          {paused ? <CirclePlay aria-hidden /> : <Pause aria-hidden />}
          {t(paused ? 'scheduledTasks.resume' : 'agent.tasks.pause')}
        </Button>
      )}
      {task.status !== 'completed' && (
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditOpen(true)}>
          <PencilLine aria-hidden />
          {t('common.edit')}
        </Button>
      )}
      <DropdownMenu>
        <Tooltip title={t('common.more')}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={t('common.more')}>
              <MoreHorizontal aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </Tooltip>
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
        <ConfirmDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          title={t('agent.tasks.delete.confirm')}
          description={t('agent.tasks.delete.description')}
          confirmText={t('agent.tasks.delete.label')}
          cancelText={t('agent.tasks.cancel')}
          destructive
          confirmLoading={busy}
          cancelDisabled={busy}
          onConfirm={async () => {
            if (busy) return false
            setBusy(true)
            try {
              return await deleteTask(task.agentId, task.id, { onDeleted })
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
  agentType,
  runs,
  focusRunId,
  onOpenConversation,
  ...listProps
}: RunListProps & {
  task: ScheduledTaskListItem
  agentLabel: ReactNode
  agentType?: AgentType
  runs: AgentTaskRunListItem[]
  focusRunId?: string
  onOpenConversation: (conversationId: string) => void
}) {
  const { t } = useTranslation()
  const settled = runs.filter((run) => run.status !== 'running')
  const counts = [
    [settled.filter((run) => run.status === 'completed').length, 'scheduledTasks.detail.count.completed'],
    [
      settled.filter((run) => run.status === 'failed' || run.status === 'interrupted').length,
      'scheduledTasks.detail.count.failed'
    ],
    [settled.filter((run) => run.status === 'missed').length, 'scheduledTasks.detail.count.missed']
  ] as const
  const summary = counts
    .filter(([count]) => count > 0)
    .map(([count, key]) => t(key, { count }))
    .join(' · ')

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-1 px-6 py-5">
        <section className="mb-3 flex items-start gap-4 rounded-xl border border-border px-4 py-3 text-[13px]">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 truncate">{agentLabel}</span>
              <span aria-hidden className="text-foreground-tertiary">
                ·
              </span>
              <span>{getTriggerSummary(task.trigger, t)}</span>
              <span aria-hidden className="text-foreground-tertiary">
                ·
              </span>
              <span>
                {t('scheduledTasks.detail.runMode', {
                  mode: t(task.reuseSession ? 'agent.tasks.runMode.existing.label' : 'agent.tasks.runMode.new.label')
                })}
              </span>
            </div>
            <div>{taskStateLine(task, t)}</div>
            {task.reuseSession && agentType === 'local' && (
              <Alert type="warning" showIcon description={t('agent.tasks.runMode.forkUnsupported')} />
            )}
            {task.reuseSession && !task.reuseSessionId && (
              <p className="text-xs text-foreground-tertiary">{t('agent.tasks.reuseSession.pending')}</p>
            )}
            {summary && (
              <p className="text-xs text-foreground-tertiary">
                {t('scheduledTasks.detail.recent', { count: settled.length, summary })}
              </p>
            )}
          </div>
          {task.reuseSession && task.reuseSessionId && (
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => onOpenConversation(task.reuseSessionId!)}>
              {t('scheduledTasks.detail.openConversation')}
              <ArrowUpRight aria-hidden />
            </Button>
          )}
        </section>
        <h2 className="px-2.5 text-xs font-medium text-foreground-tertiary">{t('scheduledTasks.detail.runs')}</h2>
        <TaskRunList runs={runs} showTask={false} focusRunId={focusRunId} {...listProps} />
      </div>
    </div>
  )
}
