import {
  Bot,
  Check,
  CheckCircle,
  Circle,
  CircleStop,
  FolderOpen,
  Gauge,
  ListChecks,
  Loader2,
  Monitor,
  Package,
  Plug,
  Settings2,
  Terminal,
  Workflow,
  Zap
} from 'lucide-react'
import { createContext, Fragment, type ReactNode, use, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from '@cherrystudio/ui'
import { Button, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { renderAgentEntityIcon } from '@renderer/components/chat/resourceList/base'
import { CommandShortcut } from '@renderer/components/command'
import { ComputerUseAppIcon } from '@renderer/components/ComputerUseAppIcon'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { OpenTargetButton } from '@renderer/components/OpenTarget'
import { AgentSessionDetailsSlots } from '@renderer/components/plugins/AgentSessionDetailsSlots'
import { technical, StreamText } from '@renderer/components/StreamText'
import { usePreference } from '@renderer/data/hooks/usePreference'
import type { TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { AgentDelegationListItem } from '@shared/ai/agentSessionDelivery'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentDetailsSectionConfig } from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import type { ComputerUseControl } from '@shared/ipc/schemas/computerUse'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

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
import { getAutomationsSummary, hasActiveAutomations, SessionAutomationsList } from './SessionAutomationsSection'
import { type SessionMcpConnectorGroup, SessionMcpConnectorsList } from './SessionMcpConnectorsSection'

const logger = loggerService.withContext('AgentSessionDetails')
const PREVIEW_ROW_LIMIT = 4

interface RunTaskStops {
  pending: ReadonlySet<string>
  stop: (sessionId: string, taskId: string) => Promise<void>
}

const RunTaskStopsContext = createContext<RunTaskStops | null>(null)

export function AgentRunTaskStopsProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const pendingRef = useRef(new Set<string>())
  const [pending, setPending] = useState<ReadonlySet<string>>(pendingRef.current)

  const stop = async (sessionId: string, taskId: string) => {
    const key = JSON.stringify([sessionId, taskId])
    if (pendingRef.current.has(key)) return
    pendingRef.current.add(key)
    setPending(new Set(pendingRef.current))
    let accepted = false
    try {
      accepted = await ipcApi.request('ai.agent.session.stop_background_task', { sessionId, taskId })
    } catch (error) {
      logger.warn('Failed to stop background task', { sessionId, taskId, error })
    }
    if (!accepted) {
      pendingRef.current.delete(key)
      setPending(new Set(pendingRef.current))
      toast.error(t('agent.right_pane.status.stop_run_task_failed'))
    }
  }

  return <RunTaskStopsContext value={{ pending, stop }}>{children}</RunTaskStopsContext>
}

function RunTaskStopButton({
  sessionId,
  taskId,
  className
}: {
  sessionId?: string
  taskId: string
  className?: string
}) {
  const { t } = useTranslation()
  const stops = use(RunTaskStopsContext)
  if (!sessionId || !stops) return null
  const label = t('agent.right_pane.status.stop_run_task')

  return (
    <Tooltip content={label}>
      <Button
        size="icon-sm"
        variant="ghost"
        disabled={stops.pending.has(JSON.stringify([sessionId, taskId]))}
        aria-label={label}
        className={cn('-mt-0.5 shrink-0 text-muted-foreground', className)}
        onClick={() => void stops.stop(sessionId, taskId)}>
        <CircleStop size={14} />
      </Button>
    </Tooltip>
  )
}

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
                settings={technical}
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
            {toolCallId ? (
              <button
                type="button"
                title={tooltipText}
                onClick={() => onOpenFlow?.({ toolCallId, title: task.title })}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm px-1 py-1 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring">
                {rowContent}
              </button>
            ) : (
              <div title={tooltipText} className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1 py-1">
                {rowContent}
              </div>
            )}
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
        const toolCallId = onOpenFlow && isSubagentRunTask(task) ? task.toolUseId : undefined
        const primaryLabel = task.status === 'in_progress' && task.activeText ? task.activeText : task.title
        const subtitle = [task.subagentType ?? task.workflowName ?? task.taskType, formatRunTaskUsage(task.usage)]
          .filter(Boolean)
          .join(' · ')
        const leadingIcon =
          variant === 'shell' && (task.status === 'completed' || task.status === 'pending') ? (
            <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
              <Terminal className="size-3.5" strokeWidth={1.5} />
            </span>
          ) : (
            <TaskStatusIcon status={task.status} />
          )
        const content = (
          <>
            {leadingIcon}
            <div className="min-w-0 flex-1">
              {/* Rows persisted before summaries were kept out of titles can carry prose here — clamp it. */}
              <div title={primaryLabel} className="line-clamp-2 text-xs leading-5 wrap-break-word text-foreground">
                <StreamText
                  live={task.status === 'in_progress' && !!task.activeText}
                  source={primaryLabel}
                  settings={technical}
                />
              </div>
              {task.summary && task.summary !== primaryLabel && (
                <div className="mt-0.5 line-clamp-2 text-xs leading-4 wrap-break-word text-muted-foreground">
                  {task.summary}
                </div>
              )}
              {subtitle && (
                <div className="mt-0.5 truncate text-[11px] leading-4 text-muted-foreground">{subtitle}</div>
              )}
            </div>
          </>
        )

        return (
          <div key={task.id} className="flex items-start gap-2 rounded-md px-1 py-1">
            {toolCallId ? (
              <Button
                variant="ghost"
                type="button"
                className="-m-1 flex h-auto min-w-0 flex-1 items-start justify-start gap-2 rounded-md p-1 text-left font-normal whitespace-normal transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                onClick={() => onOpenFlow?.({ toolCallId, title: task.title })}>
                {content}
              </Button>
            ) : (
              content
            )}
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
          <div key={task.id} className="flex min-w-0 items-start gap-2 rounded-md px-1 py-1">
            <TaskStatusIcon status={task.status} />
            <div className="min-w-0 flex-1">
              <div title={task.workflowName ?? task.title} className="truncate text-xs leading-5 text-foreground">
                {task.workflowName ?? task.title}
              </div>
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
  subtleCompleted = false
}: {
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
      icon = <Loader2 className="size-3.5 animate-spin" />
      break
    case 'error':
      icon = <Circle className="size-3.5" />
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
        subtleCompleted ? 'size-4' : 'size-5',
        {
          completed: subtleCompleted ? 'text-muted-foreground/75' : 'text-success',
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

function OverviewSection({
  title,
  count,
  badge,
  action,
  children
}: {
  title: string
  count?: ReactNode
  badge?: ReactNode
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={title} className="border-t border-border-subtle px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">{title}</span>
        {count !== undefined && count !== null && (
          <span className="text-xs text-foreground-tertiary tabular-nums">{count}</span>
        )}
        {badge && <span className="ms-auto text-[11px] text-muted-foreground tabular-nums">{badge}</span>}
        {action && <div className={badge ? '' : 'ms-auto'}>{action}</div>}
      </div>
      {children}
    </section>
  )
}

function ShowAllToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onToggle}
      className="mt-1 px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:underline focus-visible:outline-none">
      {t(expanded ? 'agent.right_pane.overview.show_less' : 'agent.right_pane.overview.show_all')}
    </button>
  )
}

