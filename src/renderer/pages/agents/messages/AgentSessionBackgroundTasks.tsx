import { isToolUIPart } from 'ai'
import { Loader2, Workflow } from 'lucide-react'
import { use } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { BackgroundShellContext } from '@renderer/components/chat/messages/blocks/BackgroundShellContext'
import { useMessageParts, useMessagePartsScopeId } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import { useMessageListActions } from '@renderer/components/chat/messages/MessageListProvider'
import { collectSubagentIdentifiersFromPart } from '@renderer/components/chat/messages/tools/toolResponse'
import HorizontalScrollContainer from '@renderer/components/HorizontalScrollContainer'
import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import type { CherryMessagePart } from '@shared/data/types/message'

interface Props {
  sessionId: string
}

function isSubagentAnchoredInParts(
  parts: readonly CherryMessagePart[],
  task: { id: string; type: string; toolCallId?: string }
): boolean {
  if (task.type !== 'subagent' && task.type !== 'local_agent') return false
  return parts.some((part) => {
    if (part.type === 'data-agent-task-event') {
      return part.data.taskId === task.id && Boolean(part.data.toolUseId)
    }
    if (!isToolUIPart(part)) return false
    if (task.toolCallId && part.toolCallId === task.toolCallId) return true
    return collectSubagentIdentifiersFromPart(part).includes(task.id)
  })
}

export default function AgentSessionBackgroundTasks({ sessionId }: Props) {
  const { t } = useTranslation()
  const { openAgentToolFlow } = useMessageListActions()
  const tasks = useAgentSessionBackgroundTasks(sessionId)
  const messageId = useMessagePartsScopeId()
  const parts = useMessageParts(messageId ?? '')
  const shells = use(BackgroundShellContext)
  const backgroundTasks = tasks.filter(
    (task) =>
      !(task.type === 'local_bash' && task.toolCallId && shells.has(task.toolCallId)) &&
      !(openAgentToolFlow && isSubagentAnchoredInParts(parts, task))
  )

  if (backgroundTasks.length === 0) return null

  return (
    <div
      aria-label={t('agent.composer.background_running', { count: backgroundTasks.length })}
      className="mt-2 flex max-w-full min-w-0">
      <HorizontalScrollContainer
        dependencies={[backgroundTasks]}
        gap="4px"
        classNames={{ content: 'items-center pr-8' }}>
        {backgroundTasks.map((task) => {
          const isWorkflow = task.type === 'local_workflow'
          const toolCallId = task.type === 'subagent' || task.type === 'local_agent' ? task.toolCallId : undefined
          const content = (
            <>
              {isWorkflow ? (
                <Workflow aria-hidden="true" size={12} className="shrink-0" />
              ) : (
                <Loader2
                  aria-hidden="true"
                  size={12}
                  className="lucide-custom shrink-0 motion-safe:animate-spin text-info"
                />
              )}
              <span className="max-w-60 truncate">{task.description}</span>
            </>
          )

          return toolCallId && openAgentToolFlow ? (
            <Button
              key={task.id}
              type="button"
              variant="ghost"
              className="h-auto min-w-0 shrink-0 gap-1.5 rounded-lg border border-border-subtle bg-muted/30 px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() =>
                openAgentToolFlow({
                  toolCallId,
                  title: task.description
                })
              }>
              {content}
            </Button>
          ) : (
            <div
              key={task.id}
              className="flex min-w-0 shrink-0 items-center gap-1.5 rounded-lg border border-border-subtle bg-muted/30 px-2.5 py-1 text-xs font-medium text-muted-foreground">
              {content}
            </div>
          )
        })}
      </HorizontalScrollContainer>
    </div>
  )
}
