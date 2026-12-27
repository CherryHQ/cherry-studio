import { debounce } from 'es-toolkit/compat'
import { Bot, ChevronDown, CircleAlert } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, EmptyState, SegmentedControl, Skeleton, Tooltip } from '@cherrystudio/ui'
import { AgentSubscriptionUsage } from '@renderer/components/chat/agent/AgentSubscriptionUsage'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { useInfiniteFlatItems, useInfiniteQuery, useQuery } from '@renderer/data/hooks/useDataApi'
import { useDataChange } from '@renderer/data/hooks/useDataChange'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { ipcApi } from '@renderer/ipc'
import { formatCompactNumber, formatCompactNumberWithTitle } from '@renderer/utils/number'
import { cn } from '@renderer/utils/style'
import { getLocalAgentPreset, LocalAgentConfigurationSchema, type LocalAgentRuntime } from '@shared/ai/localAgent'
import type { LocalAgentUsageAgentSummary, LocalAgentUsageQuery } from '@shared/ai/localAgentUsage'

import { type BoundedTimeRange, displayModelId } from './usageAnalytics'
import {
  UsageModelAvatar,
  UsagePanel,
  UsageSection,
  UsageSectionHeader,
  UsageSectionTitle
} from './UsageSettingsPrimitives'
import { useLoadMoreSentinel } from './useUsageData'

type LocalUsageView = 'summary' | LocalAgentUsageQuery['scope']

const BAR_COLOR_CLASSES = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5'] as const

function cleanModelDisplay(model: string | null): string | null {
  if (!model) return null
  const stripped = displayModelId(model)
  // Strip verbose gateway routing prefixes like `cherry-gateway/cherryin:openai/gpt-...`.
  const lastSegment = stripped.includes('/') ? stripped.slice(stripped.lastIndexOf('/') + 1) : stripped
  return lastSegment || stripped || model
}

function getCacheHitRate(noCache: number, cacheRead: number, cacheWrite: number): number | undefined {
  const observable = noCache + cacheRead + cacheWrite
  return observable > 0 ? cacheRead / observable : undefined
}