function PlanProgressSection({ status }: { status: AgentRightPaneStatus }) {
  const { t } = useTranslation()
  const [showAll, setShowAll] = useState(false)
  const hasInProgress = status.tasks.some((task) => task.status === 'in_progress')
  const allCompleted = status.totalTaskCount > 0 && status.completedTaskCount === status.totalTaskCount
  const visibleTasks = showAll ? status.tasks : status.tasks.slice(0, PREVIEW_ROW_LIMIT)
  const hasMore = status.tasks.length > PREVIEW_ROW_LIMIT

  return (
    <OverviewSection title={t('agent.right_pane.info.plan')} count={status.totalTaskCount}>
      <div className="space-y-2 rounded-lg border border-border-subtle bg-background-subtle/50 p-2.5">
        <div className="flex items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border-subtle bg-background">
            {allCompleted ? (
              <Check className="size-3.5 text-success" />
            ) : hasInProgress ? (
              <Loader2 className="size-3.5 animate-spin text-info" />
            ) : (
              <Circle className="size-3.5 text-muted-foreground" />
            )}
          </span>
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {allCompleted
              ? t('common.completed')
              : hasInProgress
                ? t('agent.right_pane.overview.in_progress')
                : t('agent.right_pane.overview.pending')}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {t('agent.right_pane.status.task_count', {
              completed: status.completedTaskCount,
              total: status.totalTaskCount
            })}
          </span>
        </div>
        <ol className="space-y-1">
          {visibleTasks.map((task) => (
            <li key={task.id} className="flex items-start gap-2 text-xs leading-5">
              <TaskStatusIcon status={task.status} />
              <span className="min-w-0 flex-1 wrap-break-word text-foreground">
                {task.status === 'in_progress' && task.activeText ? task.activeText : task.title}
              </span>
            </li>
          ))}
        </ol>
        {hasMore && <ShowAllToggle expanded={showAll} onToggle={() => setShowAll((prev) => !prev)} />}
      </div>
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
    <OverviewSection title={t('agent.right_pane.info.artifacts')} count={artifacts.length}>
      <ul className="space-y-0.5">
        {visibleArtifacts.map((artifact) => (
          <li key={`${artifact.toolCallId}-${artifact.path}`}>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-full min-w-0 justify-start px-1.5 text-xs font-normal"
              title={artifact.path}
              onClick={() => onOpenArtifact(artifact.path)}>
              <FileIcon path={artifact.path} className="size-4 shrink-0" />
              <span className="truncate">{artifact.name}</span>
            </Button>
          </li>
        ))}
      </ul>
      {artifacts.length > PREVIEW_ROW_LIMIT && (
        <ShowAllToggle expanded={showAll} onToggle={() => setShowAll((prev) => !prev)} />
      )}
    </OverviewSection>
  )
}

