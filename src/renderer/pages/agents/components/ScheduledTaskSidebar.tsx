import { ChevronDown, CirclePlay, MoreHorizontal, Pause, PencilLine, Play, Trash2 } from 'lucide-react'
import { lazy, type ReactNode, Suspense, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ScrollArea
} from '@cherrystudio/ui'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { TaskDeleteConfirmDialog } from '@renderer/components/ScheduledTask/TaskDeleteConfirmDialog'
import { useScheduledTaskFormat } from '@renderer/components/ScheduledTask/useScheduledTaskFormat'
import {
  type useAllTasks,
  useDeleteTask,
  useApproveTaskGuard,
  useRunTask,
  useSetTaskEnabled,
  useUpdateTask
} from '@renderer/hooks/agent/useTasks'
import { cn } from '@renderer/utils/style'
import type { ScheduledTaskListItem } from '@shared/data/api/schemas/agents'

const SelectableTaskFormDialog = lazy(() =>
  import('@renderer/components/ScheduledTask/SelectableTaskFormDialog').then((module) => ({
    default: module.SelectableTaskFormDialog
  }))
)

export interface ScheduledTaskGroupProps {
  status: Exclude<ScheduledTaskListItem['status'], 'missed'>
  source: ReturnType<typeof useAllTasks>
  selectedTaskId?: string
  agents: ReadonlyMap<string, string>
  onSelect: (taskId: string) => void
  onDeleted?: (taskId: string) => void | Promise<void>
  /** The status slot at the end of each task row. */
  renderIndicator?: (task: ScheduledTaskListItem) => ReactNode
}

