import { ChevronDown } from 'lucide-react'
import { useId, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePreference } from '@data/hooks/usePreference'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { useProviderDisplayName } from '@renderer/hooks/useProvider'
import { shouldShowCallDetails } from '@renderer/utils/taskConfirm'
import { createDurationFormatter } from '@renderer/utils/time'
import type { LocalAgentTurnUsage } from '@shared/ai/localAgentUsage'
import type { AiUsageRecordEntry } from '@shared/data/types/aiUsageRecord'

import type { MessageListItem } from '../types'
import { getMessageListItemModel } from '../utils/messageListItem'
import {
  buildMessagePerformanceViewModel,
  getMessageTokenUsage,
  type MessagePerformanceLaneId,
  type MessagePerformanceViewModel
} from './messagePerformance'

const PRIMARY_METRIC_FONT_SIZES = [16, 14, 12, 10] as const

function fitPrimaryMetricValue(element: HTMLElement) {
  element.style.whiteSpace = 'nowrap'
  element.style.overflowWrap = 'normal'

  for (const fontSize of PRIMARY_METRIC_FONT_SIZES) {
    element.style.fontSize = `${fontSize}px`
    if (element.scrollWidth <= element.clientWidth) return
  }

  element.style.whiteSpace = 'normal'
  element.style.overflowWrap = 'anywhere'
}

function PrimaryMetric({ label, value, testId }: { label: string; value: string; testId: string }) {
  const valueRef = useRef<HTMLElement>(null)

  useLayoutEffect(() => {
    const element = valueRef.current
    if (!element) return

    fitPrimaryMetricValue(element)
    const handleResize = () => fitPrimaryMetricValue(element)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [value])

  return (
    <div data-testid={testId} className="min-w-0 rounded-md bg-background-subtle px-3 py-2.5">
      <OverflowTitle title={label}>
        <dt className="truncate text-[11px] text-muted-foreground leading-4">{label}</dt>
      </OverflowTitle>
      <dd
        ref={valueRef}
        className="mt-1 whitespace-nowrap font-semibold text-base text-foreground tabular-nums leading-5">
        {value}
      </dd>
    </div>
  )
}

function DetailMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-[11px] text-foreground-tertiary leading-4">{label}</dt>
      <OverflowTitle title={value}>
        <dd className="truncate text-muted-foreground text-xs tabular-nums leading-5">{value}</dd>
      </OverflowTitle>
    </div>
  )
}

const PERFORMANCE_LANES: readonly MessagePerformanceLaneId[] = ['model', 'tool', 'approval', 'other']

