import { AlarmClock, ArrowUpRight, CirclePlay, MoreHorizontal, Pause, PencilLine, Play, Trash2 } from 'lucide-react'
import { lazy, type ReactNode, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  SegmentedControl,
  Tooltip
} from '@cherrystudio/ui'
import { TaskDeleteConfirmDialog } from '@renderer/components/ScheduledTask/TaskDeleteConfirmDialog'
import { type AgentInfo, isAgentMissingModel } from '@renderer/components/ScheduledTask/TaskFormDialog'
import { useDeleteTask, useRunTask, useSetTaskEnabled, useUpdateTask } from '@renderer/hooks/agent/useTasks'
import type { AgentTaskRunListItem, ScheduledTaskDetail, ScheduledTaskListItem } from '@shared/data/api/schemas/agents'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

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
  | 'onConfigureAgent'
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

/** Runs across every task, with the next few scheduled runs above them. */
export function RecentRunsView({
  runs,
  upcoming,
  ...listProps
}: RunListProps & { runs: AgentTaskRunListItem[]; upcoming: ScheduledTaskListItem[] }) {
  const { t } = useTranslation()
  useMinuteTick(upcoming.length > 0)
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
  agent,
  agentName,
  onDeleted
}: {
  task: ScheduledTaskListItem
  agent?: AgentInfo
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
            agents={[agent ?? { id: task.agentId, name: agentName }]}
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
  agent,
  task,
  agentLabel,
  runs,
  focusRunId,
  onOpenConversation,
  ...listProps
}: RunListProps & {
  agent?: AgentInfo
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
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-1 px-6 py-5">
        <section className="mb-3 flex items-start gap-4 rounded-xl border border-border px-4 py-3 text-[13px]">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 truncate">{agentLabel}</span>
            </div>
            <div>{taskStateLine(task, t)}</div>
            {task.reuseSession && !task.reuseSessionId && (
              <p className="text-xs text-foreground-tertiary">{t('agent.tasks.reuseSession.pending')}</p>
            )}
            {summary && (
              <p className="text-xs text-foreground-tertiary">{t('scheduledTasks.detail.recent', { summary })}</p>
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
        {agent && isAgentMissingModel(agent) && (
          <Alert
            type="warning"
            showIcon
            description={t('agent.tasks.agent.noModelWarning', { name: agent.name })}
            action={
              listProps.onConfigureAgent && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => listProps.onConfigureAgent?.(task.agentId)}>
                  {t('scheduledTasks.configureModel')}
                </Button>
              )
            }
          />
        )}
        <h2 className="px-2.5 text-xs font-medium text-foreground-tertiary">{t('scheduledTasks.detail.runs')}</h2>
        <TaskRunList runs={runs} showTask={false} focusRunId={focusRunId} {...listProps} />
      </div>
    </div>
  )
}
