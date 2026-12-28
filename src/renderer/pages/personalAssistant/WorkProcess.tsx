import { ArrowLeft, ChevronRight, LoaderCircle } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button, ScrollArea } from '@cherrystudio/ui'
import { isHiddenPart } from '@renderer/components/chat/messages/blocks/messagePartPresentation'
import { MessagePartsScopeProvider } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import { MessageContentProvider } from '@renderer/components/chat/messages/MessageContentProvider'
import { AgentFileDiffView } from '@renderer/components/chat/messages/tools/agent/AgentFileDiffView'
import { buildAgentRightPaneStatus } from '@renderer/components/chat/messages/tools/model/agentTaskStatus'
import type { AgentTurnDiffSummary } from '@renderer/components/chat/messages/tools/model/agentTurnDiffModel'
import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import {
  getToolCallErrorText,
  getToolCallOutput,
  isToolCallActive,
  isToolCallError,
  isToolCallTerminal,
  toolDisplayTitle,
  type ToolCallView
} from '@renderer/components/chat/messages/tools/model/toolCallView'
import { useSessionChangeIndex } from '@renderer/components/chat/messages/tools/model/useSessionChanges'
import { canRenderToolCall } from '@renderer/components/chat/messages/tools/registry/resolveToolRoute'
import { DeferredToolDetails } from '@renderer/components/chat/messages/tools/shared/DeferredToolDetails'
import { ToolInspectionContext } from '@renderer/components/chat/messages/tools/shared/ToolInspectionContext'
import { isSubagentToolCall } from '@renderer/components/chat/messages/tools/toolResponse'
import type { OpenAgentToolFlowInput } from '@renderer/components/chat/messages/types'
import { getMessageListPartId, toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { ToolChangesContext } from '@renderer/hooks/agent/useToolChanges'
import { cn } from '@renderer/utils/style'
import type { WorkCardData, WorkProcessRun } from '@shared/data/api/schemas/personalAssistant'
import type { PersonalAssistantApproval } from '@shared/ipc/schemas/ai'
import { isPlainRecord } from '@shared/utils/type'

import { InlineProcessApprovalStep } from './PersonalAssistantApprovals'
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

function readInputString(input: unknown, keys: readonly string[]): string | undefined {
  if (!isPlainRecord(input)) return undefined
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function getFilePath(view: ToolCallView): string | undefined {
  if (view.canonical && 'filePath' in view.canonical && typeof view.canonical.filePath === 'string') {
    if (view.canonical.filePath.trim().length > 0) return view.canonical.filePath.trim()
  }
  return readInputString(view.input, ['file_path', 'filePath', 'path'])
}

function getBasename(filePath: string): string {
  const segments = filePath.split(/[/\\]+/).filter(Boolean)
  return segments.at(-1) ?? filePath
}

function getPrimaryTargetKey(view: ToolCallView): string {
  const kind = view.canonical?.kind
  if (kind === 'shell' || view.identity.displayName === 'Bash' || view.identity.displayName === 'PowerShell') {
    const cmd =
      (kind === 'shell' && typeof view.canonical.command === 'string' ? view.canonical.command : undefined) ??
      readInputString(view.input, ['command'])
    return cmd?.replace(/\s+/g, ' ').trim() ?? ''
  }
  const filePath = getFilePath(view)
  if (filePath) return filePath
  return readInputString(view.input, ['description', 'query', 'pattern', 'url', 'path']) ?? ''
}

function matchesPendingApproval(view: ToolCallView, pendingApprovals?: readonly PersonalAssistantApproval[]): boolean {
  if (!pendingApprovals?.length || isToolCallTerminal(view)) return false
  const wireLower = view.identity.wireName.toLowerCase()
  const displayLower = view.identity.displayName.toLowerCase()
  const isShell = view.canonical?.kind === 'shell' || displayLower === 'bash' || displayLower === 'powershell'
  return pendingApprovals.some((approval) => {
    if (approval.approvalId === view.identity.toolCallId) return true
    if (approval.preview.kind === 'tool') {
      const target = approval.preview.toolName.toLowerCase()
      return target === wireLower || target === displayLower
    }
    if (approval.preview.kind === 'shell') {
      return isShell
    }
    return false
  })
}

function TimelineStep({
  active,
  isFirst,
  isLast,
  children
}: {
  active: boolean
  isFirst: boolean
  isLast: boolean
  children: React.ReactNode
}) {
  return (
    <div data-timeline-step="" className="flex items-stretch gap-2.5 text-[13px] leading-5">
      <div aria-hidden className="flex w-3.5 shrink-0 flex-col items-center">
        <span
          data-timeline-line="top"
          className={cn('w-px shrink-0', active ? 'h-[3px]' : 'h-1.5', isFirst ? 'bg-transparent' : 'bg-border')}
        />
        {active ? (
          <LoaderCircle className="size-3.5 shrink-0 text-warning motion-safe:animate-spin" />
        ) : (
          <span className="size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground/55 bg-background" />
        )}
        <span
          data-timeline-line="bottom"
          className={cn('w-px min-h-1.5 flex-1', isLast ? 'bg-transparent' : 'bg-border')}
        />
      </div>
      <div className={cn('min-w-0 flex-1', !isLast && 'pb-1.5')}>{children}</div>
    </div>
  )
}

function ProcessToolStep({
  view,
  runRunning,
  isFirst,
  isLast,
  onOpenFlow
}: {
  view: ToolCallView
  runRunning: boolean
  isFirst: boolean
  isLast: boolean
  onOpenFlow: (input: OpenAgentToolFlowInput) => void
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const active = runRunning && isToolCallActive(view)

  if (isSubagentToolCall(view)) {
    const description =
      (view.canonical?.kind === 'subagent' && typeof view.canonical.description === 'string'
        ? view.canonical.description.trim()
        : undefined) ||
      readInputString(view.input, ['description', 'prompt']) ||
      toolDisplayTitle(view.identity, t)
    return (
      <TimelineStep active={active} isFirst={isFirst} isLast={isLast}>
        <button
          type="button"
          onClick={() => onOpenFlow({ toolCallId: view.identity.toolCallId, title: description })}
          className="flex w-full min-w-0 items-center justify-between gap-2 rounded-sm text-left text-foreground hover:underline">
          <span dir="auto" className="min-w-0 truncate">
            {description}
          </span>
          <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </TimelineStep>
    )
  }

  const canonicalKind = view.canonical?.kind
  const displayName = view.identity.displayName
  const verb = toolDisplayTitle(view.identity, t)
  const filePath = getFilePath(view)
  const isWriteOrEdit =
    canonicalKind === 'write' ||
    canonicalKind === 'edit' ||
    canonicalKind === 'multi_edit' ||
    displayName === 'Write' ||
    displayName === 'Edit' ||
    displayName === 'MultiEdit'
  const isRead = canonicalKind === 'read' || displayName === 'Read'
  const isShell = canonicalKind === 'shell' || displayName === 'Bash' || displayName === 'PowerShell'

  let labelContent: React.ReactNode
  if (isWriteOrEdit && filePath) {
    const fileName = getBasename(filePath)
    labelContent = (
      <span className="flex min-w-0 items-baseline gap-1.5" title={filePath}>
        <span className="shrink-0 text-muted-foreground">{verb}</span>
        <span className="min-w-0 truncate font-medium text-foreground">{fileName}</span>
      </span>
    )
  } else if (isRead && filePath) {
    const fileName = getBasename(filePath)
    const offset = isPlainRecord(view.input) && typeof view.input.offset === 'number' ? view.input.offset : undefined
    labelContent = (
      <span className="flex min-w-0 items-baseline gap-1.5" title={filePath}>
        <span className="shrink-0 text-muted-foreground">{verb}</span>
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
          {fileName}
          {offset !== undefined ? <span>:{offset}</span> : null}
        </span>
      </span>
    )
  } else if (isShell) {
    const command =
      (canonicalKind === 'shell' && typeof view.canonical?.command === 'string'
        ? view.canonical.command.trim()
        : undefined) ?? readInputString(view.input, ['command'])
    const singleLine = command?.replace(/\s+/g, ' ').trim()
    labelContent = singleLine ? (
      <span className="min-w-0 truncate font-mono text-xs text-foreground" title={command}>
        {singleLine}
      </span>
    ) : (
      <span className="min-w-0 truncate text-foreground">{verb}</span>
    )
  } else {
    const detail = readInputString(view.input, ['query', 'pattern', 'url', 'path', 'description'])
    labelContent = detail ? (
      <span className="flex min-w-0 items-baseline gap-1.5" title={detail}>
        <span className="shrink-0 text-foreground">{verb}</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">{detail}</span>
      </span>
    ) : (
      <span className="min-w-0 truncate text-foreground">{verb}</span>
    )
  }

  const output = getToolCallOutput(view)
  const errorText = getToolCallErrorText(view)
  const hasDeferred = output?.storage === 'deferred'
  const inlineText = output?.storage === 'inline' ? output.text?.trim() : undefined
  const detailText = inlineText || errorText?.trim()
  const expandable = Boolean(hasDeferred || detailText)

  return (
    <TimelineStep active={active} isFirst={isFirst} isLast={isLast}>
      {expandable ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left hover:underline">
          {labelContent}
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-1.5">{labelContent}</div>
      )}
      {expanded && hasDeferred ? (
        <div className="mt-1.5 rounded-lg border border-border-subtle bg-muted/30 p-2.5">
          <DeferredToolDetails resultRef={output.ref.$deferredToolResult} />
        </div>
      ) : expanded && detailText ? (
        <ScrollArea className="mt-1.5 max-h-40 rounded-lg border border-border-subtle bg-muted/30">
          <pre className="m-0 p-2.5 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground">
            {detailText}
          </pre>
        </ScrollArea>
      ) : null}
    </TimelineStep>
  )
}

function projectRun(run: WorkProcessRun, pendingApprovals?: readonly PersonalAssistantApproval[]) {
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
    const rawTools = message.parts.flatMap((part, index) => {
      if (isHiddenPart(part)) return []
      const id = getMessageListPartId(message, index)
      const view = projectToolCall(part, id)
      if (!view || view.execution.phase === 'awaiting-approval' || !canRenderToolCall(view)) return []
      if (matchesPendingApproval(view, pendingApprovals)) return []
      if (isSubagentToolCall(view)) subagents.add(view.identity.toolCallId)
      return [{ id, part, view }]
    })
    // Collapse back-to-back identical failed retry probes into one calm checklist row.
    const tools = rawTools.filter((item, index) => {
      if (index === 0 || !isToolCallError(item.view)) return true
      const prev = rawTools[index - 1]
      if (!isToolCallError(prev.view)) return true
      return (
        item.view.identity.wireName !== prev.view.identity.wireName ||
        getPrimaryTargetKey(item.view) !== getPrimaryTargetKey(prev.view)
      )
    })
    return { message, tools }
  })
  const otherTasks = runTasks.filter((task) => !task.toolUseId || !subagents.has(task.toolUseId))
  return { rows, messages, turns, tasks, otherTasks }
}

