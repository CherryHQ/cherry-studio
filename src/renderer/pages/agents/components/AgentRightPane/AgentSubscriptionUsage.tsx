import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Progress, Tooltip } from '@cherrystudio/ui'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { OutputFor } from '@shared/ipc/types'

type SubscriptionUsage = OutputFor<'ai.local_agents.subscription_usage'>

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

  const percent = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 1 })
  const hours = new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'unit', unit: 'hour', unitDisplay: 'long' })
  const minutes = new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'unit', unit: 'minute', unitDisplay: 'long' })
  const resetTime = new Intl.DateTimeFormat(i18n.resolvedLanguage, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
  const refreshLabel = t('common.refresh')

  return (
    <section aria-labelledby={titleId} className="border-t border-border-subtle px-3 py-3">
      <div className="mb-2 flex min-h-6 items-center justify-between gap-2">
        <h3 id={titleId} className="text-xs font-medium text-muted-foreground">
          {t('agent.right_pane.info.subscription_quota')}
        </h3>
        <Tooltip content={refreshLabel}>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={refreshLabel}
            className="text-muted-foreground"
            disabled={refreshing}
            onClick={handleRefresh}>
            <RefreshCw className="size-3.5" strokeWidth={1.5} />
          </Button>
        </Tooltip>
      </div>
      {usage.status === 'available' ? (
        <div className="space-y-3.5">
          {Array.from(
            Map.groupBy(usage.windows, (window) => window.groupLabel),
            ([group, windows]) => (
              <div key={group ?? ''}>
                {group && <h4 className="mb-1.5 text-xs font-medium wrap-break-word">{group}</h4>}
                <ul
                  className={cn(
                    'grid gap-x-2.5 gap-y-2 text-xs',
                    group ? 'grid-cols-[minmax(0,auto)_minmax(2rem,1fr)_auto]' : 'grid-cols-[minmax(0,1fr)_auto]'
                  )}>
                  {windows.map(({ id, label, usedRatio, resetsAt, durationMinutes }) => {
                    const remaining = Math.max(0, 1 - usedRatio)
                    const remainingLabel = t('settings.subscription.remaining', {
                      percent: percent.format(100 * remaining)
                    })
                    const period =
                      group && durationMinutes
                        ? durationMinutes === 7 * 24 * 60
                          ? t('settings.subscription.limit_weekly')
                          : durationMinutes % 60 === 0
                            ? hours.format(durationMinutes / 60)
                            : minutes.format(durationMinutes)
                        : label
                    return (
                      <li key={id} className="col-span-full grid grid-cols-subgrid items-center gap-y-1">
                        <span className={cn('wrap-break-word', group ? 'text-muted-foreground' : 'font-medium')}>
                          {period}
                        </span>
                        <span className="col-end-[-1] row-start-1 text-end whitespace-nowrap text-muted-foreground tabular-nums">
                          {remainingLabel}
                        </span>
                        <Progress
                          aria-label={group ? group + ' · ' + period : label}
                          aria-valuetext={remainingLabel}
                          className={group ? 'col-start-2 row-start-1 h-1' : 'col-span-full'}
                          max={1}
                          value={remaining}
                        />
                        {resetsAt !== undefined && (
                          <p className="col-span-full text-end text-muted-foreground tabular-nums">
                            {t('settings.subscription.next_recovery', { time: resetTime.format(resetsAt) })}
                          </p>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )
          )}
          {!!usage.balances?.length && (
            <ul className="space-y-2">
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