function AgentTurnDrawer({ range, agentKey }: { range: BoundedTimeRange; agentKey: string }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage
  const query = useMemo(() => ({ ...range, scope: 'turn' as const, agentKey }), [agentKey, range])
  const { pages, isLoading, isRefreshing, error, hasNext, loadNext, refresh, reset } = useInfiniteQuery(
    '/ai-usage-records/local',
    {
      query,
      limit: 15
    }
  )
  const refreshTurns = useMemo(
    () =>
      debounce(() => {
        reset()
        void refresh()
      }, 300),
    [reset, refresh]
  )
  useEffect(() => () => refreshTurns.cancel(), [refreshTurns])
  useDataChange(['/ai-usage-records/local'], refreshTurns)
  const items = useInfiniteFlatItems(pages)
  const unknown = t('chat.message.token_details.unavailable')
  const loadMoreRef = useLoadMoreSentinel({
    hasNextPage: hasNext,
    isLoading: isLoading || isRefreshing,
    disabled: Boolean(error),
    itemCount: items.length,
    onLoadNext: loadNext
  })

  const dateFormatter = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }), [locale])
  const timeFormatter = useMemo(() => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }), [locale])

  if (isLoading && items.length === 0) {
    return (
      <div className="space-y-1.5 pt-1">
        <Skeleton className="h-9 rounded-md" />
        <Skeleton className="h-9 rounded-md" />
      </div>
    )
  }

  if (error && items.length === 0) {
    return <p className="py-2 text-xs text-muted-foreground">{t('common.error')}</p>
  }

  if (items.length === 0) {
    return <p className="py-2 text-xs text-muted-foreground">{t('settings.usage.empty.title')}</p>
  }

  return (
    <div>
      <ul className="divide-y divide-border-subtle">
        {items.map((item) => {
          const reportedDate = new Date(item.reportedAt)
          const timeLabel = `${dateFormatter.format(reportedDate)} ${timeFormatter.format(reportedDate)}`
          const modelLabel = cleanModelDisplay(item.model)
          const tokenTotal = item.summary?.usage.totalTokens ?? item.legacyTokens ?? null
          const tokenDisplay = tokenTotal === null ? undefined : formatCompactNumberWithTitle(tokenTotal, locale)
          const isGateway = item.summary?.correlation === 'gateway'

          return (
            <li key={`${item.scope}:${item.id}`} className="flex items-center justify-between gap-3 py-2 text-xs">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium text-foreground">
                    {item.sessionName || modelLabel || unknown}
                  </span>
                  {item.sessionName && modelLabel ? (
                    <span className="truncate text-muted-foreground" title={item.model ?? undefined}>
                      {modelLabel}
                    </span>
                  ) : null}
                  {item.scope === 'turn' && isGateway ? (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-info-subtle px-1.5 py-0.5 text-[10px] leading-3.5 text-info-subtle-foreground">
                      {t('code.api_gateway.title')}
                    </span>
                  ) : null}
                </div>
                <time
                  dateTime={reportedDate.toISOString()}
                  className="mt-0.5 block text-[11px] tabular-nums text-foreground-tertiary">
                  {timeLabel}
                </time>
              </div>
              <div className="shrink-0 text-right tabular-nums">
                <div className="font-medium text-foreground" title={tokenDisplay?.title}>
                  {tokenDisplay?.text ?? unknown}
                </div>
                {item.summary ? (
                  <div className="text-[11px] text-foreground-tertiary">
                    ↑ {formatCompactNumber(item.summary.usage.inputTokens)} · ↓{' '}
                    {formatCompactNumber(item.summary.usage.outputTokens)}
                  </div>
                ) : null}
              </div>
            </li>
          )
        })}
      </ul>
      {hasNext ? (
        <div
          ref={loadMoreRef}
          className="flex min-h-8 items-center justify-center gap-2 text-xs text-muted-foreground"
          aria-live="polite">
          {isLoading || isRefreshing ? (
            t('settings.usage.explore.loading')
          ) : error ? (
            <>
              <span role="alert">{t('common.error')}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
                {t('common.retry')}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function AgentSummaryRow({
  agent,
  totalTokens,
  colorClass,
  expanded,
  onToggle,
  range,
  percentFormatter,
  hitRateFormatter,
  locale
}: {
  agent: LocalAgentUsageAgentSummary
  totalTokens: number
  colorClass: string
  expanded: boolean
  onToggle: () => void
  range: BoundedTimeRange
  percentFormatter: Intl.NumberFormat
  hitRateFormatter: Intl.NumberFormat
  locale: string | undefined
}) {
  const { t } = useTranslation()
  const agentTokenDisplay = formatCompactNumberWithTitle(agent.totalTokens, locale)
  const share = totalTokens > 0 ? agent.totalTokens / totalTokens : 0
  const barWidth = agent.totalTokens > 0 ? Math.max(2, Math.min(100, share * 100)) : 0
  const cacheHitRate = getCacheHitRate(agent.noCacheTokens, agent.cacheReadTokens, agent.cacheWriteTokens)
  const topModel = agent.models[0]?.model ?? null
  const visibleModels = agent.models.slice(0, 3)
  const extraModelsCount = Math.max(0, agent.models.length - visibleModels.length)

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="w-full cursor-pointer px-4 py-3.5 text-left transition-colors hover:bg-muted/30">
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60">
              {topModel ? (
                <UsageModelAvatar modelId={topModel} providerId="" size={20} />
              ) : (
                <Bot className="size-4 text-muted-foreground" />
              )}
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="truncate text-sm leading-5 font-semibold text-foreground">{agent.agentName}</span>
              {agent.nativeTurnCount > 0 ? (
                <Tooltip content={t('settings.usage.local.unknown')}>
                  <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-[11px] leading-4 text-muted-foreground">
                    {t('settings.usage.local.agentReported')}
                  </span>
                </Tooltip>
              ) : null}
              {agent.gatewayTurnCount > 0 ? (
                <Tooltip content={t('settings.usage.local.correlated')}>
                  <span className="inline-flex shrink-0 items-center rounded-full bg-info-subtle px-2 py-0.5 text-[11px] leading-4 text-info-subtle-foreground">
                    {t('code.api_gateway.title')}
                  </span>
                </Tooltip>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-3">
            <div className="text-right tabular-nums">
              <div
                className="text-sm leading-5 font-semibold whitespace-nowrap text-foreground"
                title={agentTokenDisplay.title}>
                {agentTokenDisplay.text}
                <span className="ml-1 text-xs font-normal text-foreground-tertiary">
                  {t('settings.usage.metric.tokens')}
                </span>
              </div>
              {totalTokens > 0 ? (
                <div className="text-[11px] leading-4 text-muted-foreground">{percentFormatter.format(share)}</div>
              ) : null}
            </div>
            <ChevronDown
              className={cn('size-4 text-muted-foreground transition-transform duration-150', expanded && 'rotate-180')}
            />
          </div>
        </div>

        <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div className={cn('h-full rounded-full transition-all', colorClass)} style={{ width: `${barWidth}%` }} />
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {visibleModels.map((entry) => (
              <span
                key={entry.model}
                title={entry.model}
                className="inline-flex max-w-44 items-center truncate rounded-md border border-border-subtle bg-background px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground">
                {cleanModelDisplay(entry.model)}
              </span>
            ))}
            {extraModelsCount > 0 ? (
              <span className="text-[11px] text-foreground-tertiary">+{extraModelsCount}</span>
            ) : null}
            {agent.sessionCosts.map((cost) => (
              <span
                key={cost.currency}
                className="inline-flex items-center rounded-md bg-muted px-1.5 py-0.5 text-[11px] leading-4 font-medium tabular-nums text-foreground">
                {new Intl.NumberFormat(locale, {
                  style: 'currency',
                  currency: cost.currency,
                  maximumSignificantDigits: 6
                }).format(cost.amount)}
              </span>
            ))}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-foreground-tertiary">
            <span>{t('settings.usage.local.turnCount', { count: agent.turnCount })}</span>
            <span>↑ {formatCompactNumber(agent.inputTokens)}</span>
            <span>↓ {formatCompactNumber(agent.outputTokens)}</span>
            {cacheHitRate !== undefined ? (
              <span>
                {t('settings.usage.cards.cacheHitRate')} {hitRateFormatter.format(cacheHitRate)}
              </span>
            ) : null}
          </div>
        </div>
      </button>

      {expanded ? (
        <div className="border-t border-border-subtle bg-muted/20 px-4 py-3">
          {agent.models.length > 1 ? (
            <div className="mb-3 space-y-1.5 border-b border-border-subtle pb-3">
              {agent.models.map((entry) => {
                const modelShare = agent.totalTokens > 0 ? entry.totalTokens / agent.totalTokens : 0
                return (
                  <div key={entry.model} className="flex items-center justify-between gap-3 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <UsageModelAvatar modelId={entry.model} providerId="" size={16} />
                      <span className="truncate text-foreground" title={entry.model}>
                        {cleanModelDisplay(entry.model)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-3 tabular-nums text-muted-foreground">
                      <span>{t('settings.usage.local.turnCount', { count: entry.turnCount })}</span>
                      <span className="font-medium text-foreground">{formatCompactNumber(entry.totalTokens)}</span>
                      <span className="w-10 text-right">{percentFormatter.format(modelShare)}</span>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : null}
          <AgentTurnDrawer range={range} agentKey={agent.agentKey} />
        </div>
      ) : null}
    </div>
  )
}

function LocalAgentSummaryPanel({ range }: { range: BoundedTimeRange }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage
  const [expandedAgentKey, setExpandedAgentKey] = useState<string | null>(null)
  const { data, isLoading, error, refetch } = useQuery('/ai-usage-records/local/summary', { query: range })
  const refreshSummary = useMemo(() => debounce(() => void refetch(), 300), [refetch])
  useEffect(() => () => refreshSummary.cancel(), [refreshSummary])
  useDataChange(['/ai-usage-records/local'], refreshSummary)

  const percentFormatter = useMemo(
    () => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }),
    [locale]
  )
  const hitRateFormatter = useMemo(
    () => new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    [locale]
  )

  if (isLoading && !data) {
    return (
      <div className="space-y-3 p-4" aria-busy="true">
        <div className="grid grid-cols-2 gap-3 @[640px]/usage:grid-cols-4">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-14 rounded-lg" />
          ))}
        </div>
        <Skeleton className="h-20 rounded-lg" />
        <Skeleton className="h-20 rounded-lg" />
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className="p-4" role="alert">
        <EmptyState compact icon={CircleAlert} title={t('common.error')} />
      </div>
    )
  }

  const agents = data?.agents ?? []
  const totals = data?.totals

  if (!totals || agents.length === 0) {
    return (
      <div className="p-4">
        <EmptyState compact title={t('settings.usage.empty.title')} />
      </div>
    )
  }

  const totalCacheHitRate = getCacheHitRate(totals.noCacheTokens, totals.cacheReadTokens, totals.cacheWriteTokens)

  return (
    <div>
      <div className="grid min-w-0 grid-cols-2 gap-px border-b border-border bg-border @[640px]/usage:grid-cols-4">
        <div className="bg-background px-4 py-3">
          <div className="text-xs text-muted-foreground">{t('settings.usage.local.activeAgents')}</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-foreground">{totals.agentCount}</div>
        </div>
        <div className="bg-background px-4 py-3">
          <div className="text-xs text-muted-foreground">{t('settings.usage.local.totalTurns')}</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-foreground">
            {formatCompactNumber(totals.turnCount)}
          </div>
        </div>
        <div className="bg-background px-4 py-3">
          <div className="text-xs text-muted-foreground">{t('settings.usage.cards.totalTokens')}</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-foreground">
            {formatCompactNumber(totals.totalTokens)}
          </div>
          <div className="mt-0.5 text-[11px] tabular-nums text-foreground-tertiary">
            ↑ {formatCompactNumber(totals.inputTokens)} · ↓ {formatCompactNumber(totals.outputTokens)}
          </div>
        </div>
        <div className="bg-background px-4 py-3">
          <div className="text-xs text-muted-foreground">{t('settings.usage.cards.cacheHitRate')}</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-foreground">
            {totalCacheHitRate !== undefined
              ? hitRateFormatter.format(totalCacheHitRate)
              : t('settings.usage.cards.none')}
          </div>
          {totalCacheHitRate !== undefined ? (
            <div className="mt-0.5 text-[11px] tabular-nums text-foreground-tertiary">
              {t('settings.usage.cards.cacheObservedTokens', {
                tokens: formatCompactNumber(totals.noCacheTokens + totals.cacheReadTokens + totals.cacheWriteTokens)
              })}
            </div>
          ) : null}
        </div>
      </div>

      <div className="divide-y divide-border-subtle">
        {agents.map((agent, index) => (
          <AgentSummaryRow
            key={agent.agentKey}
            agent={agent}
            totalTokens={totals.totalTokens}
            colorClass={BAR_COLOR_CLASSES[index % BAR_COLOR_CLASSES.length]}
            expanded={expandedAgentKey === agent.agentKey}
            onToggle={() => setExpandedAgentKey((current) => (current === agent.agentKey ? null : agent.agentKey))}
            range={range}
            percentFormatter={percentFormatter}
            hitRateFormatter={hitRateFormatter}
            locale={locale}
          />
        ))}
      </div>
    </div>
  )
}

function Observations({ range, scope }: { range: BoundedTimeRange; scope: LocalAgentUsageQuery['scope'] }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage
  const query = useMemo(() => ({ ...range, scope }), [range, scope])
  const { pages, isLoading, isRefreshing, error, hasNext, loadNext, refresh, reset } = useInfiniteQuery(
    '/ai-usage-records/local',
    {
      query,
      limit: 25
    }
  )
  const refreshObservations = useMemo(
    () =>
      debounce(() => {
        reset()
        void refresh()
      }, 300),
    [reset, refresh]
  )
  useEffect(() => () => refreshObservations.cancel(), [refreshObservations])
  useDataChange(['/ai-usage-records/local'], refreshObservations)
  const items = useInfiniteFlatItems(pages)
  const unknown = t('chat.message.token_details.unavailable')
  const isInitialLoading = isLoading && items.length === 0
  const loadMoreRef = useLoadMoreSentinel({
    hasNextPage: hasNext,
    isLoading: isLoading || isRefreshing,
    disabled: Boolean(error),
    itemCount: items.length,
    onLoadNext: loadNext
  })

  const dateFormatter = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }), [locale])
  const fullDateFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }),
    [locale]
  )
  const timeFormatter = useMemo(() => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }), [locale])

  if (isInitialLoading) {
    return (
      <div className="flex flex-col gap-2 p-3" aria-busy="true">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-14 rounded-lg" />
        ))}
      </div>
    )
  }

  if (error && items.length === 0) {
    return (
      <div className="p-4" role="alert">
        <EmptyState compact icon={CircleAlert} title={t('common.error')} />
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <div className="p-4">
        <EmptyState compact title={t('settings.usage.empty.title')} />
      </div>
    )
  }

  return (
    <div aria-busy={isLoading || isRefreshing}>
      <ul className="divide-y divide-border-subtle">
        {items.map((item) => {
          const reportedDate = new Date(item.reportedAt)
          const shortTime = `${dateFormatter.format(reportedDate)} ${timeFormatter.format(reportedDate)}`
          const fullTime = `${fullDateFormatter.format(reportedDate)} ${timeFormatter.format(reportedDate)}`
          const modelLabel = cleanModelDisplay(item.model)
          const tokenTotal = item.summary?.usage.totalTokens ?? item.legacyTokens ?? null
          const tokenDisplay = tokenTotal === null ? undefined : formatCompactNumberWithTitle(tokenTotal, locale)
          const isGateway = item.summary?.correlation === 'gateway'

          return (
            <li
              key={`${item.scope}:${item.id}`}
              className="flex items-center justify-between gap-4 px-4 py-3 transition-colors hover:bg-muted/30">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60">
                  {scope === 'turn' && item.model ? (
                    <UsageModelAvatar modelId={item.model} providerId="" size={20} />
                  ) : (
                    <Bot className="size-4 text-muted-foreground" />
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="truncate text-sm leading-5 font-medium text-foreground">
                      {item.agentName ?? unknown}
                    </span>
                    {scope === 'turn' && modelLabel ? (
                      <span
                        className="truncate text-xs leading-4 text-muted-foreground"
                        title={item.model ?? undefined}>
                        {modelLabel}
                      </span>
                    ) : null}
                    {item.scope === 'turn' ? (
                      <Tooltip
                        content={t(isGateway ? 'settings.usage.local.correlated' : 'settings.usage.local.unknown')}>
                        <span
                          className={cn(
                            'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] leading-4',
                            isGateway ? 'bg-info-subtle text-info-subtle-foreground' : 'bg-muted text-muted-foreground'
                          )}>
                          {t(isGateway ? 'code.api_gateway.title' : 'settings.usage.local.agentReported')}
                        </span>
                      </Tooltip>
                    ) : item.scope === 'legacy-turn' ? (
                      <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-[11px] leading-4 text-muted-foreground">
                        {t('settings.usage.local.legacy')}
                      </span>
                    ) : null}
                  </div>

                  <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs leading-4 text-foreground-tertiary">
                    {item.sessionName ? (
                      <>
                        <OverflowTitle title={item.sessionName}>
                          <span className="max-w-72 truncate">{item.sessionName}</span>
                        </OverflowTitle>
                        <span aria-hidden="true">·</span>
                      </>
                    ) : null}
                    <time
                      dateTime={reportedDate.toISOString()}
                      className="shrink-0 whitespace-nowrap tabular-nums"
                      title={fullTime}>
                      {shortTime}
                    </time>
                  </div>
                </div>
              </div>

              <div className="shrink-0 text-right">
                {scope === 'turn' ? (
                  <>
                    <div
                      className="text-sm leading-5 font-semibold whitespace-nowrap tabular-nums text-foreground"
                      title={tokenDisplay?.title}>
                      {tokenDisplay ? (
                        <>
                          <span>{tokenDisplay.text}</span>
                          <span className="ml-1 text-xs font-normal text-foreground-tertiary">
                            {t('settings.usage.metric.tokens')}
                          </span>
                        </>
                      ) : (
                        unknown
                      )}
                    </div>
                    {item.summary ? (
                      <div className="mt-0.5 text-[11px] leading-4 whitespace-nowrap tabular-nums text-foreground-tertiary">
                        ↑ {formatCompactNumber(item.summary.usage.inputTokens)} · ↓{' '}
                        {formatCompactNumber(item.summary.usage.outputTokens)}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="text-sm leading-5 font-semibold whitespace-nowrap tabular-nums text-foreground">
                    {item.cost
                      ? new Intl.NumberFormat(locale, {
                          style: 'currency',
                          currency: item.cost.currency,
                          maximumSignificantDigits: 6
                        }).format(item.cost.amount)
                      : unknown}
                  </div>
                )}
              </div>
            </li>
          )
        })}
      </ul>
      {hasNext ? (
        <div
          ref={loadMoreRef}
          className="flex min-h-10 items-center justify-center gap-2 border-t border-border-subtle px-4 py-2 text-xs text-muted-foreground"
          aria-live="polite">
          {isLoading || isRefreshing ? (
            t('settings.usage.explore.loading')
          ) : error ? (
            <>
              <span role="alert">{t('common.error')}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
                {t('common.retry')}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function InstanceQuota({
  agentId,
  name,
  runtime,
  updatedAt
}: {
  agentId: string
  name: string
  runtime: LocalAgentRuntime
  updatedAt: string
}) {
  const preset = getLocalAgentPreset(runtime.presetId)
  const revision = JSON.stringify([runtime.providerId, runtime.providerCatalogFingerprint, runtime.nativeModel])
  const { data: account } = useSWR(
    preset?.account?.canReadAccount || preset?.accountProbe
      ? ['local-agent/account', agentId, revision, updatedAt]
      : null,
    () =>
      ipcApi.request('ai.local_agents.read_account', {
        agentId,
        ...LocalAgentConfigurationSchema.strip().parse(runtime)
      }),
    { shouldRetryOnError: false }
  )
  const email = account?.status === 'signed-in' ? account.account?.email : undefined
  return (
    <AgentSubscriptionUsage agentId={agentId} cacheKey={revision} instanceName={email ? `${name} · ${email}` : name} />
  )
}

export function LocalAgentUsage({ range }: { range: BoundedTimeRange }) {
  const { t } = useTranslation()
  const [view, setView] = useState<LocalUsageView>('summary')
  const { agents } = useAgents()
  return (
    <UsageSection>
      <UsageSectionHeader>
        <div className="min-w-0">
          <UsageSectionTitle>{t('settings.usage.scope.localAgent')}</UsageSectionTitle>
          {view === 'session-cost' ? (
            <p className="mt-1 text-xs leading-5 text-foreground-tertiary">{t('settings.usage.local.costHint')}</p>
          ) : null}
        </div>
        <SegmentedControl
          size="sm"
          value={view}
          onValueChange={setView}
          options={[
            { value: 'summary', label: t('settings.usage.local.summary') },
            { value: 'turn', label: t('settings.usage.local.turns') },
            { value: 'session-cost', label: t('settings.usage.local.sessionCost') }
          ]}
        />
      </UsageSectionHeader>
      <div className="space-y-2 empty:hidden">
        {agents.map(({ id, name, localRuntime, updatedAt }) =>
          localRuntime?.enabled && localRuntime.presetId && !localRuntime.sourceModelViaGateway ? (
            <InstanceQuota key={id} agentId={id} name={name} runtime={localRuntime} updatedAt={updatedAt} />
          ) : null
        )}
      </div>
      <UsagePanel>
        {view === 'summary' ? (
          <LocalAgentSummaryPanel key={`summary:${range.from}:${range.to}`} range={range} />
        ) : (
          <Observations key={`${view}:${range.from}:${range.to}`} range={range} scope={view} />
        )}
      </UsagePanel>
    </UsageSection>
  )
}