export function AgentSessionDetailsSections({
  status,
  sessionId,
  workspacePath,
  workspaceName,
  workspaceType,
  quickNav,
  headerActions,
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
  workspaceType?: AgentWorkspaceType
  quickNav?: ReactNode
  headerActions?: ReactNode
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
  const automationsActive = hasActiveAutomations(scheduledTasks, mcpWatches)
  const [openSections, setOpenSections] = useState<string[]>(() => {
    const initial: string[] = []
    if (mcpHasActiveActivity) initial.push('mcp_servers')
    if (automationsActive) initial.push('automations')
    return initial
  })
  const [autoOpenedMcp, setAutoOpenedMcp] = useState(mcpHasActiveActivity)
  if (mcpHasActiveActivity && !autoOpenedMcp) {
    setAutoOpenedMcp(true)
    setOpenSections((prev) => (prev.includes('mcp_servers') ? prev : [...prev, 'mcp_servers']))
  }
  const [autoOpenedAutomations, setAutoOpenedAutomations] = useState(automationsActive)
  if (automationsActive && !autoOpenedAutomations) {
    setAutoOpenedAutomations(true)
    setOpenSections((prev) => (prev.includes('automations') ? prev : [...prev, 'automations']))
  }
  const defaults = getDefaultValue('agent.details.sections')
  const knownIds = new Set(defaults.map(({ id }) => id))
  const seen = new Set<string>()
  const sections = [...preferences, ...defaults].filter(({ id }) => {
    if (!knownIds.has(id) || seen.has(id)) return false
    seen.add(id)
    return true
  })
  const saveSections = (next: AgentDetailsSectionConfig[]) => {
    void persistSections(next).catch(() => toast.error(t('common.error')))
  }
  const labels: Record<string, { label: string; icon: ReactNode }> = {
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
    workspace: workspaceLabel && (
      <div className="flex min-w-0 items-center gap-2 border-t border-border-subtle px-3 py-2">
        <Tooltip asChild content={workspacePath || workspaceLabel}>
          <span
            tabIndex={0}
            className="-ml-2 flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-2 focus-visible:bg-accent">
            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
            <span
              className={cn(
                'min-w-0 truncate text-xs font-medium',
                workspaceType === 'system' || !workspacePath ? 'text-muted-foreground' : 'text-foreground'
              )}>
              {workspaceLabel}
            </span>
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
    ),
    desktop_control:
      activeDesktopRows.length > 0 ? (
        <OverviewSection title={t('agent.right_pane.info.desktop_control.title')} count={activeDesktopRows.length}>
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
                  className="flex min-w-0 items-center gap-2 px-1 py-1.5 text-xs">
                  <ComputerUseAppIcon app={{ name: name ?? row.label, identity: row.appIdentity }} />
                  <span title={name} className="min-w-0 flex-1 truncate">
                    {name}
                  </span>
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
        <Accordion type="multiple" value={openSections} onValueChange={setOpenSections}>
          <DetailsSection
            id="mcp_servers"
            title={t('agent.right_pane.info.mcp_servers')}
            icon={<Plug className="size-4" />}
            summary={mcpSummary ?? String(mcpConnectors.length)}>
            <SessionMcpConnectorsList
              connectors={mcpConnectors}
              busyId={mcpBusyId}
              onRespondTask={onRespondMcpTask}
              onCancelTask={onCancelMcpTask}
              onDismissTask={onDismissMcpTask}
            />
          </DetailsSection>
        </Accordion>
      ) : null,
    automations:
      scheduledTasks.length > 0 || mcpWatches.length > 0 ? (
        <Accordion type="multiple" value={openSections} onValueChange={setOpenSections}>
          <DetailsSection
            id="automations"
            title={t('agent.right_pane.info.automations')}
            icon={<Zap className="size-4" />}
            summary={getAutomationsSummary(scheduledTasks, mcpWatches, t)}>
            <SessionAutomationsList
              scheduledTasks={scheduledTasks}
              watches={mcpWatches}
              busyId={mcpBusyId}
              onOpenTask={onOpenScheduledTask}
              onPauseWatch={onPauseMcpWatch}
              onResumeWatch={onResumeMcpWatch}
              onDeleteWatch={onDeleteMcpWatch}
            />
          </DetailsSection>
        </Accordion>
      ) : null,
    plan: status.tasks.length > 0 && <PlanProgressSection status={status} />,
    subagents:
      delegations.length > 0 || subagents.length > 0 || onConfigureSubagents ? (
        <OverviewSection
          title={t('agent.right_pane.info.subagents')}
          count={delegations.length + subagents.length > 0 ? delegations.length + subagents.length : undefined}
          badge={(() => {
            const awaitingUser = delegations.filter((d) => !d.terminal && d.approvals.length > 0).length
            const reviewing = delegations.filter((d) => !d.terminal && (d.reviewingApprovals?.length ?? 0) > 0).length
            const running = delegations.filter((d) => !d.terminal).length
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
            <SubagentRunTaskList
              tasks={subagents.toSorted((a, b) => TASK_ORDER[a.status] - TASK_ORDER[b.status])}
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
      ) : (
        <RunSection
          id="subagents"
          title={t('agent.right_pane.info.subagents')}
          tasks={subagents}
          sessionId={sessionId}
          onOpenFlow={onOpenFlow}
        />
      ),
    workflows: (
      <RunSection id="workflows" title={t('agent.right_pane.info.workflows')} tasks={workflows} sessionId={sessionId} />
    ),
    shells: (
      <RunSection
        id="shells"
        title={t('agent.right_pane.info.shell_tasks')}
        tasks={shells}
        sessionId={sessionId}
        variant="shell"
      />
    ),
    other: (
      <RunSection id="other" title={t('agent.right_pane.info.other_tasks')} tasks={others} sessionId={sessionId} />
    ),
    artifacts:
      onOpenArtifact && status.artifacts.length > 0 ? (
        <ArtifactsSection artifacts={status.artifacts} onOpenArtifact={onOpenArtifact} />
      ) : null,
    context: contextUsage && <div className="border-t border-border-subtle px-3 py-2">{contextUsage}</div>
  }

  const visibleSections = sections.filter(({ visible }) => visible)
  const workspaceIndex = visibleSections.findIndex(({ id }) => id === 'workspace')

  return (
    <>
      <div className="flex items-center justify-between gap-2 ps-3 pe-2 pt-2.5 pb-1.5">
        <span className="text-xs font-medium text-muted-foreground">{t('agent.right_pane.tabs.details')}</span>
        <AgentDetailsCustomize
          items={sections.map((section) => ({ ...section, ...labels[section.id] }))}
          onChange={saveSections}
          onReset={() => saveSections(defaults)}
          isDefault={
            sections.length === defaults.length &&
            sections.every(
              (section, index) => section.id === defaults[index].id && section.visible === defaults[index].visible
            )
          }
        />
      </div>
      {quickNav}
      {workspaceIndex < 0 && (
        <>
          {headerActions && (
            <div className="flex flex-wrap items-center gap-1.5 border-t border-border-subtle px-3 py-2 empty:hidden">
              {headerActions}
            </div>
          )}
          <AgentSessionDetailsSlots />
        </>
      )}
      {visibleSections.map(({ id }, index) => (
        <Fragment key={id}>
          {content[id]}
          {index === workspaceIndex && (
            <>
              {headerActions && (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-border-subtle px-3 py-2 empty:hidden">
                  {headerActions}
                </div>
              )}
              <AgentSessionDetailsSlots />
            </>
          )}
        </Fragment>
      ))}
    </>
  )
}

const TASK_ORDER = { in_progress: 0, error: 1, pending: 2, completed: 3, stopped: 4 }

function RunSection({
  id,
  title,
  tasks,
  sessionId,
  variant = 'default',
  onOpenFlow
}: {
  id: string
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
  const labels = {
    in_progress: t('message.tools.status.running'),
    error: t('message.tools.status.error'),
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

  const visibleFinished = showAllFinished ? finished : finished.slice(0, PREVIEW_ROW_LIMIT)

  return (
    <OverviewSection title={title} count={tasks.length} badge={activeSummary || undefined}>
      {current.length > 0 ? (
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
      ) : (
        <>
          {renderTasks(visibleFinished)}
          {finished.length > PREVIEW_ROW_LIMIT && (
            <ShowAllToggle expanded={showAllFinished} onToggle={() => setShowAllFinished((prev) => !prev)} />
          )}
        </>
      )}
    </OverviewSection>
  )
}

function DetailsSection({
  id,
  title,
  icon,
  summary,
  subtitle,
  action,
  children
}: {
  id: string
  title: string
  icon: ReactNode
  summary: ReactNode
  subtitle?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <AccordionItem value={id} className="mx-3 border-border-subtle last:border-0">
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <AccordionTrigger className="min-h-9 w-full cursor-pointer gap-2 py-2 text-xs font-medium [&>svg]:size-3.5 [&>svg]:-rotate-90 [&[data-state=open]>svg]:rotate-0">
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-2 text-muted-foreground [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:stroke-[1.5]">
                {icon}
                <span className="min-w-0 flex-1 truncate" title={title}>
                  {title}
                </span>
                <span className="shrink-0 text-end text-xs font-normal tabular-nums">{summary}</span>
              </span>
              {subtitle && (
                <span title={subtitle} className="mt-1 block truncate ps-5.5 text-muted-foreground">
                  {subtitle}
                </span>
              )}
            </span>
          </AccordionTrigger>
        </div>
        {action}
      </div>
      <AccordionContent className="pt-1 pb-2">{children}</AccordionContent>
    </AccordionItem>
  )
}
