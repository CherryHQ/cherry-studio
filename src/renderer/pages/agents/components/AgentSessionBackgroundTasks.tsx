import { Bot, Clock3, Terminal, Workflow } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { HoverCard, HoverCardContent, HoverCardTrigger, ScrollArea } from '@cherrystudio/ui'
import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'
import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { useAgentSessionTaskEvents } from '@renderer/hooks/agent/useAgentSessionTaskEvents'

import { RunTaskStopButton } from './AgentRunTaskStops'

interface Props {
  sessionId: string
  /** Foreground generation owns the single active shimmer; keep the capsule calm while it runs. */
  streaming?: boolean
  onOpenToolFlow?: (input: { toolCallId: string; title?: string }) => void
}

/** One composer-capsule segment. The unified status capsule places it beside the task-step segment. */
export function AgentBackgroundTaskSegment({ sessionId, streaming = false, onOpenToolFlow }: Props) {
  const { t } = useTranslation()
  const tasks = useAgentSessionBackgroundTasks(sessionId)
  const taskEvents = useAgentSessionTaskEvents(sessionId)
  if (tasks.length === 0) return null

  const label = t('agent.composer.background_running', { count: tasks.length })
  return (
    <HoverCard openDelay={120} closeDelay={100}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          className="flex min-w-0 items-center gap-1.5 rounded-full px-1.5 py-1 text-inherit outline-none hover:bg-muted focus-visible:bg-accent/50">
          <Clock3 aria-hidden="true" size={14} className="shrink-0 text-muted-foreground" />
          <span aria-live="polite" className="min-w-0 truncate tabular-nums">
            {streaming ? label : <PlaceholderShimmerText>{label}</PlaceholderShimmerText>}
          </span>
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        align="center"
        side="top"
        sideOffset={8}
        className="w-72 max-w-[calc(100vw-2rem)] overflow-hidden p-2.5 shadow-lg">
        <ScrollArea viewportProps={{ 'data-testid': 'agent-background-task-details' }} className="max-h-64">
          <ul className="space-y-1 pr-1">
            {tasks.map((task) => {
              const workflow = task.type === 'local_workflow'
              const subagent = task.type === 'subagent' || task.type === 'local_agent'
              const event = taskEvents[task.id]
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
                  <span className="min-w-0 flex-1 truncate text-xs leading-5" title={task.description}>
                    {task.description}
                  </span>
                </>
              )
              return (
                <li key={task.id} className="flex min-w-0 items-center gap-1">
                  {toolCallId && onOpenToolFlow ? (
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-muted focus-visible:bg-accent/50"
                      onClick={() => onOpenToolFlow({ toolCallId, title: task.description })}>
                      {content}
                    </button>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1">{content}</div>
                  )}
                  {event?.canStop !== false && <RunTaskStopButton sessionId={sessionId} taskId={task.id} />}
                </li>
              )
            })}
          </ul>
        </ScrollArea>
      </HoverCardContent>
    </HoverCard>
  )
}
