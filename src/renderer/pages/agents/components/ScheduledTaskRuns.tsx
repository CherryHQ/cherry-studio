import type { TFunction } from 'i18next'
import {
  Bot,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  CircleStop,
  CircleX,
  type LucideIcon
} from 'lucide-react'
import { RovingFocus as RovingFocusGroup } from 'radix-ui/internal'
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tooltip
} from '@cherrystudio/ui'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { TASK_RUN_STATUS_KEYS } from '@renderer/components/ScheduledTask/TaskRunSummaryLine'
import {
  type ScheduledTaskFormat,
  localDay,
  useScheduledTaskFormat
} from '@renderer/components/ScheduledTask/useScheduledTaskFormat'
import { useQuery } from '@renderer/data/hooks/useDataApi'
import { useProviderDisplayName } from '@renderer/hooks/useProvider'
import { getProviderLabelKey } from '@renderer/i18n/label'
import { classifyError, getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'
import { cn } from '@renderer/utils/style'
import type { AgentTaskRunListItem, ScheduledTaskListItem } from '@shared/data/api/schemas/agents'
import {
  AGENT_TASK_RUN_COALESCED_REASON,
  AGENT_TASK_RUN_TIMEOUT_REASON,
  parseAgentTaskTimeoutMinutes
} from '@shared/data/api/schemas/agentTaskRuns'

type RunTone = 'info' | 'warning' | 'success' | 'error' | 'muted'

const TONE_CLASS: Record<RunTone, string> = {
  info: 'text-info',
  warning: 'text-warning',
  success: 'text-success',
  error: 'text-error',
  muted: 'text-foreground-tertiary'
}

function formatDuration(ms: number, t: TFunction): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  return seconds < 60
    ? t('scheduledTasks.duration.seconds', { seconds })
    : t('scheduledTasks.duration.minutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
}

function presentRun(
  run: AgentTaskRunListItem,
  t: TFunction
): { icon: LucideIcon; tone: RunTone; label: string; elapsed?: string } {
  if (run.status === 'running') {
    const minutes = Math.max(1, Math.round((Date.now() - new Date(run.startedAt).getTime()) / 60_000))
    return {
      icon: CircleDot,
      tone: 'info',
      label: t('agent.tasks.runSummary.running'),
      elapsed: t('scheduledTasks.run.elapsed', { minutes })
    }
  }
  if (run.status === 'completed') {
    if (run.report === 'none') return { icon: CircleMinus, tone: 'muted', label: t('scheduledTasks.run.silent') }
    if (run.report === 'undelivered')
      return { icon: CircleCheck, tone: 'warning', label: t('scheduledTasks.run.undelivered') }
    if (run.report === 'relay-failed')
      return { icon: CircleCheck, tone: 'warning', label: t('scheduledTasks.run.relayFailed') }
    return { icon: CircleCheck, tone: 'success', label: t(TASK_RUN_STATUS_KEYS.completed) }
  }
  if (run.status === 'failed' || run.status === 'interrupted')
    return { icon: CircleX, tone: 'error', label: t(TASK_RUN_STATUS_KEYS[run.status]) }
  if (run.status === 'missed') {
    const label =
      run.missedCount && run.missedCount > 1
        ? t('scheduledTasks.run.missedTimes', { count: run.missedCount })
        : t(TASK_RUN_STATUS_KEYS.missed)
    return { icon: CircleDashed, tone: 'muted', label }
  }
  return { icon: CircleStop, tone: 'muted', label: t(TASK_RUN_STATUS_KEYS[run.status]) }
}

function formatTaskTimeoutDetail(run: Pick<AgentTaskRunListItem, 'reasonCode' | 'error'>, t: TFunction): string | null {
  if (run.reasonCode !== AGENT_TASK_RUN_TIMEOUT_REASON) return null
  const minutes = parseAgentTaskTimeoutMinutes(run.error)
  return minutes !== undefined
    ? t('scheduledTasks.run.timeoutReason', { minutes })
    : t('scheduledTasks.run.timeoutReasonGeneric')
}

/** The provider a failed run must sign in to again, when its error names one. */
function runSignInProviderId(run: AgentTaskRunListItem): string | undefined {
  if (run.result != null || !run.error) return undefined
  return getProviderAuthenticationFailure({ name: null, message: run.error, stack: null })?.providerId
}

function presentRunDetail(run: AgentTaskRunListItem, t: TFunction, providerName: string): string | null {
  if (run.status === 'coalesced' || run.reasonCode === AGENT_TASK_RUN_COALESCED_REASON) {
    return t('scheduledTasks.run.coalescedReason')
  }
  const timeoutDetail = formatTaskTimeoutDetail(run, t)
  if (timeoutDetail) return timeoutDetail
  if (run.result != null || !run.error) return run.result ?? null
  // Raw provider bodies stay in the process dialog; the row names the cause in the UI language.
  const error = { name: null, message: run.error, stack: null }
  const classification = classifyError(error)
  if (classification.category === 'unknown') return run.error
  const providerId = runSignInProviderId(run)
  if (!providerId) return t(classification.i18nKey)
  // A custom provider id is not a translation key; fall back to it only when settings have no name.
  const labelKey = getProviderLabelKey(providerId, '')
  return t(classification.i18nKey, { provider: providerName || (labelKey ? t(labelKey) : providerId) })
}

/** Where a run's "View in conversation" leads: its report, or the bound conversation it is working from. */
export function runConversationId(run: AgentTaskRunListItem, task: ScheduledTaskListItem | undefined) {
  if (run.reportSessionId) return run.reportSessionId
  return run.status === 'running' && task?.reuseSession ? task.reuseSessionId : null
}

/** Re-renders every 30 seconds while `active`, for elapsed-minute and relative-day labels. */
export function useMinuteTick(active: boolean) {
  const [, tick] = useReducer((value: number) => value + 1, 0)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(tick, 30_000)
    return () => clearInterval(timer)
  }, [active])
}

