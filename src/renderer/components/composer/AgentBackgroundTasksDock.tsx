import { CircleStop, Loader2, Workflow } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import type { OpenAgentToolFlowInput } from '@renderer/components/chat/messages/types'
import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { useAgentSessionTaskEvents } from '@renderer/hooks/agent/useAgentSessionTaskEvents'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { AgentSessionBackgroundTask } from '@shared/ai/agentSessionBackgroundTasks'

import { ComposerDockCard } from './ComposerDockCard'

const logger = loggerService.withContext('AgentBackgroundTasksDock')

function TaskIcon({ task }: { task: AgentSessionBackgroundTask }) {
  return task.type === 'local_workflow' ? (
    <Workflow aria-hidden="true" className="size-3.5 shrink-0" />
  ) : (
    <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
  )
}

function BackgroundTaskRow({
  task,
  onOpenFlow,
  onStop,
  stopping
}: {
  task: AgentSessionBackgroundTask
  onOpenFlow?: () => void
  onStop?: () => void
  stopping: boolean
}) {
  const { t } = useTranslation()
  const stopLabel = t('agent.right_pane.status.stop_run_task')
  const content = (
    <>
      <TaskIcon task={task} />
      <span className="min-w-0 truncate">{task.description}</span>
    </>
  )

  return (
    <div
      className={cn(
        'group flex items-center gap-1.5 rounded-[12px] bg-muted/40 px-2 py-1.5 text-sm text-foreground',
        onOpenFlow && 'hover:bg-muted'
      )}>
      {onOpenFlow ? (
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-h-0 min-w-0 flex-1 justify-start gap-1.5 p-0 text-sm font-normal shadow-none hover:bg-transparent"
          onClick={onOpenFlow}>
          {content}
        </Button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">{content}</div>
      )}
      {onStop && (
        <Tooltip placement="top" content={stopLabel}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-7 shrink-0 text-muted-foreground opacity-0 shadow-none transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
            aria-label={stopLabel}
            disabled={stopping}
            onClick={onStop}>
            <CircleStop className="size-4" />
          </Button>
        </Tooltip>
      )}
    </div>
  )
}

/**
 * Card above the queued follow-ups that lists a session's running background tasks. A subagent's row
 * opens its Flow view, and each stoppable task's row stops that task alone.
 */
export function AgentBackgroundTasksDock({
  sessionId,
  onOpenFlow
}: {
  sessionId: string
  onOpenFlow?: (input: OpenAgentToolFlowInput) => void
}) {
  const { t } = useTranslation()
  const tasks = useAgentSessionBackgroundTasks(sessionId)
  const taskEvents = useAgentSessionTaskEvents(sessionId)
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set())
  if (tasks.length === 0) return null

  const stop = async (taskId: string) => {
    if (stopping.has(taskId)) return
    setStopping((current) => new Set(current).add(taskId))
    let accepted = false
    try {
      accepted = await ipcApi.request('ai.agent.session.stop_background_task', { sessionId, taskId })
    } catch (error) {
      logger.warn('Failed to stop background task', { sessionId, taskId, error })
    }
    if (accepted) return
    setStopping((current) => {
      const next = new Set(current)
      next.delete(taskId)
      return next
    })
    toast.error(t('agent.right_pane.status.stop_run_task_failed'))
  }

  return (
    <ComposerDockCard
      title={
        <>
          <TaskIcon task={tasks[0]} />
          <span className="shrink-0">{t('agent.composer.background_tasks.title', { count: tasks.length })}</span>
          <span className="min-w-0 truncate">
            · {tasks.map((task) => task.description).join(t('agent.composer.background_tasks.list_separator'))}
          </span>
        </>
      }>
      <div className="flex flex-col gap-1">
        {tasks.map((task) => {
          const toolCallId = task.type === 'subagent' || task.type === 'local_agent' ? task.toolCallId : undefined
          return (
            <BackgroundTaskRow
              key={task.id}
              task={task}
              onOpenFlow={
                toolCallId && onOpenFlow ? () => onOpenFlow({ toolCallId, title: task.description }) : undefined
              }
              onStop={taskEvents[task.id]?.canStop === false ? undefined : () => void stop(task.id)}
              stopping={stopping.has(task.id)}
            />
          )
        })}
      </div>
    </ComposerDockCard>
  )
}
