import type { TFunction } from 'i18next'
import { ChartPie, RefreshCw } from 'lucide-react'
import type PQueue from 'p-queue'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Progress, Tooltip } from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { OutputFor } from '@shared/ipc/types'

import { OverviewSection } from './OverviewSection'

type SubscriptionUsage = OutputFor<'ai.local_agents.subscription_usage'>
type SubscriptionWindow = Extract<SubscriptionUsage, { status: 'available' }>['windows'][number]

const LOW_QUOTA_THRESHOLD = 0.1
const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY

function getRemainingColorClass(remaining: number): string {
  if (remaining <= LOW_QUOTA_THRESHOLD) return 'text-error'
  if (remaining <= 0.25) return 'text-warning'
  return 'text-foreground'
}

function getProgressBarClass(remaining: number): string {
  if (remaining <= LOW_QUOTA_THRESHOLD) return '[&::-webkit-progress-value]:bg-error [&::-moz-progress-bar]:bg-error'
  if (remaining <= 0.25) return '[&::-webkit-progress-value]:bg-warning [&::-moz-progress-bar]:bg-warning'
  return '[&::-webkit-progress-value]:bg-info [&::-moz-progress-bar]:bg-info'
}

function sortWindowsByDuration(windows: readonly SubscriptionWindow[]): SubscriptionWindow[] {
  return windows.toSorted(
    (a, b) => (a.durationMinutes ?? Number.POSITIVE_INFINITY) - (b.durationMinutes ?? Number.POSITIVE_INFINITY)
  )
}

function formatResetCountdown(resetsAt: number, now: number, language: string | undefined, t: TFunction): string {
  const diffMs = resetsAt - now
  if (diffMs <= 0) return t('agent.right_pane.overview.quota_resetting_soon')

  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000))
  const days = Math.floor(totalMinutes / MINUTES_PER_DAY)
  const hours = Math.floor((totalMinutes % MINUTES_PER_DAY) / MINUTES_PER_HOUR)
  const minutes = totalMinutes % MINUTES_PER_HOUR

  const formatUnit = (unit: 'day' | 'hour' | 'minute', value: number) =>
    new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'narrow' }).format(value)

  const parts: string[] = []
  if (days > 0) {
    parts.push(formatUnit('day', days))
    if (hours > 0) parts.push(formatUnit('hour', hours))
  } else if (hours > 0) {
    parts.push(formatUnit('hour', hours))
    if (minutes > 0) parts.push(formatUnit('minute', minutes))
  } else {
    parts.push(formatUnit('minute', minutes))
  }

  const duration = new Intl.ListFormat(language, { style: 'narrow', type: 'unit' }).format(parts)
  return t('agent.right_pane.overview.quota_resets_in', { duration })
}

function QuotaTooltipContent({
  title,
  remainingLabel,
  resetsAt,
  now,
  language,
  resetTimeFormatter,
  t
}: {
  title: string
  remainingLabel: string
  resetsAt?: number
  now: number
  language: string | undefined
  resetTimeFormatter: Intl.DateTimeFormat
  t: TFunction
}) {
  return (
    <div className="space-y-0.5 text-xs">
      <div className="font-medium">
        {title} · {remainingLabel}
      </div>
      {resetsAt !== undefined && (
        <div className="tabular-nums">
          {formatResetCountdown(resetsAt, now, language, t)} · {resetTimeFormatter.format(resetsAt)}
        </div>
      )}
    </div>
  )
}

