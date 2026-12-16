import { AlertCircle, CheckCircle2, Loader2, Radio, X, XCircle } from 'lucide-react'
import { createContext, type ReactNode, use, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { McpTaskRespondDialog } from '@renderer/components/mcp/McpTaskRespondDialog'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'
import type { McpTaskDetail, McpTaskSummary } from '@shared/types/mcpTasks'

const logger = loggerService.withContext('SessionMcpConnectors')
const MAX_RETAINED_SETTLED_TASKS = 3

export interface SessionMcpConnectorGroup {
  serverId: string
  serverName: string
  transportType?: string | null
  isActive: boolean
  tasks: McpTaskSummary[]
  watches: McpEventSubscriptionSummary[]
}

export interface SessionMcpActivityContextValue {
  connectors: SessionMcpConnectorGroup[]
  indicator: 'warning' | 'active' | null
  summaryText: string
  hasActiveActivity: boolean
  busyId: string | null
  openRespondTask: (taskId: string) => Promise<void>
  cancelTask: (taskId: string) => Promise<void>
  dismissSettledTask: (taskId: string) => void
  pauseWatch: (subscriptionId: string) => Promise<void>
  resumeWatch: (subscriptionId: string) => Promise<void>
  deleteWatch: (subscriptionId: string) => Promise<void>
}

const SessionMcpActivityContext = createContext<SessionMcpActivityContextValue | null>(null)

export function useOptionalSessionMcpActivity(): SessionMcpActivityContextValue | null {
  return use(SessionMcpActivityContext)
}

function isActiveTaskStatus(status: McpTaskSummary['status']): boolean {
  return status === 'working' || status === 'input_required'
}

function taskStatusLabelKey(status: McpTaskSummary['status']): string {
  switch (status) {
    case 'working':
      return 'settings.mcp.tasks.working'
    case 'input_required':
      return 'settings.mcp.tasks.input_required'
    case 'completed':
      return 'settings.mcp.tasks.completed'
    case 'failed':
      return 'settings.mcp.tasks.failed'
    case 'cancelled':
      return 'settings.mcp.tasks.cancelled'
  }
}

function renderTaskIcon(status: McpTaskSummary['status']) {
  if (status === 'input_required') {
    return <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
  }
  if (status === 'working') {
    return <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary" />
  }
  if (status === 'completed') {
    return <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-success" />
  }
  if (status === 'failed') {
    return <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
  }
  return <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
}

const WATCH_STATUS_LABEL_KEYS: Record<McpEventSubscriptionSummary['status'], string> = {
  active: 'settings.mcp.events.status.active',
  paused: 'settings.mcp.events.status.paused',
  circuit_open: 'settings.mcp.events.status.circuit_open',
  error: 'settings.mcp.events.status.error',
  completed: 'settings.mcp.events.status.completed'
}

/**
 * Provides mounted MCP connectors along with live session tasks (`mcp_task`)
 * and session-scoped event watches (`mcp_event_subscription`) for Session Details.
 */
export function SessionMcpActivityProvider({
  sessionId,
  agentId,
  children
}: {
  sessionId?: string
  agentId?: string
  children: ReactNode
}) {
  const { t } = useTranslation()
  const { agent } = useAgent(agentId ?? null)
  const { mcpServers } = useMcpServers(undefined, { enabled: Boolean(agentId) })
  const [tasks, setTasks] = useState<McpTaskSummary[]>([])
  const [settledTasks, setSettledTasks] = useState<McpTaskSummary[]>([])
  const [watches, setWatches] = useState<McpEventSubscriptionSummary[]>([])
  const [reviewDetail, setReviewDetail] = useState<McpTaskDetail | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setSettledTasks([])
    if (!sessionId || !agentId) {
      setTasks([])
      setWatches([])
      return
    }

    void Promise.resolve(ipcApi.request('mcp.task.list', { sessionId, includeTerminal: false }))
      .then((list) => {
        if (active && Array.isArray(list)) {
          setTasks(list.filter((task) => isActiveTaskStatus(task.status)))
        }
      })
      .catch((error) => logger.warn('Failed to load session MCP tasks', error as Error))

    void Promise.resolve(ipcApi.request('mcp.events.list_subscriptions', { sessionId }))
      .then((list) => {
        if (active && Array.isArray(list)) {
          setWatches(list.filter((sub) => sub.status !== 'completed'))
        }
      })
      .catch((error) => logger.warn('Failed to load session MCP event watches', error as Error))

    return () => {
      active = false
    }
  }, [agentId, sessionId])

  useIpcOn('mcp.task.updated', (task) => {
    if (!sessionId || task.sessionId !== sessionId) return
    if (isActiveTaskStatus(task.status)) {
      setSettledTasks((prev) => prev.filter((item) => item.id !== task.id))
      setTasks((prev) => [task, ...prev.filter((item) => item.id !== task.id)])
      return
    }

    setTasks((prev) => {
      const existed = prev.some((item) => item.id === task.id)
      const nextActive = prev.filter((item) => item.id !== task.id)
      if (existed) {
        setSettledTasks((settled) =>
          [task, ...settled.filter((item) => item.id !== task.id)].slice(0, MAX_RETAINED_SETTLED_TASKS)
        )
      }
      return nextActive
    })
  })

  useIpcOn('mcp.events.subscription_updated', (updated) => {
    if (!sessionId || updated.sessionId !== sessionId) return
    setWatches((prev) => {
      const rest = prev.filter((item) => item.id !== updated.id)
      return updated.status === 'completed' ? rest : [updated, ...rest]
    })
  })

  const runAction = async (id: string, work: () => Promise<unknown>, logContext: string) => {
    setBusyId(id)
    try {
      await work()
    } catch (error) {
      logger.warn(logContext, error as Error)
    } finally {
      setBusyId(null)
    }
  }

  const openRespondTask = async (taskId: string) => {
    setBusyId(taskId)
    try {
      const detail = await ipcApi.request('mcp.task.get', { taskId })
      if (detail && detail.status === 'input_required') setReviewDetail(detail)
    } catch (error) {
      logger.warn('Failed to inspect MCP task details', error as Error)
    } finally {
      setBusyId(null)
    }
  }

  const connectors = useMemo<SessionMcpConnectorGroup[]>(() => {
    const groups = new Map<string, SessionMcpConnectorGroup>()

    const ensureGroup = (
      serverId: string,
      serverName: string,
      transportType?: string | null,
      isActive = true
    ): SessionMcpConnectorGroup => {
      const existing = groups.get(serverId)
      if (existing) return existing
      const created: SessionMcpConnectorGroup = {
        serverId,
        serverName,
        transportType,
        isActive,
        tasks: [],
        watches: []
      }
      groups.set(serverId, created)
      return created
    }

    for (const ref of agent?.mcps ?? []) {
      const server = mcpServers.find((item) => item.id === ref || item.name === ref)
      if (server) {
        ensureGroup(server.id, server.name, server.type, server.isActive)
      } else {
        ensureGroup(ref, ref, null, true)
      }
    }

    const orderedTasks = [
      ...tasks.filter((item) => item.status === 'input_required'),
      ...tasks.filter((item) => item.status === 'working'),
      ...settledTasks
    ]
    for (const task of orderedTasks) {
      const group = ensureGroup(task.serverId, task.serverName)
      group.tasks.push(task)
    }

    for (const watch of watches) {
      const group = ensureGroup(watch.serverId, watch.serverName)
      group.watches.push(watch)
    }

    return [...groups.values()]
  }, [agent?.mcps, mcpServers, settledTasks, tasks, watches])

  const inputRequiredCount = tasks.filter((item) => item.status === 'input_required').length
  const workingCount = tasks.filter((item) => item.status === 'working').length
  const activeWatchCount = watches.filter((item) => item.status === 'active').length
  const errorWatchCount = watches.filter((item) => item.status === 'circuit_open' || item.status === 'error').length

  const indicator: 'warning' | 'active' | null =
    inputRequiredCount > 0 || errorWatchCount > 0
      ? 'warning'
      : workingCount > 0 || activeWatchCount > 0
        ? 'active'
        : null

  const summaryParts: string[] = []
  if (inputRequiredCount > 0) {
    summaryParts.push(t('settings.mcp.tasks.capsule.needs_input', { count: inputRequiredCount }))
  }
  if (workingCount > 0) {
    summaryParts.push(t('settings.mcp.tasks.capsule.working', { count: workingCount }))
  }
  if (activeWatchCount > 0) {
    summaryParts.push(t('settings.mcp.tasks.capsule.watches', { count: activeWatchCount }))
  }
  const summaryText = summaryParts.length > 0 ? summaryParts.join(' · ') : String(connectors.length)
  const hasActiveActivity = workingCount > 0 || inputRequiredCount > 0 || watches.length > 0 || settledTasks.length > 0

  return (
    <SessionMcpActivityContext
      value={{
        connectors,
        indicator,
        summaryText,
        hasActiveActivity,
        busyId,
        openRespondTask,
        cancelTask: (taskId) =>
          runAction(taskId, () => ipcApi.request('mcp.task.cancel', { taskId }), 'Failed to cancel MCP task'),
        dismissSettledTask: (taskId) => setSettledTasks((prev) => prev.filter((item) => item.id !== taskId)),
        pauseWatch: (subscriptionId) =>
          runAction(
            subscriptionId,
            () => ipcApi.request('mcp.events.pause_subscription', { subscriptionId }),
            'Failed to pause session event watch'
          ),
        resumeWatch: (subscriptionId) =>
          runAction(
            subscriptionId,
            () => ipcApi.request('mcp.events.resume_subscription', { subscriptionId }),
            'Failed to resume session event watch'
          ),
        deleteWatch: (subscriptionId) =>
          runAction(
            subscriptionId,
            () => ipcApi.request('mcp.events.delete_subscription', { subscriptionId }),
            'Failed to delete session event watch'
          )
      }}>
      {children}
      {reviewDetail && <McpTaskRespondDialog detail={reviewDetail} onClose={() => setReviewDetail(null)} />}
    </SessionMcpActivityContext>
  )
}