function RunActivity({
  run,
  pendingApprovals,
  onOpenFlow
}: {
  run: WorkProcessRun
  pendingApprovals?: readonly PersonalAssistantApproval[]
  onOpenFlow: (input: OpenAgentToolFlowInput) => void
}) {
  const { t } = useTranslation()
  const { rows, messages, turns, tasks, otherTasks } = useMemo(
    () => projectRun(run, pendingApprovals),
    [run, pendingApprovals]
  )
  const index = useSessionChangeIndex(run.topicId, undefined, run.messages, rows)
  const changes = useSyncExternalStore(index.subscribe, index.getSnapshot)
  const visible = turns.filter(({ message, tools }) => tools.length > 0 || changes?.turnById.has(message.id))
  const checklistItems = [...tasks, ...otherTasks]
  const totalSteps = checklistItems.length + visible.reduce((sum, turn) => sum + turn.tools.length, 0)
  const turnDiffs = visible.flatMap(({ message }) => {
    const diff = changes?.turnById.get(message.id)
    return diff ? [{ message, diff }] : []
  })
  const hasAny = totalSteps > 0 || turnDiffs.length > 0
  let stepCursor = checklistItems.length

  return (
    <ToolChangesContext value={index}>
      <MessageContentProvider messages={messages} partsByMessageId={rows} actions={{ openAgentToolFlow: onOpenFlow }}>
        {hasAny ? (
          <div>
            {totalSteps > 0 ? (
              <div className="flex flex-col text-[13px] leading-5">
                {checklistItems.map((item, index) => {
                  const active = item.status === 'in_progress'
                  return (
                    <TimelineStep key={item.id} active={active} isFirst={index === 0} isLast={index === totalSteps - 1}>
                      <span
                        dir="auto"
                        className={
                          active
                            ? 'block min-w-0 text-muted-foreground [overflow-wrap:anywhere]'
                            : 'block min-w-0 text-foreground [overflow-wrap:anywhere]'
                        }>
                        {(active && item.activeText) || item.title}
                      </span>
                    </TimelineStep>
                  )
                })}
                {visible.map(({ message, tools }) => {
                  if (!tools.length) return null
                  const startIndex = stepCursor
                  stepCursor += tools.length
                  return (
                    <MessagePartsScopeProvider key={message.id} messageId={message.id} parts={message.parts}>
                      {tools.map((item, toolIndex) => {
                        const absoluteIndex = startIndex + toolIndex
                        return (
                          <ProcessToolStep
                            key={item.id}
                            view={item.view}
                            runRunning={run.status === 'running'}
                            isFirst={absoluteIndex === 0}
                            isLast={absoluteIndex === totalSteps - 1}
                            onOpenFlow={onOpenFlow}
                          />
                        )
                      })}
                    </MessagePartsScopeProvider>
                  )
                })}
              </div>
            ) : null}
            {turnDiffs.length > 0 ? (
              <div className={cn(totalSteps > 0 && 'mt-2', 'space-y-1.5')}>
                {turnDiffs.map(({ message, diff }) => (
                  <MessagePartsScopeProvider key={message.id} messageId={message.id} parts={message.parts}>
                    <TurnChanges turn={diff} />
                  </MessagePartsScopeProvider>
                ))}
              </div>
            ) : null}
          </div>
        ) : !pendingApprovals?.length ? (
          <p className="text-xs text-muted-foreground">{t('personal_assistant.work.no_activity')}</p>
        ) : null}
      </MessageContentProvider>
    </ToolChangesContext>
  )
}

