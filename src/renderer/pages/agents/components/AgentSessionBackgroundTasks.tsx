import { Bot, Clock3, Terminal, Workflow } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'
import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { useAgentSessionTaskEvents } from '@renderer/hooks/agent/useAgentSessionTaskEvents'
import { type AgentTaskFlowKind, resolveAgentTaskFlowKind } from '@shared/ai/agentSessionBackgroundTasks'

import { RunTaskStopButton } from './AgentRunTaskStops'
import { AgentStatusCapsulePopover } from './AgentStatusCapsulePopover'

interface Props {
  sessionId: string
  /** Foreground generation owns the single active shimmer; keep the capsule calm while it runs. */
  streaming?: boolean
  onOpenToolFlow?: (input: {
    toolCallId: string
    taskId?: string
    title?: string
    flowKind?: AgentTaskFlowKind
  }) => void
}

/** One composer-capsule segment. The unified status capsule places it beside the task-step segment. */
export function AgentBackgroundTaskSegment({ sessionId, streaming = false, onOpenToolFlow }: Props) {
  const { t } = useTranslation()
  const tasks = useAgentSessionBackgroundTasks(sessionId)
  const taskEvents = useAgentSessionTaskEvents(sessionId)
  if (tasks.length === 0) return null

  const label = t('agent.composer.background_running', { count: tasks.length })
  return (
    <AgentStatusCapsulePopover
      viewportTestId="agent-background-task-details"
      trigger={
        <button
          type="button"
          className="flex min-w-0 items-center gap-1.5 rounded-full px-1.5 py-1 text-inherit outline-none hover:bg-muted focus-visible:bg-accent/50">
          <Clock3 aria-hidden="true" size={14} className="shrink-0 text-muted-foreground" />
          <span aria-live="polite" className="min-w-0 truncate tabular-nums">
            {streaming ? label : <PlaceholderShimmerText>{label}</PlaceholderShimmerText>}
          </span>
        </button>
      }>
      <ul className="space-y-0.5">
        {tasks.map((task) => {
          const event = taskEvents[task.id]
          const flowKind = resolveAgentTaskFlowKind(task.type) ?? resolveAgentTaskFlowKind(event?.taskType)
          const workflow = flowKind === 'workflow'
          const subagent = flowKind === 'subagent'
          const toolCallId = task.toolCallId ?? event?.toolUseId
          const content = (
            <>
              {workflow ? (
                <Workflow aria-hidden="true" size={14} className="shrink-0 text-muted-foreground" />
              ) : subagent ? (
                <Bot aria-hidden="true" size={14} className="shrink-0 text-muted-foreground" />
              ) : (
                <Terminal aria-hidden="true" size={14} className="shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate text-xs leading-4" title={task.description}>
                {task.description}
              </span>
            </>
          )
          return (
            <li key={task.id} className="flex min-w-0 items-center gap-1.5">
              {toolCallId && onOpenToolFlow ? (
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left hover:bg-accent/50 focus-visible:bg-accent focus-visible:outline-none"
                  onClick={() =>
                    onOpenToolFlow({
                      toolCallId,
                      taskId: task.id,
                      title: task.description,
                      ...(flowKind ? { flowKind } : {})
                    })
                  }>
                  {content}
                </button>
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5">{content}</div>
              )}
              {event?.canStop !== false && <RunTaskStopButton sessionId={sessionId} taskId={task.id} />}
            </li>
          )
        })}
      </ul>
    </AgentStatusCapsulePopover>
  )
}
