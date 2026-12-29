import {
  Bot,
  CheckCircle,
  Circle,
  CircleDot,
  CircleStop,
  Copy,
  FolderOpen,
  Gauge,
  ChartPie,
  ListChecks,
  Monitor,
  Package,
  Plug,
  Settings2,
  Terminal,
  TriangleAlert,
  Workflow,
  Zap
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { renderAgentEntityIcon } from '@renderer/components/chat/resourceList/base'
import { CommandShortcut } from '@renderer/components/command'
import { ComputerUseAppIcon } from '@renderer/components/ComputerUseAppIcon'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { OpenTargetButton } from '@renderer/components/OpenTarget'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { useAgentOverviewSlots } from '@renderer/components/plugins/AgentOverviewSlots'
import { settingsFlatDividerClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider } from '@renderer/components/SettingsPrimitives'
import { sourceCode, StreamText } from '@renderer/components/StreamText'
import { usePreference } from '@renderer/data/hooks/usePreference'
import type { TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { AgentDelegationListItem } from '@shared/ai/agentSessionDelivery'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentDetailsSectionConfig } from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import type { ComputerUseControl } from '@shared/ipc/schemas/computerUse'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

import { RunTaskStopButton } from '../AgentRunTaskStops'
import { AgentDetailsCustomize } from './AgentDetailsCustomize'
import type {
  AgentRightPaneStatus,
  AgentRunTask,
  AgentStatusTask,
  AgentToolFlowOpenInput
} from './agentRightPaneProjection'
import {
  AgentSubagentsList,
  formatCompactTokenCount,
  SubagentContextRing,
  SubagentModelPill
} from './AgentSubagentsPane'
import { OverviewSection } from './OverviewSection'
import { getAutomationsIndicator, getAutomationsSummary, SessionAutomationsList } from './SessionAutomationsSection'
import { type SessionMcpConnectorGroup, SessionMcpConnectorsList } from './SessionMcpConnectorsSection'

const PREVIEW_ROW_LIMIT = 4

export { AgentRunTaskStopsProvider, RunTaskStopButton } from '../AgentRunTaskStops'

/** A shell run is a command, not an agent — the two read differently, so they get separate sections. */
function isShellRunTask(task: AgentRunTask): boolean {
  const type = task.taskType ?? ''
  return type.includes('bash') || type.includes('shell')
}

function isSubagentRunTask(task: AgentRunTask): boolean {
  return task.taskType === 'subagent' || task.taskType === 'local_agent' || Boolean(task.subagentType)
}

function isLocalWorkflowRunTask(task: AgentRunTask): boolean {
  return task.taskType === 'local_workflow'
}

function SubagentRunTaskList({
  tasks,
  sessionId,
  activeAgent,
  activeModelLabel,
  contextWindow,
  onOpenFlow
}: {
  tasks: AgentRunTask[]
  sessionId?: string
  activeAgent?: AgentEntity | null
  activeModelLabel?: string
  contextWindow?: number | null
  onOpenFlow?: (input: AgentToolFlowOpenInput) => void
}) {
  return (
    <div className="space-y-0.5">
      {tasks.map((task) => {
        const toolCallId = onOpenFlow && isSubagentRunTask(task) ? task.toolUseId : undefined
        const primaryLabel = task.status === 'in_progress' && task.activeText ? task.activeText : task.title
        const tooltipText = [primaryLabel, task.summary && task.summary !== primaryLabel ? task.summary : undefined]
          .filter(Boolean)
          .join('\n')
        const pillLabel =
          activeModelLabel ??
          (task.subagentType &&
          task.subagentType !== 'subagent' &&
          task.subagentType !== 'local_agent' &&
          task.subagentType !== 'self'
            ? task.subagentType
            : undefined)
        const totalTokens = task.usage?.totalTokens
        const usagePercentage =
          typeof totalTokens === 'number' && typeof contextWindow === 'number' && contextWindow > 0
            ? Math.min(100, Math.max(0, (totalTokens / contextWindow) * 100))
            : null
        const rowContent = (
          <>
            <TaskStatusIcon status={task.status} subtleCompleted />
            {activeAgent ? (
              <span className="flex shrink-0 items-center" data-testid="subagent-agent-logo" aria-hidden="true">
                {renderAgentEntityIcon('emoji', activeAgent, null, 15)}
              </span>
            ) : null}
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-5 text-foreground">
              <StreamText
                live={task.status === 'in_progress' && !!task.activeText}
                source={primaryLabel}
                settings={sourceCode}
              />
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {usagePercentage !== null ? (
                <SubagentContextRing percentage={usagePercentage} title={formatRunTaskUsage(task.usage)} />
              ) : typeof totalTokens === 'number' ? (
                <span
                  className="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground"
                  title={formatRunTaskUsage(task.usage)}>
                  {formatCompactTokenCount(totalTokens)}
                </span>
              ) : null}
              {pillLabel ? (
                <SubagentModelPill label={pillLabel} title={formatRunTaskUsage(task.usage) ?? pillLabel} />
              ) : null}
            </span>
          </>
        )

        return (
          <div
            key={task.id}
            className="group flex min-h-8 items-center gap-1 rounded-lg px-1 py-0.5 transition-colors hover:bg-accent/70">
            <Tooltip asChild delay={400} content={tooltipText || undefined}>
              {toolCallId ? (
                <button
                  type="button"
                  onClick={() => onOpenFlow?.({ toolCallId, title: task.title })}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm px-1 py-1 text-left">
                  {rowContent}
                </button>
              ) : (
                <div tabIndex={0} className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1 py-1">
                  {rowContent}
                </div>
              )}
            </Tooltip>
            {task.status === 'in_progress' && task.canStop !== false && (
              <RunTaskStopButton
                sessionId={sessionId}
                taskId={task.id}
                className="mt-0 size-6 opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

function SubagentTasksContent({
  tasks,
  sessionId,
  activeAgent,
  activeModelLabel,
  contextWindow,
  onOpenFlow
}: {
  tasks: AgentRunTask[]
  sessionId?: string
  activeAgent?: AgentEntity | null
  activeModelLabel?: string
  contextWindow?: number | null
  onOpenFlow?: (input: AgentToolFlowOpenInput) => void
}) {
  const { t } = useTranslation()
  const [showFinished, setShowFinished] = useState(false)
  const [showAllFinished, setShowAllFinished] = useState(false)
  const current = tasks
    .filter((task) => task.status !== 'completed' && task.status !== 'stopped')
    .toSorted((a, b) => TASK_ORDER[a.status] - TASK_ORDER[b.status])
  const finished = tasks
    .filter((task) => task.status === 'completed' || task.status === 'stopped')
    .toSorted((a, b) => TASK_ORDER[a.status] - TASK_ORDER[b.status])
  const renderTasks = (items: AgentRunTask[]) => (
    <SubagentRunTaskList
      tasks={items}
      sessionId={sessionId}
      activeAgent={activeAgent}
      activeModelLabel={activeModelLabel}
      contextWindow={contextWindow}
      onOpenFlow={onOpenFlow}
    />
  )

  if (current.length === 0) {
    const visibleFinished = showAllFinished ? finished : finished.slice(0, PREVIEW_ROW_LIMIT)
    return (
      <>
        {renderTasks(visibleFinished)}
        {finished.length > PREVIEW_ROW_LIMIT && (
          <ShowAllToggle
            expanded={showAllFinished}
            total={finished.length}
            onToggle={() => setShowAllFinished((prev) => !prev)}
          />
        )}
      </>
    )
  }

  return (
    <>
      {renderTasks(current)}
      {finished.length > 0 && (
        <div className="mt-1.5">
          <button
            type="button"
            aria-expanded={showFinished}
            onClick={() => setShowFinished((prev) => !prev)}
            className="flex w-full items-center justify-between rounded-md px-1 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:outline-none">
            <span>{t('agent.right_pane.info.finished_tasks')}</span>
            <span className="tabular-nums">{finished.length}</span>
          </button>
          {showFinished && <div className="mt-1">{renderTasks(finished)}</div>}
        </div>
      )}
    </>
  )
}

function normalizeSingleLineCommand(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function getPreviewPlanTasks(tasks: AgentStatusTask[], limit: number): AgentStatusTask[] {
  if (tasks.length <= limit) return tasks
  const anchorIndex = tasks.findIndex((task) => task.status === 'in_progress')
  const fallbackIndex =
    anchorIndex >= 0 ? anchorIndex : tasks.findIndex((task) => task.status === 'error' || task.status === 'pending')
  if (fallbackIndex < 0 || fallbackIndex < limit) return tasks.slice(0, limit)
  const start = Math.min(Math.max(0, fallbackIndex - 1), tasks.length - limit)
  return tasks.slice(start, start + limit)
}

function RunTaskList({
  tasks,
  sessionId,
  variant = 'default',
  onOpenFlow
}: {
  tasks: AgentRunTask[]
  sessionId?: string
  variant?: 'default' | 'shell'
  onOpenFlow?: (input: AgentToolFlowOpenInput) => void
}) {
  return (
    <div className="space-y-0.5">
      {tasks.map((task) => {
        const subagent = isSubagentRunTask(task)
        const shell = variant === 'shell'
        const compactRow = subagent || shell
        const toolCallId = onOpenFlow && subagent ? task.toolUseId : undefined
        const primaryLabel = task.status === 'in_progress' && task.activeText ? task.activeText : task.title
        const displayLabel = shell ? normalizeSingleLineCommand(primaryLabel) : primaryLabel
        const subtitle = [
          task.subagentType ?? task.workflowName ?? (compactRow ? undefined : task.taskType),
          formatRunTaskUsage(task.usage)
        ]
          .filter(Boolean)
          .join(' · ')
        const summary = task.summary !== primaryLabel ? task.summary : undefined
        const details = compactRow ? (
          <div className="max-w-64 space-y-1 wrap-break-word">
            <div className={cn(shell && 'line-clamp-6 font-mono text-[11px] whitespace-pre-wrap')}>{primaryLabel}</div>
            {summary && <div>{summary}</div>}
            {subtitle && <div>{subtitle}</div>}
          </div>
        ) : undefined
        const content = (
          <>
            <TaskStatusIcon compact status={task.status} />
            <div className="min-w-0 flex-1">
              <div
                title={compactRow ? undefined : primaryLabel}
                className={cn(
                  'text-xs leading-5',
                  task.status === 'error' && 'text-error',
                  shell && 'font-mono',
                  compactRow ? 'truncate' : 'line-clamp-2 wrap-break-word'
                )}>
                <StreamText
                  live={task.status === 'in_progress' && !!task.activeText}
                  source={displayLabel}
                  settings={sourceCode}
                />
              </div>
              {!compactRow && summary && (
                <div className="mt-0.5 line-clamp-2 text-xs leading-4 wrap-break-word text-muted-foreground">
                  {summary}
                </div>
              )}
              {!compactRow && subtitle && (
                <div className="mt-0.5 truncate text-[11px] leading-4 text-muted-foreground">{subtitle}</div>
              )}
            </div>
          </>
        )

        return (
          <div key={task.id} className="flex items-start gap-1.5 rounded-md py-0.5">
            <Tooltip asChild content={details}>
              {toolCallId ? (
                <Button
                  variant="ghost"
                  type="button"
                  className="-m-1 flex h-auto min-w-0 flex-1 items-start justify-start gap-1.5 rounded-md p-1 text-left font-normal whitespace-normal text-inherit transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                  onClick={() =>
                    onOpenFlow?.({
                      toolCallId,
                      title: task.title,
                      flowKind: 'subagent',
                      ...(task.subagentType ? { role: task.subagentType } : {})
                    })
                  }>
                  {content}
                </Button>
              ) : (
                <div
                  tabIndex={compactRow ? 0 : undefined}
                  className="flex min-w-0 flex-1 items-start gap-1.5 rounded-sm focus-visible:outline-ring">
                  {content}
                </div>
              )}
            </Tooltip>
            {task.status === 'in_progress' && task.canStop !== false && (
              <RunTaskStopButton sessionId={sessionId} taskId={task.id} />
            )}
          </div>
        )
      })}
    </div>
  )
}

function WorkflowRunTaskList({ tasks, sessionId }: { tasks: AgentRunTask[]; sessionId?: string }) {
  const { t } = useTranslation()

  return (
    <div className="space-y-0.5">
      {tasks.map((task) => {
        const activity = task.status === 'in_progress' ? task.activeText : undefined
        const usage = formatRunTaskUsage(task.usage, (count) => t('agent.right_pane.status.tool_uses', { count }))
        const metadata = [task.lastToolName, usage].filter(Boolean).join(' · ')

        return (
          <div key={task.id} className="flex min-w-0 items-start gap-1.5 rounded-md py-0.5">
            <TaskStatusIcon compact status={task.status} />
            <div className="min-w-0 flex-1">
              <OverflowTitle title={task.workflowName ?? task.title}>
                <div className="truncate text-xs leading-5">{task.workflowName ?? task.title}</div>
              </OverflowTitle>
              {task.summary && task.summary !== task.workflowName && task.summary !== task.title ? (
                <div className="line-clamp-2 text-[11px] leading-4 wrap-break-word text-muted-foreground">
                  {task.summary}
                </div>
              ) : null}
              {activity && activity !== task.title && activity !== task.summary ? (
                <div className="line-clamp-2 text-[11px] leading-4 wrap-break-word text-muted-foreground">
                  {activity}
                </div>
              ) : null}
              {metadata ? <div className="truncate text-[11px] text-muted-foreground">{metadata}</div> : null}
            </div>
            {task.status === 'in_progress' && task.canStop !== false && (
              <RunTaskStopButton sessionId={sessionId} taskId={task.id} />
            )}
          </div>
        )
      })}
    </div>
  )
}

function formatRunTaskUsage(
  usage: AgentRunTask['usage'],
  formatToolUses?: (count: number) => string
): string | undefined {
  if (!usage) return undefined
  const parts: string[] = []
  if (typeof usage.totalTokens === 'number') {
    parts.push(usage.totalTokens >= 1000 ? `${(usage.totalTokens / 1000).toFixed(1)}k` : String(usage.totalTokens))
  }
  if (typeof usage.toolUses === 'number' && formatToolUses) parts.push(formatToolUses(usage.toolUses))
  if (typeof usage.durationMs === 'number') parts.push(`${Math.round(usage.durationMs / 1000)}s`)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

export function TaskStatusIcon({
  status,
  subtleCompleted = false,
  compact,
  dense
}: {
  compact?: boolean
  dense?: boolean
  status: AgentStatusTask['status'] | AgentRunTask['status']
  subtleCompleted?: boolean
}) {
  const { t } = useTranslation()
  const label = {
    pending: t('message.tools.pending'),
    in_progress: t('message.tools.status.running'),
    completed: t('common.completed'),
    error: t('message.tools.status.error'),
    stopped: t('message.tools.cancelled')
  }[status]
  let icon: ReactNode

  switch (status) {
    case 'completed':
      icon = <CheckCircle className="size-3.5" />
      break
    case 'in_progress':
      icon = <CircleDot className="size-3.5" />
      break
    case 'error':
      icon = compact || dense ? <TriangleAlert className="size-3.5 text-error" /> : <Circle className="size-3.5" />
      break
    case 'stopped':
      icon = <CircleStop className="size-3.5" />
      break
    case 'pending':
    default:
      icon = <Circle className="size-3.5" />
  }

  return (
    <span
      role="img"
      aria-label={label}
      className={cn(
        'flex shrink-0 items-center justify-center',
        dense || subtleCompleted ? 'size-4' : 'size-5',
        compact && !dense && 'w-3.5',
        {
          completed: subtleCompleted ? 'text-muted-foreground' : 'text-success',
          in_progress: 'text-info',
          error: 'text-error',
          pending: 'text-muted-foreground',
          stopped: 'text-muted-foreground'
        }[status]
      )}>
      {icon}
    </span>
  )
}

function ShowAllToggle({ expanded, total, onToggle }: { expanded: boolean; total?: number; onToggle: () => void }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onToggle}
      className="mt-1 px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:underline focus-visible:outline-none">
      {expanded
        ? t('agent.right_pane.overview.show_less')
        : total != null
          ? `${t('agent.right_pane.overview.show_all')} (${total})`
          : t('agent.right_pane.overview.show_all')}
    </button>
  )
}

export function AgentPlanTaskList({
  tasks,
  activeTaskId,
  dimCompleted = true
}: {
  tasks: AgentStatusTask[]
  activeTaskId?: string
  dimCompleted?: boolean
}) {
  return (
    <ol className="space-y-0.5">
      {tasks.map((task) => {
        const displayStatus = task.id === activeTaskId ? 'in_progress' : task.status
        const label = displayStatus === 'in_progress' && task.activeText ? task.activeText : task.title
        return (
          <li
            key={task.id}
            className={cn(
              'flex min-w-0 items-start gap-1.5 rounded-md px-1.5 py-1.5',
              displayStatus === 'in_progress' && 'bg-accent/50'
            )}>
            <TaskStatusIcon dense status={displayStatus} />
            <span
              title={label}
              className={cn(
                'line-clamp-2 min-w-0 flex-1 text-xs leading-4 wrap-break-word text-pretty',
                displayStatus === 'error'
                  ? 'text-error'
                  : displayStatus === 'in_progress'
                    ? 'font-medium text-foreground'
                    : dimCompleted && displayStatus === 'completed'
                      ? 'text-muted-foreground'
                      : 'text-foreground'
              )}>
              {label}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

function PlanProgressSection({ status }: { status: AgentRightPaneStatus }) {
  const { t } = useTranslation()
  const [showAll, setShowAll] = useState(false)
  const hasError = status.tasks.some((task) => task.status === 'error')
  const allCompleted = status.totalTaskCount > 0 && status.completedTaskCount === status.totalTaskCount
  const visibleTasks = showAll ? status.tasks : getPreviewPlanTasks(status.tasks, PREVIEW_ROW_LIMIT)
  const hasMore = status.tasks.length > PREVIEW_ROW_LIMIT

  return (
    <OverviewSection
      id="plan"
      autoExpand={status.isTaskPlanActive}
      warning={hasError}
      icon={<ListChecks />}
      title={t('agent.right_pane.info.plan')}
      badge={t('agent.right_pane.status.task_count', {
        completed: status.completedTaskCount,
        total: status.totalTaskCount
      })}>
      <div className="-mx-1.5">
        <AgentPlanTaskList tasks={visibleTasks} dimCompleted={!allCompleted} />
      </div>
      {hasMore && (
        <ShowAllToggle expanded={showAll} total={status.tasks.length} onToggle={() => setShowAll((prev) => !prev)} />
      )}
    </OverviewSection>
  )
}

function ArtifactsSection({
  artifacts,
  onOpenArtifact
}: {
  artifacts: AgentRightPaneStatus['artifacts']
  onOpenArtifact: (path: string) => void
}) {
  const { t } = useTranslation()
  const [showAll, setShowAll] = useState(false)
  const visibleArtifacts = showAll ? artifacts : artifacts.slice(0, PREVIEW_ROW_LIMIT)

  return (
    <OverviewSection
      id="artifacts"
      icon={<Package />}
      title={t('agent.right_pane.info.artifacts')}
      count={artifacts.length}>
      <ul className="space-y-0.5">
        {visibleArtifacts.map((artifact) => (
          <li key={`${artifact.toolCallId}-${artifact.path}`}>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 w-full min-w-0 justify-start gap-1.5 px-0 text-xs font-normal"
              title={artifact.path}
              onClick={() => onOpenArtifact(artifact.path)}>
              <FileIcon path={artifact.path} className="size-3.5 shrink-0" />
              <span className="truncate">{artifact.name}</span>
            </Button>
          </li>
        ))}
      </ul>
      {artifacts.length > PREVIEW_ROW_LIMIT && (
        <ShowAllToggle expanded={showAll} total={artifacts.length} onToggle={() => setShowAll((prev) => !prev)} />
      )}
    </OverviewSection>
  )
}

function OverviewRow({ children }: { children: ReactNode }) {
  return (
    <div>
      {/* Optional sections can render null or leave an empty plugin slot. */}
      <SettingDivider
        className={cn(settingsFlatDividerClassName, 'mx-3 my-0.5 w-auto only:hidden has-[+:empty]:hidden')}
      />
      {children}
    </div>
  )
}

export function AgentSessionDetailsSections({
  status,
  sessionId,
  workspacePath,
  workspaceName,
  environmentName,
  workspaceType,
  navigation = [],
  subscription,
  onOpenFlow,
  onOpenArtifact,
  contextUsage,
  desktopControls = [],
  pendingDesktopControls,
  stopDesktopControl,
  mcpConnectors,
  mcpSummary,
  mcpHasActiveActivity = false,
  mcpBusyId,
  scheduledTasks = [],
  onOpenScheduledTask,
  mcpWatches = [],
  onRespondMcpTask,
  onCancelMcpTask,
  onDismissMcpTask,
  onPauseMcpWatch,
  onResumeMcpWatch,
  onDeleteMcpWatch,
  delegations = [],
  activeAgent,
  activeModelLabel,
  contextWindow,
  configuredSubagentCount = 0,
  onConfigureSubagents,
  onOpenDelegation,
  onCancelDelegation
}: {
  contextUsage?: ReactNode
  desktopControls?: ComputerUseControl[]
  pendingDesktopControls?: ReadonlySet<string>
  stopDesktopControl?: (control: ComputerUseControl) => Promise<void>
  mcpConnectors?: SessionMcpConnectorGroup[]
  mcpSummary?: string
  mcpHasActiveActivity?: boolean
  mcpBusyId?: string | null
  scheduledTasks?: readonly TaskConversation[]
  onOpenScheduledTask?: (taskId: string) => void
  mcpWatches?: readonly McpEventSubscriptionSummary[]
  onRespondMcpTask?: (taskId: string) => void
  onCancelMcpTask?: (taskId: string) => void
  onDismissMcpTask?: (taskId: string) => void
  onPauseMcpWatch?: (subscriptionId: string) => void
  onResumeMcpWatch?: (subscriptionId: string) => void
  onDeleteMcpWatch?: (subscriptionId: string) => void
  status: AgentRightPaneStatus
  sessionId?: string
  workspacePath?: string
  workspaceName?: string
  environmentName?: string
  workspaceType?: AgentWorkspaceType
  navigation?: (AgentDetailsSectionConfig & { label: string; icon: ReactNode; content: ReactNode })[]
  subscription?: ReactNode
  onOpenFlow?: (input: AgentToolFlowOpenInput) => void
  onOpenArtifact?: (path: string) => void
  delegations?: readonly AgentDelegationListItem[]
  activeAgent?: AgentEntity | null
  activeModelLabel?: string
  contextWindow?: number | null
  configuredSubagentCount?: number
  onConfigureSubagents?: () => void
  onOpenDelegation?: (item: AgentDelegationListItem) => void
  onCancelDelegation?: (item: AgentDelegationListItem) => Promise<void> | void
}) {
  const { t } = useTranslation()
  const workflows = status.runTasks.filter(isLocalWorkflowRunTask)
  const shells = status.runTasks.filter((task) => !isLocalWorkflowRunTask(task) && isShellRunTask(task))
  const subagents = status.runTasks.filter(
    (task) => !isLocalWorkflowRunTask(task) && !isShellRunTask(task) && isSubagentRunTask(task)
  )
  const others = status.runTasks.filter(
    (task) => !isSubagentRunTask(task) && !isLocalWorkflowRunTask(task) && !isShellRunTask(task)
  )
  const workspaceLabel =
    workspaceType === 'system' ? t('agent.session.workspace_selector.no_project') : workspaceName || workspacePath
  const activeDesktopRows = desktopControls.filter((row) => row.appId)
  const [preferences, persistSections] = usePreference('agent.details.sections')
  const automationWarning = getAutomationsIndicator(scheduledTasks, mcpWatches) === 'warning'
  const plugins = useAgentOverviewSlots((title, body, count, icon, id) => (
    <OverviewSection id={id} title={title} count={count} icon={icon}>
      {body}
    </OverviewSection>
  ))
  const defaults = getDefaultValue('agent.details.sections')
  const labels: Record<string, { label: string; icon: ReactNode }> = {
    subscription: { label: t('agent.right_pane.info.subscription_quota'), icon: <ChartPie /> },
    workspace: { label: t('code.adv.permission_modes.workspace'), icon: <FolderOpen className="size-4" /> },
    desktop_control: { label: t('agent.right_pane.info.desktop_control.title'), icon: <Monitor className="size-4" /> },
    mcp_servers: { label: t('agent.right_pane.info.mcp_servers'), icon: <Plug className="size-4" /> },
    automations: { label: t('agent.right_pane.info.automations'), icon: <Zap className="size-4" /> },
    plan: { label: t('agent.right_pane.info.plan'), icon: <ListChecks className="size-4" /> },
    subagents: { label: t('agent.right_pane.info.subagents'), icon: <Bot className="size-4" /> },
    workflows: { label: t('agent.right_pane.info.workflows'), icon: <Workflow className="size-4" /> },
    shells: { label: t('agent.right_pane.info.shell_tasks'), icon: <Terminal className="size-4" /> },
    other: { label: t('agent.right_pane.info.other_tasks'), icon: <ListChecks className="size-4" /> },
    artifacts: { label: t('agent.right_pane.info.artifacts'), icon: <Package className="size-4" /> },
    context: { label: t('agent.right_pane.info.context'), icon: <Gauge className="size-4" /> }
  }
  const content: Record<string, ReactNode> = {
    workspace: (workspaceLabel || environmentName) && (
      <div className="flex min-w-0 flex-col gap-0.5 px-3 py-1">
        {workspaceLabel && (
          <div className="flex min-w-0 items-center gap-2">
            <Tooltip asChild content={workspaceLabel}>
              <span
                tabIndex={0}
                className="-ms-2 flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-2 focus-visible:bg-accent">
                <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                <span className="min-w-0 truncate text-xs font-normal text-muted-foreground">{workspaceLabel}</span>
              </span>
            </Tooltip>
            {workspacePath && (
              <OpenTargetButton
                targetPath={workspacePath}
                pathKind="directory"
                className="h-7 shrink-0"
                menuAction="select"
                primaryShortcut={<CommandShortcut command="agent.workspace.open" />}
                menuContentProps={{ className: 'w-70 max-w-[calc(100vw_-_24px)]', alignOffset: -16 }}
              />
            )}
          </div>
        )}
        {environmentName && (
          <Tooltip asChild content={workspacePath || environmentName}>
            <span
              tabIndex={0}
              className="-ms-2 flex h-7 min-w-0 items-center gap-2 rounded-md px-2 focus-visible:bg-accent">
              <Copy className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
              <span className="min-w-0 truncate text-xs font-normal text-muted-foreground">{environmentName}</span>
            </span>
          </Tooltip>
        )}
      </div>
    ),
    desktop_control:
      activeDesktopRows.length > 0 ? (
        <OverviewSection
          id="desktop_control"
          autoExpand
          icon={<Monitor />}
          title={t('agent.right_pane.info.desktop_control.title')}
          count={activeDesktopRows.length}>
          <div className="space-y-0.5">
            {activeDesktopRows.map((row) => {
              const statusLabels = {
                opening: t('agent.right_pane.info.desktop_control.opening'),
                active: t('agent.right_pane.info.desktop_control.active'),
                stopping: t('agent.right_pane.info.desktop_control.stopping'),
                stopped: t('agent.right_pane.info.desktop_control.stopped'),
                unconfirmed: t('agent.right_pane.info.desktop_control.unconfirmed')
              }
              const name = row.appName ?? row.appId
              const stopLabel = t('agent.right_pane.info.desktop_control.stop')
              return (
                <div
                  key={JSON.stringify([row.ownerId, row.appId])}
                  className="flex min-w-0 items-center gap-1.5 py-0.5 text-xs">
                  <ComputerUseAppIcon app={{ name: name ?? row.label, identity: row.appIdentity }} />
                  <OverflowTitle title={name}>
                    <span className="min-w-0 flex-1 truncate">{name}</span>
                  </OverflowTitle>
                  <span className="text-muted-foreground">{statusLabels[row.status]}</span>
                  {(row.status === 'opening' || row.status === 'active') && (
                    <Tooltip content={stopLabel}>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={stopLabel}
                        className="size-6 shrink-0"
                        disabled={pendingDesktopControls?.has(JSON.stringify([row.ownerId, row.appId]))}
                        onClick={() =>
                          void stopDesktopControl?.(row).catch(() =>
                            toast.error(t('agent.right_pane.info.desktop_control.stop_failed'))
                          )
                        }>
                        <CircleStop size={14} />
                      </Button>
                    </Tooltip>
                  )}
                </div>
              )
            })}
          </div>
        </OverviewSection>
      ) : null,
    mcp_servers:
      mcpConnectors && mcpConnectors.length > 0 ? (
        <OverviewSection
          id="mcp_servers"
          autoExpand={mcpHasActiveActivity}
          warning={mcpConnectors.some((c) =>
            c.tasks.some((task) => task.status === 'input_required' || task.status === 'failed')
          )}
          title={t('agent.right_pane.info.mcp_servers')}
          icon={<Plug className="size-4" />}
          badge={mcpSummary ?? String(mcpConnectors.length)}>
          <SessionMcpConnectorsList
            connectors={mcpConnectors}
            busyId={mcpBusyId}
            onRespondTask={onRespondMcpTask}
            onCancelTask={onCancelMcpTask}
            onDismissTask={onDismissMcpTask}
          />
        </OverviewSection>
      ) : null,
    automations:
      scheduledTasks.length > 0 || mcpWatches.length > 0 ? (
        <OverviewSection
          id="automations"
          autoExpand={automationWarning || scheduledTasks.some(({ run }) => Boolean(run))}
          warning={automationWarning}
          title={t('agent.right_pane.info.automations')}
          icon={<Zap className="size-4" />}
          badge={getAutomationsSummary(scheduledTasks, mcpWatches, t)}>
          <SessionAutomationsList
            scheduledTasks={scheduledTasks}
            watches={mcpWatches}
            busyId={mcpBusyId}
            onOpenTask={onOpenScheduledTask}
            onPauseWatch={onPauseMcpWatch}
            onResumeWatch={onResumeMcpWatch}
            onDeleteWatch={onDeleteMcpWatch}
          />
        </OverviewSection>
      ) : null,
    plan: status.tasks.length > 0 && <PlanProgressSection status={status} />,
    subagents:
      delegations.length > 0 || subagents.length > 0 || onConfigureSubagents ? (
        <OverviewSection
          id="subagents"
          icon={labels.subagents.icon}
          autoExpand={
            delegations.some((d) => !d.terminal) ||
            subagents.some((task) => task.status === 'in_progress' || task.status === 'pending')
          }
          warning={
            delegations.some(
              (d) =>
                (!d.terminal && d.approvals.length > 0) ||
                (d.delivery.error?.code !== 'CANCELLED' &&
                  d.delivery.outcome !== 'interrupted' &&
                  (d.delivery.outcome === 'failed' || d.delivery.status === 'failed'))
            ) || subagents.some((task) => task.status === 'error' || task.status === 'pending')
          }
          title={t('agent.right_pane.info.subagents')}
          count={delegations.length + subagents.length > 0 ? delegations.length + subagents.length : undefined}
          badge={(() => {
            const awaitingUser =
              delegations.filter((d) => !d.terminal && d.approvals.length > 0).length +
              subagents.filter((task) => task.status === 'pending').length
            const reviewing = delegations.filter((d) => !d.terminal && (d.reviewingApprovals?.length ?? 0) > 0).length
            const running =
              delegations.filter((d) => !d.terminal).length +
              subagents.filter((task) => task.status === 'in_progress').length
            if (awaitingUser > 0) return `${awaitingUser} ${t('chat.message.flow.status.awaiting_input')}`
            if (reviewing > 0) return `${reviewing} ${t('agent.delegation.reviewing_permission')}`
            if (running > 0) return `${running} ${t('message.tools.status.running')}`
            if (delegations.length + subagents.length > 0) return undefined
            return configuredSubagentCount > 0
              ? t('agent.right_pane.subagents.configured_count', { count: configuredSubagentCount })
              : t('agent.right_pane.subagents.unconfigured')
          })()}
          action={
            onConfigureSubagents ? (
              <Tooltip content={t('agent.right_pane.subagents.configure')}>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  data-testid="details-configure-subagents"
                  aria-label={t('agent.right_pane.subagents.configure')}
                  onClick={onConfigureSubagents}
                  className="size-6 shrink-0 text-muted-foreground hover:text-foreground">
                  <Settings2 className="size-3.5" />
                </Button>
              </Tooltip>
            ) : undefined
          }>
          {delegations.length > 0 ? (
            <AgentSubagentsList delegations={delegations} onSelect={onOpenDelegation} onCancel={onCancelDelegation} />
          ) : null}
          {subagents.length > 0 ? (
            <SubagentTasksContent
              tasks={subagents}
              sessionId={sessionId}
              activeAgent={activeAgent}
              activeModelLabel={activeModelLabel}
              contextWindow={contextWindow}
              onOpenFlow={onOpenFlow}
            />
          ) : null}
          {delegations.length === 0 && subagents.length === 0 && onConfigureSubagents ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onConfigureSubagents}
              className="h-7 w-full justify-center gap-1.5 text-xs">
              <Settings2 className="size-3.5" />
              {t('agent.right_pane.subagents.configure')}
            </Button>
          ) : null}
        </OverviewSection>
      ) : null,
    workflows: (
      <RunSection
        id="workflows"
        icon={labels.workflows.icon}
        title={t('agent.right_pane.info.workflows')}
        tasks={workflows}
        sessionId={sessionId}
      />
    ),
    shells: (
      <RunSection
        id="shells"
        icon={labels.shells.icon}
        title={t('agent.right_pane.info.shell_tasks')}
        tasks={shells}
        sessionId={sessionId}
        variant="shell"
      />
    ),
    other: (
      <RunSection
        id="other"
        icon={labels.other.icon}
        title={t('agent.right_pane.info.other_tasks')}
        tasks={others}
        sessionId={sessionId}
      />
    ),
    artifacts:
      onOpenArtifact && status.artifacts.length > 0 ? (
        <ArtifactsSection artifacts={status.artifacts} onOpenArtifact={onOpenArtifact} />
      ) : null,
    context: contextUsage
  }
  const hostSections = defaults.map((item) => ({ ...item, ...labels[item.id], content: content[item.id] }))
  const sectionDefaults = [
    ...hostSections.filter((item) => item.id !== 'context'),
    ...plugins,
    ...hostSections.filter((item) => item.id === 'context'),
    ...(subscription ? [{ id: 'subscription', visible: true, ...labels.subscription, content: subscription }] : [])
  ]
  const navItems = resolveOverviewItems(navigation, preferences)
  // The preference service also returns the built-in list for an untouched profile.
  const customized = !sameLayout(preferences, defaults)
  const sections = customized ? resolveOverviewItems(sectionDefaults, preferences) : sectionDefaults
  const saveSections = (next: AgentDetailsSectionConfig[]) => {
    void persistSections(next).catch(() => toast.error(t('common.error')))
  }
  return (
    <>
      <div className="flex h-8 items-center justify-between gap-2 ps-3 pe-2">
        <span className="text-[13px] font-medium text-foreground">{t('agent.right_pane.tabs.details')}</span>
        <AgentDetailsCustomize
          navigation={navItems}
          items={sections}
          onChange={(next) => {
            // Navigation can change size independently of the saved positions in details.
            const nav = next.slice(0, navItems.length)
            const details = next.slice(navItems.length)
            restoreUnavailable(
              nav,
              preferences.filter(({ id }) => id.startsWith('nav:'))
            )
            restoreUnavailable(
              details,
              preferences.filter(({ id }) => !id.startsWith('nav:'))
            )
            saveSections([...nav, ...details])
          }}
          onReset={() => saveSections(defaults)}
          isDefault={!customized}
        />
      </div>
      <nav aria-label={t('agent.right_pane.tabs.details')} className="empty:hidden">
        {navItems.map(({ id, visible, content }) =>
          visible ? (
            <OverviewRow key={id}>
              <div className="px-2">{content}</div>
            </OverviewRow>
          ) : null
        )}
      </nav>
      {sections.map(({ id, visible, content }) =>
        visible && content ? <OverviewRow key={id}>{content}</OverviewRow> : null
      )}
    </>
  )
}

function restoreUnavailable(next: AgentDetailsSectionConfig[], saved: AgentDetailsSectionConfig[]) {
  const known = new Set(next.map((item) => item.id))
  saved.forEach((item, index) => {
    const { id } = item
    if (known.has(id) || !(id.startsWith('plugin:') || id.startsWith('nav:') || id === 'subscription')) return
    next.splice(index, 0, item)
    known.add(id)
  })
}

function sameLayout(a: AgentDetailsSectionConfig[], b: AgentDetailsSectionConfig[]) {
  return (
    a.length === b.length && a.every(({ id, visible }, index) => id === b[index].id && visible === b[index].visible)
  )
}

function resolveOverviewItems<T extends AgentDetailsSectionConfig>(
  defaults: T[],
  preferences: AgentDetailsSectionConfig[]
) {
  const remaining = new Map(defaults.map((item) => [item.id, item]))
  const saved = preferences.flatMap(({ id, visible }) => {
    const item = remaining.get(id)
    if (!item) return []
    remaining.delete(id)
    return [{ ...item, visible }]
  })
  return [...saved, ...remaining.values()]
}

const TASK_ORDER = { in_progress: 0, error: 1, pending: 2, completed: 3, stopped: 4 }

function RunSection({
  id,
  icon,
  title,
  tasks,
  sessionId,
  variant = 'default',
  onOpenFlow
}: {
  id: string
  icon: ReactNode
  title: string
  tasks: AgentRunTask[]
  sessionId?: string
  variant?: 'default' | 'shell'
  onOpenFlow?: (input: AgentToolFlowOpenInput) => void
}) {
  const { t } = useTranslation()
  const [showFinished, setShowFinished] = useState(false)
  const [showAllFinished, setShowAllFinished] = useState(false)
  if (!tasks.length) return null
  const current = tasks
    .filter((task) => task.status !== 'completed' && task.status !== 'stopped')
    .toSorted((a, b) => TASK_ORDER[a.status] - TASK_ORDER[b.status])
  const finished = tasks.filter((task) => task.status === 'completed' || task.status === 'stopped')
  const orderedFinished = variant === 'shell' ? finished.toReversed() : finished
  const labels = {
    in_progress: t('message.tools.status.running'),
    error: t('message.tools.status.failed'),
    pending: t('message.tools.pending')
  }
  const activeSummary = (['in_progress', 'error', 'pending'] as const)
    .flatMap((state) => {
      const count = tasks.filter((task) => task.status === state).length
      return count ? [`${count} ${labels[state]}`] : []
    })
    .join(' · ')
  const renderTasks = (items: AgentRunTask[]) =>
    id === 'workflows' ? (
      <WorkflowRunTaskList tasks={items} sessionId={sessionId} />
    ) : (
      <RunTaskList tasks={items} sessionId={sessionId} variant={variant} onOpenFlow={onOpenFlow} />
    )

  const visibleFinished = showAllFinished ? orderedFinished : orderedFinished.slice(0, PREVIEW_ROW_LIMIT)

  return (
    <OverviewSection
      id={id}
      autoExpand={current.length > 0}
      warning={current.some((task) => task.status === 'error')}
      icon={icon}
      title={title}
      badge={
        activeSummary ||
        (finished.every((task) => task.status === 'completed')
          ? `${finished.length} ${t('agent.tasks.status.completed')}`
          : tasks.length)
      }>
      {current.length > 0 ? (
        <>
          {renderTasks(current)}
          {orderedFinished.length > 0 && (
            <div className="mt-1.5">
              <button
                type="button"
                aria-expanded={showFinished}
                onClick={() => setShowFinished((prev) => !prev)}
                className="flex w-full items-center justify-between rounded-md px-1 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:outline-none">
                <span>{t('agent.right_pane.info.finished_tasks')}</span>
                <span className="tabular-nums">{orderedFinished.length}</span>
              </button>
              {showFinished && <div className="mt-1">{renderTasks(orderedFinished)}</div>}
            </div>
          )}
        </>
      ) : (
        <>
          {renderTasks(visibleFinished)}
          {orderedFinished.length > PREVIEW_ROW_LIMIT && (
            <ShowAllToggle
              expanded={showAllFinished}
              total={orderedFinished.length}
              onToggle={() => setShowAllFinished((prev) => !prev)}
            />
          )}
        </>
      )}
    </OverviewSection>
  )
}