function TaskRunRow({
  run,
  task,
  agentLabel,
  showTask,
  focusSequence,
  joinsPrevious,
  joinsNext,
  onViewConversation,
  onViewProcess
}: {
  run: AgentTaskRunListItem
  task?: ScheduledTaskListItem
  agentLabel?: string
  showTask: boolean
  focusSequence?: number
  /** Draws the timeline line to the run above or below in the same day. */
  joinsPrevious: boolean
  joinsNext: boolean
  onViewConversation: (run: AgentTaskRunListItem, conversationId: string) => void
  onViewProcess: (run: AgentTaskRunListItem) => void
}) {
  const { t } = useTranslation()
  const format = useScheduledTaskFormat()
  const running = run.status === 'running'
  useMinuteTick(running)
  const status = presentRun(run, t)
  const Icon = status.icon
  const providerName = useProviderDisplayName(runSignInProviderId(run))
  const detail = presentRunDetail(run, t, providerName)
  const [truncated, setTruncated] = useState(false)
  const detailRef = useCallback(
    (node: HTMLSpanElement | null) => {
      if (!node || !detail) return
      const measure = () => setTruncated(node.scrollHeight > node.clientHeight + 1)
      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(node)
      return () => observer.disconnect()
    },
    [detail]
  )
  const conversationId = runConversationId(run, task)
  const ref = useRef<HTMLDivElement>(null)
  const [flash, setFlash] = useState(focusSequence !== undefined)
  useEffect(() => {
    if (focusSequence === undefined) return
    ref.current?.scrollIntoView({ block: 'center' })
    setFlash(true)
    const timer = setTimeout(() => setFlash(false), 1600)
    return () => clearTimeout(timer)
  }, [focusSequence])

  const open = conversationId
    ? { label: t('scheduledTasks.run.viewConversation'), run: () => onViewConversation(run, conversationId) }
    : run.sessionId
      ? { label: t('scheduledTasks.run.viewProcess'), run: () => onViewProcess(run) }
      : null
  const resultFirst =
    !showTask &&
    !!detail?.trim() &&
    (run.status === 'failed' || (run.status === 'completed' && status.tone !== 'warning'))
  const content = (
    <>
      <span className="w-10 shrink-0 text-[13px] leading-5 text-muted-foreground tabular-nums">
        {format.clock(run.startedAt)}
      </span>
      <span aria-hidden title={status.label} className="flex w-4 shrink-0 flex-col items-center self-stretch">
        <span className={cn('-mt-3.5 mb-1 h-3 w-px', joinsPrevious && 'bg-border')} />
        <Icon className={cn('lucide-custom size-4 shrink-0', TONE_CLASS[status.tone])} />
        <span className={cn('mt-1 -mb-3.5 min-h-0 w-px flex-1', joinsNext && 'bg-border')} />
      </span>
      <span
        className={cn(
          'min-w-0 flex-1',
          showTask &&
            joinsNext &&
            'relative after:absolute after:inset-x-0 after:-bottom-3.5 after:border-b after:border-border-subtle'
        )}>
        <span
          className={cn(
            'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 text-xs leading-5 text-muted-foreground',
            showTask && '@lg:grid-cols-[minmax(0,1fr)_5.5rem]',
            showTask && status.elapsed && '@lg:grid-cols-[minmax(0,1fr)_5.5rem_auto]'
          )}>
          {showTask && (
            <>
              <OverflowTitle title={run.taskName}>
                <span className="col-span-2 truncate text-sm font-medium text-foreground @lg:col-span-1">
                  {run.taskName}
                </span>
              </OverflowTitle>
              {agentLabel && (
                <span className="flex min-w-0 items-center gap-1.5">
                  <Bot aria-hidden className="size-3.5" />
                  <OverflowTitle title={agentLabel}>
                    <span className="truncate">{agentLabel}</span>
                  </OverflowTitle>
                </span>
              )}
            </>
          )}
          <span
            className={
              resultFirst || (showTask && status.tone !== 'warning')
                ? 'sr-only'
                : cn('text-sm font-medium text-foreground', showTask && 'col-span-full')
            }>
            {status.label}
          </span>
          {resultFirst && (
            <span ref={detailRef} className="line-clamp-2 self-start text-[13px] wrap-anywhere text-foreground">
              {detail}
            </span>
          )}
          {status.elapsed && (
            <span className={cn('col-start-2 text-right tabular-nums', showTask && '@lg:col-start-3')}>
              {status.elapsed}
            </span>
          )}
        </span>
        {!resultFirst && detail && (
          <span ref={detailRef} className="mt-1 line-clamp-2 text-[13px] leading-5 wrap-anywhere text-muted-foreground">
            {detail}
          </span>
        )}
      </span>
      {run.unread && (
        <span className="absolute -left-0.5 mt-2 size-1.5 rounded-full bg-primary">
          <span className="sr-only">{t('scheduledTasks.run.unread')}</span>
        </span>
      )}
      {open && <span className="sr-only">{open.label}</span>}
    </>
  )

  const tooltip = truncated ? detail : null
  const rowClass =
    'relative flex items-start gap-2 rounded-lg px-2.5 py-3.5 focus-visible:bg-resource-list-row-hover @lg:gap-4'
  const row = open ? (
    <Button
      variant="ghost"
      className={cn(
        rowClass,
        'h-auto w-full cursor-pointer justify-start text-left font-normal whitespace-normal hover:bg-resource-list-row-hover hover:text-foreground focus-visible:text-foreground'
      )}
      onClick={open.run}>
      {content}
    </Button>
  ) : (
    <div className={rowClass}>{content}</div>
  )

  return (
    <div
      ref={ref}
      className={cn(
        'flex flex-col rounded-lg transition-colors duration-700',
        focusSequence !== undefined && flash && 'bg-primary/10'
      )}>
      {open || tooltip ? (
        <Tooltip
          asChild
          content={tooltip}
          isDisabled={!tooltip}
          placement="bottom-start"
          className="max-h-60 max-w-md overflow-y-auto break-words whitespace-pre-wrap">
          <RovingFocusGroup.Item asChild focusable>
            {row}
          </RovingFocusGroup.Item>
        </Tooltip>
      ) : (
        row
      )}
    </div>
  )
}

