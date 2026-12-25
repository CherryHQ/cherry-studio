import { ArrowLeft } from 'lucide-react'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button } from '@cherrystudio/ui'
import { AgentPlanBlock } from '@renderer/components/chat/messages/blocks/AgentPlanBlock'
import { isHiddenPart } from '@renderer/components/chat/messages/blocks/messagePartPresentation'
import { MessagePartsScopeProvider } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import { ToolBlockGroupContent } from '@renderer/components/chat/messages/blocks/ToolBlockGroup'
import { MessageContentProvider } from '@renderer/components/chat/messages/MessageContentProvider'
import { AgentFileDiffView } from '@renderer/components/chat/messages/tools/agent/AgentFileDiffView'
import { buildAgentRightPaneStatus } from '@renderer/components/chat/messages/tools/model/agentTaskStatus'
import type { AgentTurnDiffSummary } from '@renderer/components/chat/messages/tools/model/agentTurnDiffModel'
import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import { useSessionChangeIndex } from '@renderer/components/chat/messages/tools/model/useSessionChanges'
import { canRenderToolCall } from '@renderer/components/chat/messages/tools/registry/resolveToolRoute'
import { TaskStatusIcon } from '@renderer/components/chat/messages/tools/shared/TaskStatusIcon'
import { ToolInspectionContext } from '@renderer/components/chat/messages/tools/shared/ToolInspectionContext'
import { isSubagentToolCall } from '@renderer/components/chat/messages/tools/toolResponse'
import type { OpenAgentToolFlowInput } from '@renderer/components/chat/messages/types'
import { getMessageListPartId, toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { ToolChangesContext } from '@renderer/hooks/agent/useToolChanges'
import type { WorkCardData, WorkProcessRun } from '@shared/data/api/schemas/personalAssistant'

import { useWorkProcess } from './useWorkProcess'
import { workStatusKeys } from './WorkCard'

function TurnChanges({ turn }: { turn: AgentTurnDiffSummary }) {
  const { t } = useTranslation()
  return (
    <Accordion type="single" collapsible>
      <AccordionItem value={turn.turnId}>
        <AccordionTrigger className="py-2 text-xs">
          <span>{t('agent.diff.turn_scope_label', { turn: turn.turnNumber, count: turn.files.length })}</span>
          {turn.partial && <span className="text-muted-foreground">{t('agent.diff.partial')}</span>}
          <span className="ms-auto font-mono text-success">+{turn.totalAdditions}</span>
          <span className="font-mono text-destructive">−{turn.totalDeletions}</span>
        </AccordionTrigger>
        <AccordionContent className="space-y-2">
          {turn.files.map((file) => (
            <div key={file.path} className="min-w-0 space-y-1">
              <p className="select-text font-mono text-xs [overflow-wrap:anywhere]">{file.path}</p>
              <AgentFileDiffView filePath={file.path} hunks={turn.fileHunks.get(file.path) ?? []} />
            </div>
          ))}
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

function projectRun(run: WorkProcessRun) {
  const rows = Object.fromEntries(run.messages.map((message) => [message.id, message.parts]))
  const messages = run.messages.map((message) => toMessageListItem(message, { topicId: run.topicId }))
  const { tasks, runTasks } = buildAgentRightPaneStatus(
    run.messages,
    rows,
    {},
    {
      activeMessageIds: new Set(
        messages
          .filter((message) => run.status === 'running' && message.status === 'pending')
          .map((message) => message.id)
      ),
      liveBackgroundTaskIds: new Set()
    }
  )
  const subagents = new Set<string>()
  const turns = run.messages.map((message) => {
    const tools = message.parts.flatMap((part, index) => {
      if (isHiddenPart(part)) return []
      const id = getMessageListPartId(message, index)
      const view = projectToolCall(part, id)
      if (!view || view.execution.phase === 'awaiting-approval' || !canRenderToolCall(view)) return []
      if (isSubagentToolCall(view)) subagents.add(view.identity.toolCallId)
      return [{ id, part, view }]
    })
    const plans = message.parts.filter((part) => part.type === 'data-agent-plan').filter((part) => !isHiddenPart(part))
    return { message, tools, plans }
  })
  const otherTasks = runTasks.filter((task) => !task.toolUseId || !subagents.has(task.toolUseId))
  return { rows, messages, turns, tasks, otherTasks }
}

function RunActivity({
  run,
  onOpenFlow
}: {
  run: WorkProcessRun
  onOpenFlow: (input: OpenAgentToolFlowInput) => void
}) {
  const { t } = useTranslation()
  const { rows, messages, turns, tasks, otherTasks } = useMemo(() => projectRun(run), [run])
  const index = useSessionChangeIndex(run.topicId, undefined, run.messages, rows)
  const changes = useSyncExternalStore(index.subscribe, index.getSnapshot)
  const visible = turns.filter(
    ({ message, tools, plans }) => tools.length || plans.length || changes?.turnById.has(message.id)
  )
  return (
    <ToolChangesContext value={index}>
      <MessageContentProvider messages={messages} partsByMessageId={rows} actions={{ openAgentToolFlow: onOpenFlow }}>
        {[[t('agent.right_pane.info.plan'), tasks] as const, [t('agent.session.group.tasks'), otherTasks] as const].map(
          ([label, items]) =>
            items.length > 0 && (
              <section key={label} aria-label={label}>
                <h5 className="text-xs font-medium text-muted-foreground">{label}</h5>
                <ul className="space-y-1 pt-1">
                  {items.map((item) => (
                    <li key={item.id} className="flex items-start gap-1 text-sm">
                      <TaskStatusIcon status={item.status} />
                      <span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">
                        {(item.status === 'in_progress' && item.activeText) || item.title}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )
        )}
        {visible.map(({ message, tools, plans }) => {
          const diff = changes?.turnById.get(message.id)
          return (
            <MessagePartsScopeProvider key={message.id} messageId={message.id} parts={message.parts}>
              {plans.map((plan, index) => (
                <AgentPlanBlock key={plan.id ?? index} data={plan.data} />
              ))}
              {tools.length > 0 && <ToolBlockGroupContent items={tools} />}
              {diff && <TurnChanges turn={diff} />}
            </MessagePartsScopeProvider>
          )
        })}
        {!visible.length && !tasks.length && !otherTasks.length && (
          <p className="text-xs text-muted-foreground">{t('personal_assistant.work.no_activity')}</p>
        )}
      </MessageContentProvider>
    </ToolChangesContext>
  )
}

type Flow = { workerRef: string; steps: OpenAgentToolFlowInput[] }

export function WorkProcess({ work, workspaceId }: { work: WorkCardData; workspaceId?: string }) {
  const { t } = useTranslation()
  const [flow, setFlow] = useState<Flow>()
  const child = useMemo(
    () => flow && { workerRef: flow.workerRef, childPath: flow.steps.map((step) => step.toolCallId) },
    [flow]
  )
  const { data, error, isLoading, loadOlder } = useWorkProcess(work, workspaceId, child)
  const label = t('personal_assistant.work.process')
  return (
    <section aria-label={label} className="min-w-0 space-y-2 border-t border-border-subtle pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{label}</h3>
        {data && !error && (
          <span className="text-xs text-muted-foreground">
            {t(data.delivered ? 'personal_assistant.work.delivered' : 'personal_assistant.work.not_delivered')}
          </span>
        )}
      </div>
      {flow && (
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setFlow(flow.steps.length === 1 ? undefined : { ...flow, steps: flow.steps.slice(0, -1) })}>
            <ArrowLeft aria-hidden />
            {t('common.back')}
          </Button>
          {data && !error && (
            <span dir="auto" className="truncate text-sm">
              {flow.steps.at(-1)?.title ?? t('agent.right_pane.info.subagents')}
            </span>
          )}
        </div>
      )}
      {error || !data ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t(isLoading ? 'common.loading' : 'personal_assistant.work.process_unavailable')}
        </p>
      ) : (
        <ToolInspectionContext value>
          {loadOlder && (
            <Button variant="ghost" size="sm" disabled={isLoading} onClick={loadOlder}>
              {t('personal_assistant.work.load_older')}
            </Button>
          )}
          {!data.runs.length && (
            <p className="text-xs text-muted-foreground">{t('personal_assistant.work.no_activity')}</p>
          )}
          {data.runs.map((run) => (
            <div key={JSON.stringify([run.workRef, run.revision, child?.childPath])} className="min-w-0 space-y-2">
              {!child && (data.runs.length > 1 || run.workRef !== work.workRef) && (
                <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                  <h4 dir="auto" className="font-medium [overflow-wrap:anywhere]">
                    {run.title || t('personal_assistant.work.placeholder')}
                  </h4>
                  <span className="text-muted-foreground">{t(workStatusKeys[run.status])}</span>
                </div>
              )}
              <RunActivity
                run={run}
                onOpenFlow={(step) =>
                  setFlow({ workerRef: flow?.workerRef ?? run.workRef, steps: [...(flow?.steps ?? []), step] })
                }
              />
            </div>
          ))}
        </ToolInspectionContext>
      )}
    </section>
  )
}