export function AgentSubscriptionUsage({
  agentId,
  sessionId,
  cacheKey,
  instanceName,
  queue
}: {
  agentId: string
  sessionId?: string
  cacheKey?: string
  instanceName?: string
  queue?: PQueue
}) {
  const { t, i18n } = useTranslation()
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const lastSessionIdRef = useRef(sessionId)
  const [refreshing, setRefreshing] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [openTooltipId, setOpenTooltipId] = useState<string | null>(null)
  const manualRefreshingRef = useRef(false)

  const refreshNow = useCallback(() => setNow(Date.now()), [])

  const handleTooltipOpenChange = useCallback((id: string, open: boolean) => {
    if (open) {
      setNow(Date.now())
      setOpenTooltipId(id)
      return
    }
    setOpenTooltipId((current) => (current === id ? null : current))
  }, [])

  useEffect(() => {
    if (!openTooltipId) return
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [openTooltipId])

  const { data, error, isValidating, mutate } = useSWR<SubscriptionUsage>(
    ['local-agent/subscription-usage', agentId, cacheKey ?? ''],
    () => {
      const read = () =>
        ipcApi.request('ai.local_agents.subscription_usage', {
          agentId,
          ...(sessionIdRef.current && { sessionId: sessionIdRef.current })
        })
      return queue ? queue.add(read, { throwOnTimeout: true }) : read()
    },
    {
      revalidateOnMount: true,
      revalidateOnFocus: !refreshing,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
      dedupingInterval: 0
    }
  )

  // Revalidate when switching sessions that share the same agent route without remounting.
  useEffect(() => {
    if (lastSessionIdRef.current === sessionId) return
    lastSessionIdRef.current = sessionId
    void mutate()
  }, [mutate, sessionId])

  useIpcOn('ai.local_agents.subscription_usage_updated', (payload) => {
    if (payload.agentId !== agentId) return
    if (payload.usage.status === 'unsupported') {
      void mutate(payload.usage, { revalidate: false })
      return
    }
    // Revalidate the visible session's own route instead of overwriting with another session's payload.
    if (isValidating || manualRefreshingRef.current) return
    void mutate()
  })

  const handleRefresh = useCallback(() => {
    if (manualRefreshingRef.current) return
    manualRefreshingRef.current = true
    setRefreshing(true)
    void mutate(
      async () => {
        try {
          return await ipcApi.request('ai.local_agents.subscription_usage', {
            agentId,
            ...(sessionIdRef.current && { sessionId: sessionIdRef.current }),
            force: true
          })
        } catch {
          return { status: 'unavailable' as const }
        }
      },
      { revalidate: false, throwOnError: false }
    ).finally(() => {
      manualRefreshingRef.current = false
      setRefreshing(false)
    })
  }, [agentId, mutate])

  const usage: SubscriptionUsage | undefined = data ?? (error ? { status: 'unavailable' } : undefined)
  if (!usage || usage.status === 'unsupported') return null

  const percent = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 0 })
  const hours = new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'unit', unit: 'hour', unitDisplay: 'long' })
  const minutes = new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'unit', unit: 'minute', unitDisplay: 'long' })
  const resetTime = new Intl.DateTimeFormat(i18n.resolvedLanguage, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
  const refreshLabel = t('common.refresh')

  const groups =
    usage.status === 'available' ? Array.from(Map.groupBy(usage.windows, (window) => window.groupLabel)) : []
  const count =
    usage.status === 'available'
      ? groups.reduce((sum, [group, windows]) => sum + (group ? 1 : windows.length), 0)
      : undefined

  const unavailable = usage.status === 'unavailable'
  const balances = usage.status === 'available' ? (usage.balances?.length ?? 0) : 0
  if (usage.status === 'available' && !usage.windows.length && !balances) return null
  const summary =
    usage.status === 'available' && usage.windows.length === 1 && !balances
      ? t('settings.subscription.remaining', {
          percent: percent.format(100 * Math.max(0, 1 - usage.windows[0].usedRatio))
        })
      : (count ?? 0) + balances || undefined

  const formatCompactPeriod = (durationMinutes: number | undefined, label: string) => {
    if (durationMinutes === MINUTES_PER_WEEK) return t('agent.right_pane.overview.quota_weekly')
    if (durationMinutes && durationMinutes % MINUTES_PER_HOUR === 0) return `${durationMinutes / MINUTES_PER_HOUR}h`
    if (durationMinutes) return `${durationMinutes}m`
    return label
  }

  const formatFullPeriod = (durationMinutes: number | undefined, label: string) => {
    if (durationMinutes === MINUTES_PER_WEEK) return t('settings.subscription.limit_weekly')
    if (durationMinutes && durationMinutes % MINUTES_PER_HOUR === 0) {
      return hours.format(durationMinutes / MINUTES_PER_HOUR)
    }
    if (durationMinutes) return minutes.format(durationMinutes)
    return label
  }

  const renderQuotaChip = ({ window, group }: { window: SubscriptionWindow; group?: string }) => {
    const { id, label, usedRatio, resetsAt, durationMinutes } = window
    const remaining = Math.max(0, 1 - usedRatio)
    const remainingPct = `${percent.format(100 * remaining)}%`
    const remainingLabel = t('settings.subscription.remaining', {
      percent: percent.format(100 * remaining)
    })
    const compactPeriod = group ? formatCompactPeriod(durationMinutes, label) : undefined
    const fullPeriod = formatFullPeriod(durationMinutes, label)
    const tooltipTitle = group ? `${group} · ${fullPeriod}` : fullPeriod
    const progressLabel = group ? `${group} · ${fullPeriod}` : label

    return (
      <Tooltip
        key={id}
        asChild
        content={
          <QuotaTooltipContent
            title={tooltipTitle}
            remainingLabel={remainingLabel}
            resetsAt={resetsAt}
            now={now}
            language={i18n.resolvedLanguage}
            resetTimeFormatter={resetTime}
            t={t}
          />
        }
        onOpenChange={(open) => handleTooltipOpenChange(id, open)}>
        <div
          tabIndex={0}
          onPointerEnter={refreshNow}
          onFocus={refreshNow}
          className={cn(
            'cursor-default rounded-sm',
            group ? 'w-16 px-1 py-1' : 'flex w-20.5 flex-row-reverse items-center gap-1.5',
            // The full muted overlay leaves too little contrast for the error text on a popover.
            group && (remaining <= LOW_QUOTA_THRESHOLD ? 'hover:bg-muted/40' : 'hover:bg-muted')
          )}>
          <div className={cn('flex items-baseline justify-between gap-1 text-[11px] leading-none', group && 'mb-1')}>
            {compactPeriod && <span className="truncate text-muted-foreground">{compactPeriod}</span>}
            <span
              className={cn(
                'shrink-0 font-normal tabular-nums',
                !compactPeriod && 'ms-auto',
                getRemainingColorClass(remaining)
              )}>
              {remainingPct}
            </span>
          </div>
          <Progress
            aria-label={progressLabel}
            aria-valuetext={remainingLabel}
            className={cn(
              'h-[3px] w-full bg-foreground/10 [&::-webkit-progress-bar]:bg-foreground/10',
              getProgressBarClass(remaining)
            )}
            max={1}
            value={remaining}
          />
        </div>
      </Tooltip>
    )
  }

  return (
    <OverviewSection
      title={
        instanceName && usage.status === 'available' && usage.accountEmail
          ? `${instanceName} · ${usage.accountEmail}`
          : (instanceName ?? t('agent.right_pane.info.subscription_quota'))
      }
      icon={<ChartPie />}
      id="subscription"
      autoExpand={!!instanceName || unavailable}
      warning={unavailable}
      collapsedSummary={summary}
      badge={unavailable ? t('common.error') : count && count > 1 ? count : undefined}
      action={
        <Tooltip content={refreshLabel}>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={refreshLabel}
            className="size-6 text-muted-foreground"
            disabled={refreshing}
            onClick={handleRefresh}>
            <RefreshCw className={cn('size-3.5', refreshing && 'motion-safe:animate-spin')} strokeWidth={1.5} />
          </Button>
        </Tooltip>
      }>
      {unavailable ? (
        <div className="flex min-h-6 items-center justify-between gap-2 text-xs text-muted-foreground">
          <span role="status">{t('settings.subscription.load_failed')}</span>
          <Button size="sm" variant="ghost" className="h-6 px-1 text-xs" disabled={refreshing} onClick={handleRefresh}>
            {t('common.retry')}
          </Button>
        </div>
      ) : usage.status === 'available' ? (
        <div className="space-y-2">
          {groups.map(([group, windows]) => {
            const sortedWindows = sortWindowsByDuration(windows)
            if (!group) {
              return (
                <ul key="" className="space-y-0.5">
                  {sortedWindows.map((window) => (
                    <li key={window.id} className="flex min-h-6 items-center justify-between gap-2 text-xs">
                      <OverflowTitle title={window.label}>
                        <span className="min-w-0 flex-1 truncate font-normal">{window.label}</span>
                      </OverflowTitle>
                      <div className="flex shrink-0 items-center">{renderQuotaChip({ window })}</div>
                    </li>
                  ))}
                </ul>
              )
            }

            return (
              <div key={group} className="flex items-center justify-between gap-2 py-0.5">
                <OverflowTitle title={group}>
                  <h4 className="min-w-0 flex-1 truncate text-xs font-normal">{group}</h4>
                </OverflowTitle>
                <div className="flex max-w-34 shrink-0 flex-wrap items-center justify-end gap-1.5">
                  {sortedWindows.map((window) => renderQuotaChip({ window, group }))}
                </div>
              </div>
            )
          })}
          {!!usage.balances?.length && (
            <ul className="space-y-0.5 pt-0.5">
              {usage.balances.map(({ id, label, amount, currency }) => (
                <li key={id} className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="min-w-0 font-normal wrap-break-word">{label}</span>
                  <span className="shrink-0 tabular-nums">
                    {new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'currency', currency }).format(amount)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <p role="status" className="text-xs text-muted-foreground">
          {t('settings.subscription.sign_in_usage')}
        </p>
      )}
    </OverviewSection>
  )
}