function groupRunsByDay(runs: AgentTaskRunListItem[], format: ScheduledTaskFormat) {
  const newestFirst = runs.toSorted((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  return Array.from(
    Map.groupBy(newestFirst, (run) => localDay(run.startedAt).toString()),
    ([date, dayRuns]) => ({ date, ...format.day(dayRuns[0].startedAt), runs: dayRuns })
  )
}

/** Runs grouped by day, newest first. */
export function TaskRunList({
  runs,
  showTask,
  tasks,
  agentLabels,
  focusRunId,
  focusSequence = 0,
  hasMore,
  loading,
  error,
  onRetry,
  onLoadMore,
  onViewConversation,
  onViewProcess
}: {
  runs: AgentTaskRunListItem[]
  showTask: boolean
  tasks: ReadonlyMap<string, ScheduledTaskListItem>
  agentLabels: ReadonlyMap<string, string>
  focusRunId?: string
  focusSequence?: number
  hasMore: boolean
  loading: boolean
  error?: unknown
  onRetry: () => void
  onLoadMore: () => void
  onViewConversation: (run: AgentTaskRunListItem, conversationId: string) => void
  onViewProcess: (run: AgentTaskRunListItem) => void
}) {
  const { t } = useTranslation()
  const format = useScheduledTaskFormat()
  if (error && !runs.length) {
    return (
      <ErrorNotice
        variant="inline"
        className="mx-2.5 my-3 w-auto"
        title={t('agent.tasks.logs.loadError')}
        action={{ label: t('common.retry'), onClick: onRetry }}
        detail={
          <ErrorDetailAction
            error={error}
            message={t('agent.tasks.logs.loadError')}
            source="agent.tasks"
            operation="task.logs.load"
          />
        }
      />
    )
  }
  if (!runs.length) {
    return (
      <p
        className={cn('px-2.5 py-3 text-muted-foreground', showTask || loading ? 'text-sm' : 'text-center text-xs')}
        role="status">
        {t(loading ? 'common.loading' : 'scheduledTasks.recent.empty')}
      </p>
    )
  }
  const days = groupRunsByDay(runs, format)
  // One tab stop for the whole list: arrow keys reach both actions and run details.
  return (
    <div className="flex flex-col gap-1">
      <RovingFocusGroup.Root orientation="vertical" className="@container -mx-2.5 flex flex-col gap-5 outline-none">
        {days.map((day) => (
          <section key={day.date} aria-label={day.label}>
            <h3 className="flex items-center gap-3 px-2.5 pb-2 text-sm font-semibold">
              {day.label}
              {day.shortDate && <span className="text-xs font-normal text-muted-foreground">{day.shortDate}</span>}
              <span className="h-px flex-1 bg-border-subtle" />
            </h3>
            {day.runs.map((run, index) => (
              <TaskRunRow
                key={run.id}
                run={run}
                task={tasks.get(run.scheduleId)}
                agentLabel={agentLabels.get(run.agentId)}
                showTask={showTask}
                focusSequence={run.id === focusRunId ? focusSequence : undefined}
                joinsPrevious={index > 0}
                joinsNext={index < day.runs.length - 1}
                onViewConversation={onViewConversation}
                onViewProcess={onViewProcess}
              />
            ))}
          </section>
        ))}
      </RovingFocusGroup.Root>
      {hasMore && (
        <Button variant="ghost" size="sm" className="self-start" disabled={loading} onClick={onLoadMore}>
          {t('scheduledTasks.recent.more')}
        </Button>
      )}
    </div>
  )
}

/** The status slot at the end of a task row: a run in progress, an unread report, or a failed last run. */
export function TaskRunIndicator({
  task,
  running,
  unread
}: {
  task: ScheduledTaskListItem
  running: boolean
  unread: boolean
}) {
  const { t } = useTranslation()
  const indicator: { icon?: LucideIcon; className: string; label: string } | null =
    running || task.runSummary?.status === 'running' || task.runSummary?.status === 'queued'
      ? { icon: CircleDot, className: TONE_CLASS.info, label: t('agent.tasks.runSummary.running') }
      : unread
        ? { className: 'size-1.5 rounded-full bg-primary', label: t('scheduledTasks.run.unread') }
        : task.runSummary?.status === 'failed'
          ? { icon: CircleX, className: TONE_CLASS.error, label: t('scheduledTasks.indicator.failed') }
          : null
  if (!indicator) return null
  const Icon = indicator.icon
  return (
    <span className="flex size-4 shrink-0 items-center justify-center" role="img" aria-label={indicator.label}>
      {Icon ? (
        <Icon aria-hidden className={cn('size-3.5', indicator.className)} />
      ) : (
        <span aria-hidden className={indicator.className} />
      )}
    </span>
  )
}

/** A run's retained steps, for a failed or running run with no conversation to show them. */
/** Whole days until a time, at least one: retention sweeps once a day, so a due process can linger until then. */
function daysUntil(time: string): number {
  return Math.max(1, Math.ceil((new Date(time).getTime() - Date.now()) / 86_400_000))
}

export function RunProcessDialog({ run, onClose }: { run: AgentTaskRunListItem | null; onClose: () => void }) {
  const { t } = useTranslation()
  const format = useScheduledTaskFormat()
  const running = run?.status === 'running'
  const { data, error, isLoading, refetch } = useQuery('/agent-task-runs/:runId/process', {
    params: { runId: run?.id ?? '' },
    enabled: !!run,
    swrOptions: { keepPreviousData: false, refreshInterval: running ? 3000 : 0 }
  })
  const prevRef = useRef<{ id: string; running: boolean } | null>(null)
  useEffect(() => {
    const prev = prevRef.current
    if (run && prev && prev.id === run.id && prev.running && !running) void refetch()
    prevRef.current = run ? { id: run.id, running } : null
  }, [run, running, refetch])
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const [taskNameElement, setTaskNameElement] = useState<HTMLSpanElement | null>(null)
  const [taskNameTruncated, setTaskNameTruncated] = useState(false)
  const taskName = run?.taskName ?? ''
  useEffect(() => {
    if (!taskNameElement || !taskName) {
      setTaskNameTruncated(false)
      return
    }
    const measure = () => setTaskNameTruncated(taskNameElement.scrollWidth > taskNameElement.clientWidth + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(taskNameElement)
    return () => observer.disconnect()
  }, [taskNameElement, taskName])
  const lines: Array<{ text: string; tone?: 'mono' | 'error' }> = []
  if (data) {
    for (const step of data.steps) {
      if (step.kind === 'text') lines.push({ text: step.text })
      else
        lines.push({
          text: step.input ? `${step.name} ${step.input}` : step.name,
          tone: step.failed ? 'error' : 'mono'
        })
    }
    if (run?.error) lines.push({ text: run.error, tone: 'error' })
  }
  return (
    <Dialog open={!!run} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="lg"
        className="flex max-h-[calc(100dvh-2rem)] flex-col"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          closeButtonRef.current?.focus()
        }}>
        <DialogHeader>
          <DialogTitle className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            {t('scheduledTasks.process.title')}
            {run && (
              <>
                {' '}
                <Tooltip
                  asChild
                  content={run.taskName}
                  isDisabled={!taskNameTruncated}
                  placement="bottom-start"
                  className="max-h-60 max-w-md overflow-y-auto wrap-anywhere">
                  <span
                    ref={setTaskNameElement}
                    tabIndex={taskNameTruncated ? 0 : undefined}
                    className="min-w-0 truncate rounded-sm font-normal text-muted-foreground">
                    {run.taskName}
                  </span>
                </Tooltip>{' '}
                <span className="text-sm font-normal text-foreground-tertiary tabular-nums">
                  {format.runWhen(run.startedAt)}
                  {!running && run.durationMs != null && ` · ${formatDuration(run.durationMs, t)}`}
                </span>
              </>
            )}
          </DialogTitle>
          <DialogDescription>
            {t('scheduledTasks.process.retention')}
            {data?.clearsAt && (
              <span className="ms-1">{t('scheduledTasks.process.clearsIn', { count: daysUntil(data.clearsAt) })}</span>
            )}
          </DialogDescription>
        </DialogHeader>
        {data ? (
          <ol className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-contain rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs leading-5 select-text">
            {lines.map((line, index) => (
              <li
                key={index}
                className={cn(
                  'min-w-0 shrink-0 wrap-anywhere whitespace-pre-wrap',
                  line.tone === 'mono' && 'font-mono',
                  line.tone === 'error' && 'font-mono text-error'
                )}>
                {line.text}
              </li>
            ))}
          </ol>
        ) : (
          <p className="py-6 text-center text-sm text-muted-foreground" role={error ? 'alert' : 'status'}>
            {error || (!isLoading && !data) ? t('scheduledTasks.process.unavailable') : t('common.loading')}
          </p>
        )}
        <DialogFooter>
          <Button ref={closeButtonRef} variant="outline" onClick={onClose}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