type Flow = { workerRef: string; steps: OpenAgentToolFlowInput[] }

export function WorkProcess({
  work,
  workspaceId,
  pendingApprovals,
  onRespondApproval,
  onPreviewWork
}: {
  work: WorkCardData
  workspaceId?: string
  pendingApprovals?: readonly PersonalAssistantApproval[]
  onRespondApproval?: (approvalId: string, approved: boolean) => Promise<boolean>
  onPreviewWork?: (workRef: string) => void
}) {
  const { t } = useTranslation()
  const [flow, setFlow] = useState<Flow>()
  const inlineApprovalRef = useRef<HTMLDivElement>(null)
  const firstPendingApprovalId = pendingApprovals?.[0]?.approvalId
  useEffect(() => {
    if (!firstPendingApprovalId) return
    inlineApprovalRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [firstPendingApprovalId])
  const child = useMemo(
    () => flow && { workerRef: flow.workerRef, childPath: flow.steps.map((step) => step.toolCallId) },
    [flow]
  )
  const { data, error, isLoading, loadOlder } = useWorkProcess(work, workspaceId, child)
  const label = t('personal_assistant.work.process')
  return (
    <section aria-label={label} className="min-w-0 space-y-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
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
        <p role="status" className="text-xs text-muted-foreground">
          {t(isLoading ? 'common.loading' : 'personal_assistant.work.process_unavailable')}
        </p>
      ) : (
        <ToolInspectionContext value>
          {loadOlder && (
            <Button variant="ghost" size="sm" disabled={isLoading} onClick={loadOlder}>
              {t('personal_assistant.work.load_older')}
            </Button>
          )}
          {!data.runs.length && !pendingApprovals?.length && (
            <p className="text-xs text-muted-foreground">{t('personal_assistant.work.no_activity')}</p>
          )}
          {data.runs.map((run) => (
            <div key={JSON.stringify([run.workRef, run.revision, child?.childPath])} className="min-w-0 space-y-2.5">
              {!child && (data.runs.length > 1 || run.workRef !== work.workRef) && (
                <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                  <h4 dir="auto" className="font-medium text-foreground [overflow-wrap:anywhere]">
                    {run.title || t('personal_assistant.work.placeholder')}
                  </h4>
                  <span className="text-muted-foreground">{t(workStatusKeys[run.status])}</span>
                </div>
              )}
              <RunActivity
                run={run}
                pendingApprovals={pendingApprovals}
                onOpenFlow={(step) =>
                  setFlow({ workerRef: flow?.workerRef ?? run.workRef, steps: [...(flow?.steps ?? []), step] })
                }
              />
            </div>
          ))}
        </ToolInspectionContext>
      )}
      {pendingApprovals?.length && onRespondApproval ? (
        <div ref={inlineApprovalRef} className="space-y-3 pt-1">
          {pendingApprovals.map((approval, index) => (
            <InlineProcessApprovalStep
              key={approval.approvalId}
              approval={approval}
              position={pendingApprovals.length > 1 ? `${index + 1} / ${pendingApprovals.length}` : undefined}
              respond={(approved) => onRespondApproval(approval.approvalId, approved)}
              onPreviewWork={onPreviewWork}
            />
          ))}
        </div>
      ) : null}
    </section>
  )
}