/**
 * Compact connector list rendered inside Session Details, displaying mounted MCP
 * servers along with their nested active tasks and session event watches.
 */
export function SessionMcpConnectorsList({
  connectors,
  busyId,
  onRespondTask,
  onCancelTask,
  onDismissTask,
  onPauseWatch,
  onResumeWatch,
  onDeleteWatch
}: {
  connectors: SessionMcpConnectorGroup[]
  busyId?: string | null
  onRespondTask?: (taskId: string) => void
  onCancelTask?: (taskId: string) => void
  onDismissTask?: (taskId: string) => void
  onPauseWatch?: (subscriptionId: string) => void
  onResumeWatch?: (subscriptionId: string) => void
  onDeleteWatch?: (subscriptionId: string) => void
}) {
  const { t } = useTranslation()

  return (
    <div className="space-y-2">
      {connectors.map((connector) => {
        const hasActivity = connector.tasks.length > 0 || connector.watches.length > 0
        const hasWarning =
          connector.tasks.some((item) => item.status === 'input_required' || item.status === 'failed') ||
          connector.watches.some((item) => item.status === 'circuit_open' || item.status === 'error')
        const dotClass = hasWarning ? 'bg-warning' : connector.isActive ? 'bg-success' : 'bg-muted-foreground'

        return (
          <div key={connector.serverId} className="px-1 py-0.5 text-xs">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', dotClass)} />
                <span className="min-w-0 truncate font-medium text-foreground" title={connector.serverName}>
                  {connector.serverName}
                </span>
              </div>
              {connector.transportType && (
                <span className="shrink-0 text-[11px] text-muted-foreground">{connector.transportType}</span>
              )}
            </div>

            {hasActivity && (
              <div className="mt-1.5 ml-1 space-y-1.5 border-l border-border-subtle pl-2.5">
                {connector.tasks.map((task) => {
                  const activeTask = isActiveTaskStatus(task.status)
                  const subtitle = task.statusMessage?.trim() || t(taskStatusLabelKey(task.status))
                  return (
                    <div key={task.id} className="space-y-1">
                      <div className="flex min-w-0 items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {renderTaskIcon(task.status)}
                          <span className="truncate font-medium text-foreground" title={task.toolName}>
                            {task.toolName}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {task.status === 'input_required' && (
                            <Button
                              type="button"
                              size="sm"
                              variant="default"
                              className="h-5 px-2 text-[11px]"
                              disabled={busyId === task.id}
                              onClick={() => onRespondTask?.(task.id)}>
                              {t('settings.mcp.tasks.respond')}
                            </Button>
                          )}
                          {activeTask ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-5 px-1.5 text-[11px] text-muted-foreground"
                              disabled={busyId === task.id}
                              onClick={() => onCancelTask?.(task.id)}>
                              {t('settings.mcp.tasks.cancel')}
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="size-5 p-0 text-muted-foreground"
                              aria-label={t('settings.mcp.tasks.dismiss')}
                              onClick={() => onDismissTask?.(task.id)}>
                              <X aria-hidden="true" className="size-3" />
                            </Button>
                          )}
                        </div>
                      </div>
                      <p className="truncate pl-5 text-[11px] text-muted-foreground" title={subtitle}>
                        {subtitle}
                      </p>
                    </div>
                  )
                })}

                {connector.watches.map((watch) => {
                  const subtitle = watch.instruction?.trim() || t(WATCH_STATUS_LABEL_KEYS[watch.status])
                  return (
                    <div key={watch.id} className="space-y-1">
                      <div className="flex min-w-0 items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Radio aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                          <span className="truncate font-medium text-foreground" title={watch.eventName}>
                            {watch.eventName}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {watch.status === 'active' ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-5 px-1.5 text-[11px] text-muted-foreground"
                              disabled={busyId === watch.id}
                              onClick={() => onPauseWatch?.(watch.id)}>
                              {t('settings.mcp.events.pause')}
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-5 px-1.5 text-[11px] text-muted-foreground"
                              disabled={busyId === watch.id}
                              onClick={() => onResumeWatch?.(watch.id)}>
                              {t('settings.mcp.events.resume')}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-5 px-1.5 text-[11px] text-muted-foreground"
                            disabled={busyId === watch.id}
                            onClick={() => onDeleteWatch?.(watch.id)}>
                            {t('common.delete')}
                          </Button>
                        </div>
                      </div>
                      <p className="truncate pl-5 text-[11px] text-muted-foreground" title={subtitle}>
                        {subtitle}
                      </p>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