function TaskRow({
  task,
  selected,
  agentName,
  indicator,
  onSelect,
  onDeleted
}: {
  task: ScheduledTaskListItem
  selected: boolean
  agentName?: string
  indicator?: ReactNode
  onSelect: () => void
  onDeleted?: () => void | Promise<void>
}) {
  const { t } = useTranslation()
  const format = useScheduledTaskFormat()
  const { setTaskEnabled } = useSetTaskEnabled()
  const { runTask } = useRunTask()
  const { updateTask } = useUpdateTask()
  const { deleteTask } = useDeleteTask()
  const { approveTaskGuard } = useApproveTaskGuard()
  const guardCommand = task.guard.type === 'command' ? task.guard.command : null
  const [busy, setBusy] = useState(false)
  // Keep dialogs mounted after first use so they can finish their exit animations.
  const [editOpen, setEditOpen] = useState<boolean>()
  const [deleteOpen, setDeleteOpen] = useState<boolean>()
  // Snapshot the command when the dialog opens: the task prop refreshes live,
  // and approving whatever happens to be rendered at click time could approve a
  // command the user never read.
  const [guardApproveCommand, setGuardApproveCommand] = useState<string | null>(null)
  const paused = task.status === 'paused'
  const summary = format.triggerSummary(task.trigger)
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
    <div
      className={cn(
        'group flex items-center rounded-lg pr-1 shadow-none transition-[color]',
        selected
          ? 'bg-resource-list-row-selected'
          : 'hover:bg-resource-list-row-hover has-[:focus-visible]:bg-resource-list-row-hover'
      )}>
      <Button
        variant="ghost"
        className={cn(
          'h-auto min-w-0 flex-1 justify-start rounded-lg bg-transparent py-1.5 pr-0 pl-2.5 text-left shadow-none hover:bg-transparent focus-visible:bg-transparent',
          selected ? 'text-resource-list-row-selected-foreground' : 'text-muted-foreground'
        )}
        aria-pressed={selected}
        title={agentName}
        onClick={onSelect}>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <OverflowTitle title={task.name}>
            <span
              className={cn(
                'truncate text-[13px] leading-5',
                selected ? 'font-medium' : 'font-normal text-foreground'
              )}>
              {task.name}
            </span>
          </OverflowTitle>
          <span className="sr-only">{agentName ?? task.agentId}</span>
          <OverflowTitle title={summary}>
            <span className="truncate text-xs font-normal text-muted-foreground">{summary}</span>
          </OverflowTitle>
          {guardCommand !== null && task.guardApproval === null && (
            <span className="truncate text-xs text-muted-foreground">{t('agent.tasks.guard.pendingApproval')}</span>
          )}
          {task.status === 'missed' && (
            <OverflowTitle title={t('scheduledTasks.missedTime')}>
              <span className="truncate text-xs text-muted-foreground">{t('scheduledTasks.missedTime')}</span>
            </OverflowTitle>
          )}
        </span>
      </Button>
      {/* The status sits where the menu button appears on hover, focus, or while its menu is open. */}
      <span className="relative flex shrink-0 items-center">
        {indicator && (
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-150 group-hover:opacity-0 group-has-[:focus-visible]:opacity-0 group-has-[[data-state=open]]:opacity-0 no-hover:static no-hover:opacity-100">
            {indicator}
          </span>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ResourceList.HeaderActionButton
              className="bg-transparent opacity-0 shadow-none group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 hover:bg-transparent focus-visible:bg-transparent data-[state=open]:bg-transparent data-[state=open]:opacity-100 no-hover:opacity-100"
              disabled={busy}
              aria-label={`${t('common.more')} ${task.name}`}>
              <MoreHorizontal className="size-4" />
            </ResourceList.HeaderActionButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {guardCommand !== null && task.guardApproval === null && (
              <DropdownMenuItem disabled={busy} onSelect={() => setGuardApproveCommand(guardCommand)}>
                {t('agent.tasks.guard.approve')}
              </DropdownMenuItem>
            )}
            {task.status !== 'completed' && (
              <>
                <DropdownMenuGroup>
                  {(task.status === 'active' || paused) && (
                    <DropdownMenuItem
                      disabled={busy}
                      onSelect={() => void perform(() => setTaskEnabled(task.agentId, task.id, paused))}>
                      {paused ? <CirclePlay /> : <Pause />}
                      {t(paused ? 'scheduledTasks.resume' : 'agent.tasks.pause')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem disabled={busy} onSelect={() => void perform(() => runTask(task.agentId, task.id))}>
                    <Play />
                    {t('scheduledTasks.runNow')}
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={busy} onSelect={() => setEditOpen(true)}>
                    <PencilLine />
                    {t('common.edit')}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuGroup>
              <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => setDeleteOpen(true)}>
                <Trash2 />
                {t('agent.tasks.delete.label')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
      {editOpen !== undefined && (
        <Suspense fallback={null}>
          <SelectableTaskFormDialog
            open={editOpen}
            task={task}
            agents={[{ id: task.agentId, name: agentName ?? task.agentId }]}
            onOpenChange={setEditOpen}
            onUpdate={async (patch) => !!(await updateTask(task.agentId, task.id, patch))}
          />
        </Suspense>
      )}
      {guardApproveCommand !== null && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setGuardApproveCommand(null)
          }}
          title={t('agent.tasks.guard.approveConfirmTitle')}
          description={t('agent.tasks.guard.approveConfirmBody')}
          content={
            <ScrollArea className="max-h-40 rounded-md bg-muted" contentProps={{ className: 'p-2' }}>
              <code className="block text-xs break-all whitespace-pre-wrap">{guardApproveCommand}</code>
            </ScrollArea>
          }
          confirmText={t('agent.tasks.guard.approve')}
          cancelText={t('agent.tasks.cancel')}
          confirmLoading={busy}
          cancelDisabled={busy}
          onConfirm={() => perform(() => approveTaskGuard(task.agentId, task.id, guardApproveCommand))}
        />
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
    </div>
  )
}

export function ScheduledTaskGroup({
  status,
  source,
  selectedTaskId,
  agents,
  onSelect,
  onDeleted,
  renderIndicator
}: ScheduledTaskGroupProps) {
  const { t } = useTranslation()
  const statusLabel = {
    active: t('agent.tasks.status.active'),
    paused: t('agent.tasks.status.paused'),
    completed: t('agent.tasks.status.completed')
  }[status]
  const [expanded, setExpanded] = useState(true)
  const contentId = useId()
  if (!source.isLoading && !source.error && source.total === 0) return null
  return (
    <section aria-label={statusLabel} className="mt-1">
      <h2>
        <Button
          variant="ghost"
          className="h-8 w-full justify-start gap-2 rounded-lg px-2.5 text-xs font-normal text-muted-foreground hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded(!expanded)}>
          {statusLabel}
          <span className="text-foreground-tertiary tabular-nums">{source.total}</span>
          <ChevronDown
            aria-hidden="true"
            className={cn('ml-auto size-3.5 transition-transform', !expanded && '-rotate-90')}
          />
        </Button>
      </h2>
      <div id={contentId} hidden={!expanded} className="pt-0.5">
        <div className="flex flex-col gap-0.5">
          {source.error ? (
            <div role="alert" className="p-2 text-sm">
              <p>{t('agent.tasks.error.loadFailed')}</p>
              <Button variant="ghost" onClick={() => void source.refetch()}>
                {t('common.retry')}
              </Button>
            </div>
          ) : source.isLoading ? (
            <p role="status" className="p-2 text-sm text-muted-foreground">
              {t('common.loading')}
            </p>
          ) : source.tasks.length === 0 ? (
            <p className="px-2.5 pb-3 text-xs text-foreground-tertiary">{t('scheduledTasks.emptyGroup')}</p>
          ) : (
            source.tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                selected={task.id === selectedTaskId}
                agentName={agents.get(task.agentId)}
                indicator={renderIndicator?.(task)}
                onSelect={() => onSelect(task.id)}
                onDeleted={() => onDeleted?.(task.id)}
              />
            ))
          )}
          {(source.hasPrev || source.hasNext) && (
            <nav aria-label={statusLabel} className="flex items-center justify-between gap-1 pt-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={!source.hasPrev || source.isLoading}
                onClick={source.prevPage}>
                {t('common.previous')}
              </Button>
              <span className="text-xs text-muted-foreground">
                {source.page} / {source.pageCount}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={!source.hasNext || source.isLoading}
                onClick={source.nextPage}>
                {t('common.next')}
              </Button>
            </nav>
          )}
        </div>
      </div>
    </section>
  )
}
