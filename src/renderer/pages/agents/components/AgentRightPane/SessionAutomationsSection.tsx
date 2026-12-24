import type { TFunction } from 'i18next'
import { AlarmClock, Clock3, LoaderCircle, Pause, Radio } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import {
  type ScheduledTaskFormat,
  useScheduledTaskFormat
} from '@renderer/components/ScheduledTask/useScheduledTaskFormat'
import { isTaskRunQueued, isTaskRunRunning, type TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import { cn } from '@renderer/utils/style'
import {
  MCP_EVENTS_CIRCUIT_BREAKER_LIMIT,
  type McpEventSubscriptionReasonCode,
  type McpEventSubscriptionSummary
} from '@shared/types/mcpEvents'

import { useMinuteTick } from '../ScheduledTaskRuns'
import { WATCH_STATUS_LABEL_KEYS } from './SessionMcpConnectorsSection'

export function getAutomationsIndicator(
  scheduledTasks: readonly TaskConversation[],
  watches: readonly McpEventSubscriptionSummary[]
): 'warning' | 'active' | null {
  const hasWarning =
    watches.some((watch) => watch.status === 'circuit_open' || watch.status === 'error') ||
    scheduledTasks.some(({ task }) => task.status === 'missed')
  if (hasWarning) return 'warning'
  const hasActive = watches.some((watch) => watch.status === 'active') || scheduledTasks.some(({ run }) => Boolean(run))
  return hasActive ? 'active' : null
}

export function getAutomationsSummary(
  scheduledTasks: readonly TaskConversation[],
  watches: readonly McpEventSubscriptionSummary[],
  t: TFunction
): string {
  const runningCount = scheduledTasks.filter(({ run }) => isTaskRunRunning(run)).length
  const queuedCount = scheduledTasks.filter(({ run }) => isTaskRunQueued(run)).length
  const activeWatchCount = watches.filter((watch) => watch.status === 'active').length
  const parts: string[] = []
  if (runningCount > 0) parts.push(t('settings.mcp.tasks.capsule.working', { count: runningCount }))
  if (queuedCount > 0) parts.push(t('scheduledTasks.conversation.queuedCount', { count: queuedCount }))
  if (activeWatchCount > 0) parts.push(t('settings.mcp.tasks.capsule.watches', { count: activeWatchCount }))
  return parts.length > 0 ? parts.join(' · ') : String(scheduledTasks.length + watches.length)
}

function scheduledTaskSubtitle(
  { task, run }: TaskConversation,
  t: TFunction,
  format: ScheduledTaskFormat
): string | null {
  if (isTaskRunQueued(run)) return t('scheduledTasks.conversation.queued')
  if (isTaskRunRunning(run)) {
    const minutes = Math.max(1, Math.round((Date.now() - new Date(run.startedAt).getTime()) / 60_000))
    return `${t('agent.tasks.runSummary.running')} ${t('scheduledTasks.run.elapsed', { minutes })}`
  }
  if (task.status === 'paused') return t('agent.tasks.status.paused')
  if (task.status === 'missed') return t('scheduledTasks.missedTime')
  if (task.status === 'completed') return t('scheduledTasks.conversation.ended')
  return task.nextRun ? `${t('scheduledTasks.detail.nextRun')} ${format.runWhen(task.nextRun)}` : null
}

function renderScheduledTaskIcon({ task, run }: TaskConversation) {
  if (isTaskRunRunning(run))
    return <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 text-info motion-safe:animate-spin" />
  if (isTaskRunQueued(run)) return <Clock3 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
  if (task.status === 'missed') return <Pause aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
  if (task.status === 'paused') return <Pause aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
  return <AlarmClock aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
}

const WATCH_REASON_LABEL_KEYS: Record<McpEventSubscriptionReasonCode, string> = {
  kill_switch: 'settings.mcp.events.reason.kill_switch',
  server_changed: 'settings.mcp.events.reason.server_changed',
  circuit_breaker: 'settings.mcp.events.reason.circuit_breaker'
}

function resolveWatchErrorReason(watch: McpEventSubscriptionSummary, t: TFunction): string | undefined {
  if (watch.status !== 'paused' && watch.status !== 'circuit_open' && watch.status !== 'error') return undefined
  if (!watch.lastErrorCode) return watch.lastError?.trim() || undefined
  return t(WATCH_REASON_LABEL_KEYS[watch.lastErrorCode], { limit: MCP_EVENTS_CIRCUIT_BREAKER_LIMIT })
}

function renderWatchIcon(watch: McpEventSubscriptionSummary, errorReason: string | undefined) {
  if (watch.status === 'active') return <Radio aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
  if (watch.status === 'error') return <Pause aria-hidden="true" className="size-3.5 shrink-0 text-error" />
  if (watch.status === 'circuit_open' || (watch.status === 'paused' && errorReason)) {
    return <Pause aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
  }
  return <Pause aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
}

/**
 * Compact automations list rendered inside Session Details, displaying bound
 * scheduled tasks alongside MCP event watches for the current session/agent.
 */
export function SessionAutomationsList({
  scheduledTasks = [],
  watches = [],
  busyId,
  onOpenTask,
  onPauseWatch,
  onResumeWatch,
  onDeleteWatch
}: {
  scheduledTasks?: readonly TaskConversation[]
  watches?: readonly McpEventSubscriptionSummary[]
  busyId?: string | null
  onOpenTask?: (taskId: string) => void
  onPauseWatch?: (subscriptionId: string) => void
  onResumeWatch?: (subscriptionId: string) => void
  onDeleteWatch?: (subscriptionId: string) => void
}) {
  const { t } = useTranslation()
  const format = useScheduledTaskFormat()
  useMinuteTick(scheduledTasks.some(({ task, run }) => Boolean(task.nextRun) || isTaskRunRunning(run)))

  return (
    <div className="space-y-2">
      {scheduledTasks.map((binding) => {
        const subtitle = scheduledTaskSubtitle(binding, t, format)
        return (
          <div key={binding.task.id} className="space-y-1 py-0.5 text-xs">
            <div className="flex min-w-0 items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {renderScheduledTaskIcon(binding)}
                <OverflowTitle title={binding.task.name}>
                  <span className="truncate font-normal">{binding.task.name}</span>
                </OverflowTitle>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-5 shrink-0 px-1.5 text-[11px] text-muted-foreground"
                onClick={() => onOpenTask?.(binding.task.id)}>
                {t('scheduledTasks.conversation.manage')}
              </Button>
            </div>
            {subtitle && (
              <OverflowTitle title={subtitle}>
                <p
                  className={cn(
                    'truncate pl-5 text-[11px]',
                    binding.task.status === 'missed' ? 'text-warning' : 'text-muted-foreground'
                  )}>
                  {subtitle}
                </p>
              </OverflowTitle>
            )}
          </div>
        )
      })}

      {watches.map((watch) => {
        const errorReason = resolveWatchErrorReason(watch, t)
        const detail =
          (watch.status === 'active' && watch.instruction?.trim()) || t(WATCH_STATUS_LABEL_KEYS[watch.status])
        const subtitle = [watch.serverName, detail].filter(Boolean).join(' · ')
        return (
          <div key={watch.id} className="space-y-1 py-0.5 text-xs">
            <div className="flex min-w-0 items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {renderWatchIcon(watch, errorReason)}
                <OverflowTitle title={watch.eventName}>
                  <span className="truncate font-normal">{watch.eventName}</span>
                </OverflowTitle>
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
            <div className="flex min-w-0 items-center gap-1.5 pl-5">
              {watch.scope === 'agent' && (
                <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] leading-none text-muted-foreground">
                  {t('settings.mcp.events.detail.scope_agent')}
                </span>
              )}
              <OverflowTitle title={subtitle}>
                <p className="min-w-0 truncate text-[11px] text-muted-foreground">{subtitle}</p>
              </OverflowTitle>
            </div>
            {errorReason && (
              <OverflowTitle title={errorReason}>
                <p
                  className={cn(
                    'line-clamp-2 break-words pl-5 text-[11px] leading-snug',
                    watch.status === 'error' ? 'text-error' : 'text-warning'
                  )}>
                  {errorReason}
                </p>
              </OverflowTitle>
            )}
          </div>
        )
      })}
    </div>
  )
}