function PerformanceBreakdown({
  performance,
  formatMilliseconds,
  laneLabel,
  legacySegmentLabel
}: {
  performance: MessagePerformanceViewModel
  formatMilliseconds: (value: number) => string
  laneLabel: (lane: MessagePerformanceLaneId) => string
  legacySegmentLabel: (id: string) => string
}) {
  if (
    performance.startedAt === undefined ||
    performance.completedAt === undefined ||
    performance.completedAt <= performance.startedAt
  ) {
    return null
  }

  const totalDuration = performance.completedAt - performance.startedAt
  const legacyIntervals = performance.intervals.filter((interval) => interval.id.startsWith('legacy-'))

  if (legacyIntervals.length > 0) {
    return (
      <div className="space-y-2" data-testid="message-performance-breakdown">
        {legacyIntervals.map((interval) => {
          const duration = interval.completedAt - interval.startedAt
          const width = Math.max(2, (duration / totalDuration) * 100)

          return (
            <div key={interval.id}>
              <div className="mb-1 flex items-center justify-between gap-3 text-[11px] leading-4">
                <span className="truncate text-muted-foreground">{legacySegmentLabel(interval.id)}</span>
                <span className="shrink-0 text-foreground-tertiary tabular-nums">{formatMilliseconds(duration)}</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-background-subtle">
                <span className="block h-full rounded-full bg-foreground/55" style={{ width: `${width}%` }} />
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  const visibleLanes = PERFORMANCE_LANES.map((lane) => ({
    lane,
    intervals: performance.intervals.filter((interval) => interval.lane === lane)
  })).filter(({ intervals }) => intervals.length > 0)

  if (visibleLanes.length === 0) return null

  return (
    <div className="space-y-2" data-testid="message-performance-breakdown">
      {visibleLanes.map(({ lane, intervals }) => (
        <div key={lane} className="grid grid-cols-[4rem_1fr] items-center gap-2">
          <span className="truncate text-[11px] text-muted-foreground leading-4">{laneLabel(lane)}</span>
          <div className="relative h-2 overflow-hidden rounded-full bg-background-subtle">
            {intervals.map((interval) => {
              const left = Math.max(0, ((interval.startedAt - performance.startedAt!) / totalDuration) * 100)
              const width = Math.max(0.75, ((interval.completedAt - interval.startedAt) / totalDuration) * 100)
              const label = interval.label ?? laneLabel(interval.lane)

              return (
                <span
                  key={interval.id}
                  className={cn(
                    'absolute inset-y-0 rounded-full',
                    lane === 'other' ? 'bg-foreground/20' : 'bg-foreground/55'
                  )}
                  style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }}
                  title={`${label} · ${formatMilliseconds(interval.completedAt - interval.startedAt)}`}
                />
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

/**
 * Below this floor a real cost would render as an exact zero, which is
 * indistinguishable from an unpriced request — show it as a "less than" instead.
 */
const COST_DISPLAY_FLOOR = 0.0001

function formatCost(cost: number, currencyFormatter: Intl.NumberFormat): string {
  if (cost > 0 && cost < COST_DISPLAY_FLOOR) {
    return `<${currencyFormatter.format(COST_DISPLAY_FLOOR)}`
  }

  return currencyFormatter.format(cost)
}

function NativeTurnUsage({ summary }: { summary: LocalAgentTurnUsage }) {
  const { t, i18n } = useTranslation()
  return (
    <section className="space-y-2 p-3 text-xs" data-testid="native-turn-usage">
      <h3 className="font-medium">{t('settings.usage.local.turn')}</h3>
      <dl className="grid grid-cols-3 gap-2">
        {(
          [
            ['inputTokens', 'settings.usage.local.inputTokens'],
            ['outputTokens', 'settings.usage.local.outputTokens'],
            ['totalTokens', 'settings.usage.local.totalTokens'],
            ['noCacheTokens', 'chat.message.token_details.uncached'],
            ['cacheReadTokens', 'chat.message.token_details.cache_read'],
            ['cacheWriteTokens', 'chat.message.token_details.cache_write'],
            ['reasoningTokens', 'chat.message.token_details.reasoning']
          ] as const
        ).map(([key, label]) =>
          summary.usage[key] !== undefined ? (
            <DetailMetric key={key} label={t(label)} value={summary.usage[key].toLocaleString(i18n.resolvedLanguage)} />
          ) : null
        )}
      </dl>
      <p className="text-muted-foreground">
        {t(summary.correlation === 'gateway' ? 'settings.usage.local.correlated' : 'settings.usage.local.unknown')}
      </p>
    </section>
  )
}

const MessageTokenDetailsCard = ({
  message,
  records = [],
  showMoreDetails = false,
  showThroughput = true,
  isLoadingDetails = false,
  onShowMoreDetailsChange
}: {
  message: MessageListItem
  records?: readonly AiUsageRecordEntry[]
  showMoreDetails?: boolean
  showThroughput?: boolean
  isLoadingDetails?: boolean
  onShowMoreDetailsChange?: (show: boolean) => void
}) => {
  const { t, i18n } = useTranslation()
  const moreDetailsId = useId()
  const [showCallDetailsPreference] = usePreference('chat.task.show_call_details')
  const showCallDetails = shouldShowCallDetails(showCallDetailsPreference)
  const stats = message.stats ?? {}
  const model = getMessageListItemModel(message)
  const assignedBy = message.messageSnapshot?.answeredModel ? message.messageSnapshot.model : undefined
  const providerName = useProviderDisplayName(model?.provider)
  const subtitle = [providerName, assignedBy && t('chat.message.token_details.assigned_by', { model: assignedBy.name })]
    .filter(Boolean)
    .join(' · ')
  const locale = i18n.resolvedLanguage
  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale])
  const decimalFormatter = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }), [locale])
  const durationFormatter = useMemo(() => createDurationFormatter(locale), [locale])
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      }),
    [locale]
  )

  if (!message.stats && !message.localTurnUsage) return null

  const hasProviderUsage =
    [stats.inputTokens, stats.outputTokens, stats.totalTokens].some((value) => value !== undefined) ||
    !!(stats.requestCount || stats.costs?.length)
  const nativeSummary = hasProviderUsage ? undefined : message.localTurnUsage
  const nativeUsage = nativeSummary?.usage
  const { inputTokens, outputTokens, totalTokens } = nativeUsage ?? getMessageTokenUsage(stats)
  const reasoningTokens = Math.min(
    Math.max(nativeUsage?.reasoningTokens ?? stats.outputTokenDetails?.reasoningTokens ?? 0, 0),
    outputTokens ?? 0
  )
  const cacheReadTokens = nativeUsage?.cacheReadTokens ?? stats.inputTokenDetails?.cacheReadTokens ?? 0
  const cacheWriteTokens = nativeUsage?.cacheWriteTokens ?? stats.inputTokenDetails?.cacheWriteTokens ?? 0
  const noCacheTokens = nativeUsage?.noCacheTokens ?? stats.inputTokenDetails?.noCacheTokens ?? 0
  const performance = buildMessagePerformanceViewModel(stats, records)
  const showTotalTokens =
    totalTokens !== undefined &&
    (nativeUsage !== undefined ||
      (inputTokens === undefined && outputTokens === undefined && performance.modelTokensPerSecond === undefined))
  const createdAt = Date.parse(message.createdAt)
  const createdAtLabel = Number.isFinite(createdAt) ? dateFormatter.format(new Date(createdAt)) : undefined
  const formatTokens = (value: number) =>
    t('chat.message.token_details.tokens', { value: numberFormatter.format(value) })
  const unavailableLabel = t('chat.message.token_details.unavailable')
  const formatOptionalTokens = (value: number | undefined) =>
    value === undefined ? unavailableLabel : formatTokens(value)
  // Unknown stays unknown in the per-call rows: a null field is unmeasured,
  // not zero, and a partial row must not present input+output as the total.
  const formatRecordTokens = (value: number | null) =>
    value === null ? unavailableLabel : numberFormatter.format(value)
  const formatMilliseconds = durationFormatter
  const costLabel = stats.costs
    ?.map((cost) =>
      formatCost(
        cost.amount,
        new Intl.NumberFormat(locale, {
          style: 'currency',
          currency: cost.currency,
          maximumFractionDigits: 4
        })
      )
    )
    .join(' · ')
  const providerReportedRequestCount =
    stats.costs?.reduce((sum, cost) => sum + cost.providerReportedRequestCount, 0) ?? 0
  const computedRequestCount = stats.costs?.reduce((sum, cost) => sum + cost.computedRequestCount, 0) ?? 0
  const costSourceLabel =
    providerReportedRequestCount > 0 && computedRequestCount === 0
      ? t('chat.message.token_details.cost_billed')
      : computedRequestCount > 0 && providerReportedRequestCount === 0
        ? t('chat.message.token_details.cost_estimated')
        : undefined
  const speedLabel =
    !showThroughput || performance.modelTokensPerSecond === undefined
      ? unavailableLabel
      : t('chat.message.token_details.tokens_per_second_value', {
          value: decimalFormatter.format(performance.modelTokensPerSecond)
        })
  const detailMetrics = [
    reasoningTokens > 0
      ? {
          id: 'reasoning',
          label: t('chat.message.token_details.reasoning'),
          value: formatTokens(reasoningTokens)
        }
      : undefined,
    cacheReadTokens > 0
      ? {
          id: 'cache-read',
          label: t('chat.message.token_details.cache_read'),
          value: formatTokens(cacheReadTokens)
        }
      : undefined,
    cacheWriteTokens > 0
      ? {
          id: 'cache-write',
          label: t('chat.message.token_details.cache_write'),
          value: formatTokens(cacheWriteTokens)
        }
      : undefined,
    noCacheTokens > 0
      ? {
          id: 'uncached',
          label: t('chat.message.token_details.uncached'),
          value: formatTokens(noCacheTokens)
        }
      : undefined,
    performance.timeFirstTokenMs !== undefined
      ? {
          id: 'time-to-first-token',
          label: t('chat.message.token_details.time_to_first_token'),
          value: formatMilliseconds(performance.timeFirstTokenMs)
        }
      : undefined,
    showThroughput && performance.endToEndTokensPerSecond !== undefined
      ? {
          id: 'end-to-end-throughput',
          label: t('chat.message.token_details.end_to_end_throughput'),
          value: t('chat.message.token_details.tokens_per_second_value', {
            value: decimalFormatter.format(performance.endToEndTokensPerSecond)
          })
        }
      : undefined,
    performance.totalDurationMs !== undefined
      ? {
          id: 'total-duration',
          label: t('chat.message.token_details.total_duration'),
          value: formatMilliseconds(performance.totalDurationMs)
        }
      : undefined
  ].filter((metric): metric is { id: string; label: string; value: string } => metric !== undefined)
  const hasPerformanceBreakdown =
    performance.startedAt !== undefined &&
    performance.completedAt !== undefined &&
    performance.completedAt > performance.startedAt &&
    performance.intervals.length > 0
  const laneLabels: Record<MessagePerformanceLaneId, string> = {
    model: t('chat.message.token_details.lane_model'),
    tool: t('chat.message.token_details.lane_tool'),
    approval: t('chat.message.token_details.lane_approval'),
    other: t('chat.message.token_details.lane_other')
  }

  return (
    <div className="text-popover-foreground">
      {message.localTurnUsage && !nativeSummary ? <NativeTurnUsage summary={message.localTurnUsage} /> : null}
      {/* A short window makes the card scroll; keep the model and primary metrics pinned above the details. */}
      <div className="sticky top-0 z-10 bg-popover" data-testid="message-token-summary">
        <header className="flex min-w-0 items-center gap-2.5 p-3">
          {model ? (
            <ModelAvatar
              model={model}
              size={32}
              className="-outline-offset-1 shrink-0 outline outline-1 outline-border"
            />
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-foreground text-sm leading-5" title={model?.name}>
              {nativeSummary
                ? (nativeSummary.model ?? t('settings.usage.local.turn'))
                : (model?.name ?? model?.id ?? message.modelId)}
            </div>
            {nativeSummary ? (
              nativeSummary.model ? (
                <div className="truncate text-muted-foreground text-xs leading-5">{t('settings.usage.local.turn')}</div>
              ) : null
            ) : subtitle ? (
              <OverflowTitle title={subtitle}>
                <div className="truncate text-muted-foreground text-xs leading-5">{subtitle}</div>
              </OverflowTitle>
            ) : null}
          </div>
          {createdAtLabel ? (
            <OverflowTitle title={createdAtLabel}>
              <time
                dateTime={message.createdAt}
                className="max-w-40 shrink-0 truncate text-right text-[11px] text-foreground-tertiary leading-4">
                {createdAtLabel}
              </time>
            </OverflowTitle>
          ) : null}
        </header>

        <dl className="grid grid-cols-3 gap-2 border-border-subtle border-t p-3" data-testid="message-primary-metrics">
          <PrimaryMetric
            testId="message-metric-input"
            label={t('chat.message.token_details.input')}
            value={formatOptionalTokens(inputTokens)}
          />
          <PrimaryMetric
            testId="message-metric-output"
            label={t('chat.message.token_details.output')}
            value={formatOptionalTokens(outputTokens)}
          />
          {showTotalTokens ? (
            <PrimaryMetric
              testId="message-metric-total"
              label={t('settings.usage.local.totalTokens')}
              value={formatTokens(totalTokens)}
            />
          ) : (
            <PrimaryMetric
              testId="message-metric-speed"
              label={t('chat.message.token_details.model_throughput')}
              value={speedLabel}
            />
          )}
        </dl>
      </div>

      <div className="space-y-3 px-3 pb-3 empty:hidden">
        {costLabel ? (
          <div
            data-testid="message-cost"
            className="flex min-w-0 items-center justify-between gap-3 border-border-subtle border-y py-2 text-xs leading-5">
            <span className="truncate text-foreground-tertiary">{t('chat.message.token_details.cost')}</span>
            <span className="flex shrink-0 items-center gap-1.5 leading-5">
              {costSourceLabel ? (
                <span className="text-[11px] text-foreground-tertiary leading-5">{costSourceLabel}</span>
              ) : null}
              <span className="text-foreground tabular-nums leading-5">{costLabel}</span>
            </span>
          </div>
        ) : null}

        {detailMetrics.length > 0 ? (
          <dl
            className={cn('grid grid-cols-2 gap-x-4 gap-y-2', !costLabel && 'border-border-subtle border-t pt-2')}
            data-testid="message-secondary-metrics">
            {detailMetrics.map((metric) => (
              <DetailMetric key={metric.id} label={metric.label} value={metric.value} />
            ))}
          </dl>
        ) : null}

        {records.length > 0 && showCallDetails ? (
          <section className="space-y-1.5 border-border-subtle border-t pt-2" data-testid="message-call-breakdown">
            <h3 className="font-medium text-foreground text-xs leading-5">
              {t('chat.message.token_details.call_breakdown')}
            </h3>
            <ol className="space-y-1">
              {records.map((record, index) => {
                // A derived input+output sum is only a measured total when
                // both components are known; with one side unknown it is a
                // lower bound and must render as unavailable, not as the
                // billed total.
                const total =
                  record.totalTokens ??
                  (record.inputTokens !== null && record.outputTokens !== null
                    ? record.inputTokens + record.outputTokens
                    : null)
                const modelLabel = record.modelName ?? record.modelId ?? `#${index + 1}`
                return (
                  <li
                    key={record.id ?? `${index}`}
                    className="flex min-w-0 items-center justify-between gap-3 text-[11px] leading-4">
                    <span className="min-w-0 flex-1 truncate text-muted-foreground" title={modelLabel}>
                      <span className="mr-1.5 text-foreground-tertiary tabular-nums">{index + 1}.</span>
                      {modelLabel}
                    </span>
                    <span className="shrink-0 text-foreground-tertiary tabular-nums">
                      {t('chat.message.token_details.call_breakdown_value', {
                        input: formatRecordTokens(record.inputTokens),
                        output: formatRecordTokens(record.outputTokens),
                        total: formatRecordTokens(total)
                      })}
                    </span>
                  </li>
                )
              })}
            </ol>
            <p className="text-[11px] text-foreground-tertiary leading-4">
              {t('chat.message.token_details.call_breakdown_hint', { count: records.length })}
            </p>
          </section>
        ) : null}

        {nativeSummary ? (
          <p className="text-[11px] text-muted-foreground leading-4">
            {t(
              nativeSummary.correlation === 'gateway'
                ? 'settings.usage.local.correlated'
                : 'settings.usage.local.unknown'
            )}
          </p>
        ) : null}

        {hasPerformanceBreakdown ? (
          <div className={cn('pt-1', (detailMetrics.length > 0 || !costLabel) && 'border-border-subtle border-t')}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full justify-between px-1 text-muted-foreground shadow-none"
              aria-expanded={showMoreDetails}
              aria-controls={moreDetailsId}
              onClick={() => onShowMoreDetailsChange?.(!showMoreDetails)}>
              {t(
                showMoreDetails ? 'chat.message.token_details.less_details' : 'chat.message.token_details.more_details'
              )}
              <ChevronDown
                aria-hidden="true"
                className={cn('size-3.5 transition-transform duration-150', showMoreDetails && 'rotate-180')}
              />
            </Button>

            {showMoreDetails ? (
              <section id={moreDetailsId} className="space-y-2 pt-2">
                <h3 className="font-medium text-foreground text-xs leading-5">
                  {t('chat.message.token_details.runtime_breakdown')}
                </h3>
                {isLoadingDetails ? (
                  <div className="text-[11px] text-foreground-tertiary leading-4">{t('common.loading')}</div>
                ) : (
                  <PerformanceBreakdown
                    performance={performance}
                    formatMilliseconds={formatMilliseconds}
                    laneLabel={(lane) => laneLabels[lane]}
                    legacySegmentLabel={(id) => {
                      switch (id) {
                        case 'legacy-waiting-first-token':
                          return t('chat.message.token_details.waiting_first_token')
                        case 'legacy-reasoning-time':
                          return t('chat.message.token_details.reasoning_time')
                        default:
                          return t('chat.message.token_details.text_generation')
                      }
                    }}
                  />
                )}
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export default MessageTokenDetailsCard
