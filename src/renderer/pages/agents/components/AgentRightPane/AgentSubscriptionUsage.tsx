import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Progress, Tooltip } from '@cherrystudio/ui'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { OutputFor } from '@shared/ipc/types'

type SubscriptionUsage = OutputFor<'ai.local_agents.subscription_usage'>

function getRemainingColorClass(remaining: number): string {
  if (remaining <= 0.1) return 'text-error'
  if (remaining <= 0.25) return 'text-warning'
  return 'text-foreground'
}

function getProgressBarClass(remaining: number): string {
  if (remaining <= 0.1) return '[&::-webkit-progress-value]:bg-error [&::-moz-progress-bar]:bg-error'
  if (remaining <= 0.25) return '[&::-webkit-progress-value]:bg-warning [&::-moz-progress-bar]:bg-warning'
  return ''
}

export function AgentSubscriptionUsage({
  agentId,
  sessionId,
  cacheKey
}: {
  agentId: string
  sessionId?: string
  cacheKey?: string
}) {
  const { t, i18n } = useTranslation()
  const titleId = useId()
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const lastSessionIdRef = useRef(sessionId)
  const [refreshing, setRefreshing] = useState(false)
  const manualRefreshingRef = useRef(false)

  const { data, error, isValidating, mutate } = useSWR<SubscriptionUsage>(
    ['local-agent/subscription-usage', agentId, cacheKey ?? ''],
    () =>
      ipcApi.request('ai.local_agents.subscription_usage', {
        agentId,
        ...(sessionIdRef.current && { sessionId: sessionIdRef.current })
      }),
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
  const count = usage.status === 'available' ? groups.length : undefined

  const formatCompactPeriod = (durationMinutes: number | undefined, label: string) => {
    if (durationMinutes === 7 * 24 * 60) return t('agent.right_pane.overview.quota_weekly')
    if (durationMinutes && durationMinutes % 60 === 0) return `${durationMinutes / 60}h`
    if (durationMinutes) return `${durationMinutes}m`
    return label
  }

  const formatFullPeriod = (durationMinutes: number | undefined, label: string) => {
    if (durationMinutes === 7 * 24 * 60) return t('settings.subscription.limit_weekly')
    if (durationMinutes && durationMinutes % 60 === 0) return hours.format(durationMinutes / 60)
    if (durationMinutes) return minutes.format(durationMinutes)
    return label
  }

  return (
    <section aria-labelledby={titleId} className="border-t border-border-subtle px-3 py-2.5">
      <div className="mb-1.5 flex min-h-6 items-center gap-1.5">
        <h3 id={titleId} className="text-xs font-medium text-muted-foreground">
          {t('agent.right_pane.info.subscription_quota')}
        </h3>
        {count !== undefined && count > 0 && (
          <span className="text-xs text-foreground-tertiary tabular-nums">{count}</span>
        )}
        <Tooltip content={refreshLabel}>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={refreshLabel}
            className="ms-auto size-6 text-muted-foreground"
            disabled={refreshing}
            onClick={handleRefresh}>
            <RefreshCw className="size-3.5" strokeWidth={1.5} />
          </Button>
        </Tooltip>
      </div>
      {usage.status === 'available' ? (
        <div className="space-y-2">
          {groups.map(([group, windows]) => {
            if (!group) {
              return (
                <ul key="" className="space-y-1.5">
                  {windows.map(({ id, label, usedRatio, resetsAt, durationMinutes }) => {
                    const remaining = Math.max(0, 1 - usedRatio)
                    const remainingPct = `${percent.format(100 * remaining)}%`
                    const remainingLabel = t('settings.subscription.remaining', {
                      percent: percent.format(100 * remaining)
                    })
                    const tooltipText = [
                      formatFullPeriod(durationMinutes, label),
                      remainingLabel,
                      resetsAt !== undefined
                        ? t('settings.subscription.next_recovery', { time: resetTime.format(resetsAt) })
                        : null
                    ]
                      .filter(Boolean)
                      .join(' · ')
                    return (
                      <Tooltip key={id} asChild content={tooltipText}>
                        <li className="flex items-center justify-between gap-2 text-xs">
                          <span className="min-w-0 truncate font-medium text-foreground">{label}</span>
                          <div className="flex shrink-0 items-center gap-2">
                            <Progress
                              aria-label={label}
                              aria-valuetext={remainingLabel}
                              className={cn('h-1 w-14', getProgressBarClass(remaining))}
                              max={1}
                              value={remaining}
                            />
                            <span
                              className={cn(
                                'w-8 text-end font-medium tabular-nums',
                                getRemainingColorClass(remaining)
                              )}>
                              {remainingPct}
                            </span>
                          </div>
                        </li>
                      </Tooltip>
                    )
                  })}
                </ul>
              )
            }

            return (
              <div key={group} className="flex items-center justify-between gap-2 py-0.5">
                <span className="min-w-0 truncate text-xs font-medium text-foreground">{group}</span>
                <div className="flex shrink-0 items-center gap-2.5">
                  {windows.map(({ id, label, usedRatio, resetsAt, durationMinutes }) => {
                    const remaining = Math.max(0, 1 - usedRatio)
                    const remainingPct = `${percent.format(100 * remaining)}%`
                    const remainingLabel = t('settings.subscription.remaining', {
                      percent: percent.format(100 * remaining)
                    })
                    const compactPeriod = formatCompactPeriod(durationMinutes, label)
                    const fullPeriod = formatFullPeriod(durationMinutes, label)
                    const tooltipText = [
                      `${group} · ${fullPeriod}`,
                      remainingLabel,
                      resetsAt !== undefined
                        ? t('settings.subscription.next_recovery', { time: resetTime.format(resetsAt) })
                        : null
                    ]
                      .filter(Boolean)
                      .join(' · ')
                    return (
                      <Tooltip key={id} asChild content={tooltipText}>
                        <div className="w-12 space-y-1">
                          <div className="flex items-baseline justify-between gap-1 text-[11px] leading-none">
                            <span className="truncate text-muted-foreground">{compactPeriod}</span>
                            <span className={cn('font-medium tabular-nums', getRemainingColorClass(remaining))}>
                              {remainingPct}
                            </span>
                          </div>
                          <Progress
                            aria-label={`${group} · ${fullPeriod}`}
                            aria-valuetext={remainingLabel}
                            className={cn('h-1 w-full', getProgressBarClass(remaining))}
                            max={1}
                            value={remaining}
                          />
                        </div>
                      </Tooltip>
                    )
                  })}
                </div>
              </div>
            )
          })}
          {!!usage.balances?.length && (
            <ul className="space-y-1.5 pt-0.5">
              {usage.balances.map(({ id, label, amount, currency }) => (
                <li key={id} className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="min-w-0 font-medium wrap-break-word">{label}</span>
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
          {t(
            usage.status === 'signed-out' ? 'settings.subscription.sign_in_usage' : 'settings.subscription.load_failed'
          )}
        </p>
      )}
    </section>
  )
}
