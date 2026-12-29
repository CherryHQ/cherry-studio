import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Pencil,
  RotateCcw,
  Terminal,
  TriangleAlert,
  X
} from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Progress, Tooltip } from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import {
  usePendingWorkspaceCreationEdit,
  useWorkspaceCreationTasks,
  workspaceCreationTaskService,
  type WorkspaceCreationTaskService,
  type WorkspaceCreationTaskView
} from '@renderer/services/WorkspaceCreationTaskService'

const loadWorkspaceCreateDialog = () =>
  import('@renderer/components/resourceCatalog/dialogs/workspace').then((module) => ({
    default: module.WorkspaceCreateDialog
  }))
const WorkspaceCreateDialog = lazy(() => loadWorkspaceCreateDialog())

function WorkspaceCreationLogDrawer({
  task,
  t
}: {
  readonly task: WorkspaceCreationTaskView
  readonly t: ReturnType<typeof useTranslation>['t']
}) {
  const [copied, setCopied] = useState(false)
  const logContainerRef = useRef<HTMLDivElement>(null)
  const pinnedToBottomRef = useRef(true)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  const displayLines = (() => {
    const base = [...task.logLines]
    if (task.status === 'running' && task.statusLine && base[base.length - 1] !== task.statusLine) {
      base.push(task.statusLine)
    }
    return base
  })()

  useEffect(() => {
    const el = logContainerRef.current
    if (!el || !pinnedToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [displayLines.length, task.statusLine])

  const handleScroll = () => {
    const el = logContainerRef.current
    if (!el) return
    pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 16
  }

  const handleCopy = () => {
    const content = displayLines.join('\n')
    if (!content) return
    void navigator.clipboard.writeText(content).then(() => {
      setCopied(true)
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current)
      }
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1500)
    })
  }

  return (
    <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">{t('agent.workspace.create.task.logs')}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={displayLines.length === 0}
          onClick={handleCopy}
          className="h-6 min-h-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground">
          {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
          {copied ? t('common.copied') : t('agent.workspace.create.task.copy_logs')}
        </Button>
      </div>
      <div
        ref={logContainerRef}
        role="log"
        aria-live="off"
        onScroll={handleScroll}
        className="max-h-40 overflow-y-auto rounded-md border border-border-subtle bg-background-subtle px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground select-text">
        {displayLines.length === 0 ? (
          <span>{t('agent.workspace.create.task.logs_empty')}</span>
        ) : (
          displayLines.map((line, index) => (
            <div key={`${index}:${line.slice(0, 24)}`} className="break-all whitespace-pre-wrap">
              {line}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

function WorkspaceCreationTaskCard({
  task,
  taskService
}: {
  readonly task: WorkspaceCreationTaskView
  readonly taskService: WorkspaceCreationTaskService
}) {
  const { t } = useTranslation()

  const title =
    task.status === 'running'
      ? t('agent.workspace.create.task.creating', { name: task.name })
      : task.status === 'succeeded'
        ? t('agent.workspace.create.task.created', { name: task.name })
        : t('agent.workspace.create.task.failed', { name: task.name })

  const statusText =
    task.phase === 'registering'
      ? t('agent.workspace.create.task.registering')
      : task.statusLine || t('agent.workspace.create.task.starting')

  return (
    <section
      aria-label={title}
      data-testid={`workspace-creation-task-${task.id}`}
      className="pointer-events-auto flex flex-col gap-2 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg [-webkit-app-region:no-drag]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkspaceIcon
            workspaceId={task.workspace?.id}
            icon={task.icon}
            size={16}
            className="text-muted-foreground"
          />
          {task.status === 'running' ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
          ) : task.status === 'succeeded' ? (
            <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
          ) : (
            <TriangleAlert className="size-3.5 shrink-0 text-error" aria-hidden="true" />
          )}
          <span className="truncate font-medium text-foreground text-xs">{title}</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip content={t('agent.workspace.create.task.logs')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-expanded={task.logsExpanded}
              aria-label={`${t('agent.workspace.create.task.logs')} ${task.name}`}
              onClick={() => taskService.toggleTaskLogs(task.id)}
              className="size-6 gap-0.5 text-muted-foreground hover:text-foreground">
              <Terminal className="size-3.5" aria-hidden="true" />
              {task.logsExpanded ? (
                <ChevronUp className="size-3" aria-hidden="true" />
              ) : (
                <ChevronDown className="size-3" aria-hidden="true" />
              )}
            </Button>
          </Tooltip>
          {task.status === 'running' ? (
            <Tooltip content={t('common.cancel')}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={task.phase === 'registering'}
                aria-label={`${t('common.cancel')} ${task.name}`}
                onClick={() => taskService.cancelTask(task.id)}
                className="size-6 text-muted-foreground hover:text-foreground">
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </Tooltip>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`${t('common.close')} ${task.name}`}
              onClick={() => taskService.dismissTask(task.id)}
              className="size-6 text-muted-foreground hover:text-foreground">
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      {task.status === 'running' ? (
        <div className="flex flex-col gap-1.5">
          <Progress value={task.percent} max={100} className="h-1" />
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span className="min-w-0 truncate">{statusText}</span>
            {task.percent !== undefined ? <span className="shrink-0 font-mono">{task.percent}%</span> : null}
          </div>
        </div>
      ) : null}

      {task.status === 'succeeded' ? (
        <div className="flex items-center justify-between gap-2 text-xs">
          <OverflowTitle title={task.workspace?.path ?? task.targetPathPreview}>
            <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">
              {task.workspace?.path ?? task.targetPathPreview}
            </span>
          </OverflowTitle>
          {!task.autoSelected && task.canSwitch ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void taskService.switchToTaskWorkspace(task.id)}
              className="h-6 min-h-0 shrink-0 px-2 text-[11px]">
              {t('agent.workspace.create.task.switch_to')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {task.status === 'failed' ? (
        <div className="flex flex-col gap-2">
          <div
            role="alert"
            className="rounded-lg border border-error-border bg-error-subtle px-2.5 py-1.5 text-error-subtle-foreground text-xs">
            {t(task.errorMessageKey ?? 'agent.workspace.create.task.error.unknown')}
          </div>
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => taskService.toggleTaskLogs(task.id)}
              className="h-6 min-h-0 gap-1 px-2 text-[11px]">
              <Terminal className="size-3" aria-hidden="true" />
              {t('agent.workspace.create.task.logs')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => taskService.requestEditTask(task.id)}
              className="h-6 min-h-0 gap-1 px-2 text-[11px]">
              <Pencil className="size-3" aria-hidden="true" />
              {t('common.edit')}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              onClick={() => taskService.retryTask(task.id)}
              className="h-6 min-h-0 gap-1 px-2 text-[11px]">
              <RotateCcw className="size-3" aria-hidden="true" />
              {t('common.retry')}
            </Button>
          </div>
        </div>
      ) : null}

      {task.logsExpanded ? <WorkspaceCreationLogDrawer task={task} t={t} /> : null}
    </section>
  )
}

export function WorkspaceCreationTaskDock({
  taskService = workspaceCreationTaskService
}: {
  readonly taskService?: WorkspaceCreationTaskService
}) {
  const tasks = useWorkspaceCreationTasks(taskService)
  const pendingEdit = usePendingWorkspaceCreationEdit(taskService)
  const { value: retainedPendingEdit } = useExitPresence(pendingEdit)

  if (tasks.length === 0 && !retainedPendingEdit) {
    return null
  }

  return (
    <>
      {tasks.length > 0 ? (
        <div
          aria-live="polite"
          className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2">
          {tasks.map((task) => (
            <WorkspaceCreationTaskCard key={task.id} task={task} taskService={taskService} />
          ))}
        </div>
      ) : null}

      {retainedPendingEdit ? (
        <Suspense fallback={null}>
          <WorkspaceCreateDialog
            open={pendingEdit !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                taskService.clearPendingEdit()
              }
            }}
            initialDraft={retainedPendingEdit.draft}
            onCreated={retainedPendingEdit.onCreated ?? (() => {})}
            shouldAutoSelectCreated={retainedPendingEdit.shouldAutoSelect}
            taskService={taskService}
          />
        </Suspense>
      ) : null}
    </>
  )
}
