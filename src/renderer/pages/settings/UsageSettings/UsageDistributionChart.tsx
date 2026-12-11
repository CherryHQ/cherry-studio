import { CircleAlert } from 'lucide-react'
import { lazy, memo, Suspense, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState, Skeleton } from '@cherrystudio/ui'
import type { ChartClickParams } from '@cherrystudio/ui/chart'
import { formatCompactNumber } from '@renderer/utils/number'
import { getLocaleFirstDayOfWeek } from '@renderer/utils/time'
import type {
  AiUsageRecordGroupIdentity,
  AiUsageRecordStatsBucket,
  AiUsageRecordStatsMetrics,
  AiUsageRecordTimelineBucket
} from '@shared/data/api/schemas/aiUsageRecords'
import type { Currency } from '@shared/data/types/model'

import {
  type BoundedTimeRange,
  buildChartSeries,
  buildTotalChartSeries,
  CHART_TYPE_LABEL_KEYS,
  getMetricValue,
  getTimelinePoints,
  METRIC_LABEL_KEYS,
  toPeriodKey,
  type UsageChartType,
  type UsageMetricKey,
  type UsageRollupKey
} from './usageAnalytics'
import { formatCost, parseDateKey } from './usageDisplay'

const Chart = lazy(() => import('@cherrystudio/ui/chart').then((module) => ({ default: module.Chart })))

export interface UsageChartPointSelection {
  periodKey?: string
  periodLabel?: string
  identity?: AiUsageRecordGroupIdentity
  selectionKey: string
}

interface UsageDistributionChartProps {
  range: BoundedTimeRange
  timelineBuckets: AiUsageRecordTimelineBucket[]
  exploreTimelineRows: AiUsageRecordTimelineBucket[]
  exploreBuckets: AiUsageRecordStatsBucket[]
  exploreOther: AiUsageRecordStatsMetrics
  exploreTotals: AiUsageRecordStatsMetrics
  exploreStatsLoading: boolean
  exploreStatsError?: Error
  rollup: UsageRollupKey
  chartMetric: UsageMetricKey
  chartType: UsageChartType
  topCount: number
  costCurrency?: Currency
  exploreTimelineError?: Error
  exploreTimelineLoading: boolean
  dateFormatter: Intl.DateTimeFormat
  monthFormatter: Intl.DateTimeFormat
  getBucketLabel: (bucket: AiUsageRecordGroupIdentity) => string
  sortLegendOnHover?: boolean
  onSelectPoint?: (selection: UsageChartPointSelection) => void
}

function makeUniqueNames(labels: string[]): string[] {
  const counts = new Map<string, number>()
  const occurrences = new Map<string, number>()
  const usedNames = new Set(labels)
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)

  return labels.map((label) => {
    if (counts.get(label) === 1) return label

    let occurrence = (occurrences.get(label) ?? 0) + 1
    let name = `${label} (${occurrence})`
    while (usedNames.has(name)) {
      occurrence++
      name = `${label} (${occurrence})`
    }
    occurrences.set(label, occurrence)
    usedNames.add(name)
    return name
  })
}

export const UsageDistributionChart = memo(function UsageDistributionChart({
  range,
  timelineBuckets,
  exploreTimelineRows,
  exploreBuckets,
  exploreOther,
  exploreTotals,
  exploreStatsLoading,
  exploreStatsError,
  rollup,
  chartMetric,
  chartType,
  topCount,
  costCurrency,
  exploreTimelineError,
  exploreTimelineLoading,
  dateFormatter,
  monthFormatter,
  getBucketLabel,
  sortLegendOnHover,
  onSelectPoint
}: UsageDistributionChartProps) {
  const { t, i18n } = useTranslation()
  const firstDayOfWeek = useMemo(() => getLocaleFirstDayOfWeek(i18n.resolvedLanguage), [i18n.resolvedLanguage])
  const periodKeys = useMemo(() => {
    if (rollup === 'total') return ['total']
    const keys: string[] = []

    for (const point of getTimelinePoints(timelineBuckets, range, () => 0)) {
      const key = toPeriodKey(point.date, rollup, firstDayOfWeek)
      if (keys[keys.length - 1] !== key) keys.push(key)
    }

    return keys
  }, [firstDayOfWeek, range, rollup, timelineBuckets])
  const chartSeries = useMemo(
    () =>
      rollup === 'total'
        ? buildTotalChartSeries({ buckets: exploreBuckets, other: exploreOther }, chartMetric)
        : buildChartSeries(exploreTimelineRows, periodKeys, {
            rollup,
            metric: chartMetric,
            currency: costCurrency,
            topCount,
            firstDayOfWeek
          }),
    [
      chartMetric,
      costCurrency,
      exploreBuckets,
      exploreOther,
      exploreTimelineRows,
      firstDayOfWeek,
      periodKeys,
      rollup,
      topCount
    ]
  )
  const formatChartValue = useCallback(
    (value: number) =>
      chartMetric === 'cost'
        ? formatCost(value, rollup === 'total' ? exploreTotals.costCurrency : costCurrency)
        : formatCompactNumber(value),
    [chartMetric, costCurrency, exploreTotals.costCurrency, rollup]
  )
  const formatPeriod = useCallback(
    (periodKey: string) => {
      if (rollup === 'monthly') return monthFormatter.format(parseDateKey(periodKey))
      if (rollup === 'weekly') {
        const start = parseDateKey(periodKey)
        const end = parseDateKey(periodKey)
        end.setDate(end.getDate() + 6)
        const clippedStart = new Date(Math.max(start.getTime(), range.from))
        const clippedEnd = new Date(Math.min(end.getTime(), range.to))
        return `${dateFormatter.format(clippedStart)} – ${dateFormatter.format(clippedEnd)}`
      }
      return dateFormatter.format(parseDateKey(periodKey))
    },
    [dateFormatter, monthFormatter, range.from, range.to, rollup]
  )
  const tooltip = {
    valueFormatter: (value: unknown) => formatChartValue(Number(value))
  }
  const isEmpty = periodKeys.length === 0 || chartSeries.every((series) => series.total <= 0)

  const isLoading = rollup === 'total' ? exploreStatsLoading : exploreTimelineLoading
  const [selectedPiePeriodKey, setSelectedPiePeriodKey] = useState<string | undefined>()
  const activePieIndex = useMemo(() => {
    if (rollup === 'total' || chartType !== 'pie') return 0
    if (selectedPiePeriodKey) {
      const selectedIndex = periodKeys.indexOf(selectedPiePeriodKey)
      if (selectedIndex >= 0) return selectedIndex
    }
    let index = Math.max(0, periodKeys.length - 1)
    while (index > 0 && chartSeries.every((series) => (series.values[index] ?? 0) <= 0)) {
      index -= 1
    }
    return index
  }, [chartSeries, chartType, periodKeys, rollup, selectedPiePeriodKey])
  const handlePieTimelineChange = useCallback(
    (index: number) => {
      const nextPeriodKey = periodKeys[index]
      if (nextPeriodKey) setSelectedPiePeriodKey(nextPeriodKey)
    },
    [periodKeys]
  )

  const handlePointClick = useCallback(
    (params: ChartClickParams) => {
      if (!onSelectPoint) return
      if (rollup === 'total') {
        const seriesItem = chartSeries[params.dataIndex]
        if (!seriesItem?.identity) return
        onSelectPoint({
          identity: seriesItem.identity,
          selectionKey: `total:${seriesItem.key}`
        })
        return
      }

      const seriesItem =
        chartType === 'pie'
          ? chartSeries[params.dataIndex]
          : params.seriesId !== undefined
            ? chartSeries.find((item) => item.key === params.seriesId)
            : params.seriesIndex !== undefined
              ? chartSeries[params.seriesIndex]
              : undefined
      const periodIndex = chartType === 'pie' ? (params.timelineIndex ?? activePieIndex) : params.dataIndex
      const periodKey = periodKeys[periodIndex]
      if (!seriesItem || !periodKey) return

      onSelectPoint({
        periodKey,
        periodLabel: formatPeriod(periodKey),
        identity: seriesItem.identity,
        selectionKey: `${periodKey}:${seriesItem.key}`
      })
    },
    [activePieIndex, chartSeries, chartType, formatPeriod, onSelectPoint, periodKeys, rollup]
  )
  const chartClickHandler = onSelectPoint ? handlePointClick : undefined

  const error = rollup === 'total' ? exploreStatsError : exploreTimelineError
  if (error) {
    return (
      <div role="alert">
        <EmptyState compact icon={CircleAlert} title={t('common.error')} />
      </div>
    )
  }

  if (rollup !== 'total' && !isLoading && isEmpty) {
    return (
      <EmptyState
        compact
        title={t('settings.usage.explore.noBreakdown')}
        description={t('settings.usage.explore.noBreakdownDescription')}
      />
    )
  }

  const names = makeUniqueNames(
    chartSeries.map((item) => (item.identity ? getBucketLabel(item.identity) : t('common.other')))
  )

  if (rollup === 'total') {
    return (
      <div className="min-w-0 p-3">
        {isLoading ? (
          <Skeleton className="h-80 rounded-md" />
        ) : (
          <>
            <div className="mb-3 text-center">
              <p className="text-muted-foreground text-sm">
                {t('settings.usage.rollup.total')} · {t(METRIC_LABEL_KEYS[chartMetric])}
              </p>
              <output
                aria-label={`${t('settings.usage.rollup.total')} · ${t(METRIC_LABEL_KEYS[chartMetric])}`}
                className="block font-medium text-2xl tabular-nums">
                {formatChartValue(getMetricValue(exploreTotals, chartMetric))}
              </output>
              <p className="text-foreground-tertiary text-xs">
                {dateFormatter.format(range.from)} – {dateFormatter.format(range.to)}
              </p>
            </div>
            <Suspense fallback={<Skeleton className="h-80 rounded-md" />}>
              {isEmpty ? (
                <EmptyState
                  compact
                  title={t('settings.usage.explore.noBreakdown')}
                  description={t('settings.usage.explore.noBreakdownDescription')}
                />
              ) : chartType === 'pie' ? (
                <Chart
                  type="pie"
                  ariaLabel={t(CHART_TYPE_LABEL_KEYS.pie)}
                  className="h-80"
                  data={chartSeries.map((item, index) => ({ name: names[index], value: item.total }))}
                  onDataPointClick={chartClickHandler}
                  option={{ tooltip, legend: {} }}
                />
              ) : (
                <Chart
                  type="bar"
                  ariaLabel={t(CHART_TYPE_LABEL_KEYS.bar)}
                  className="h-80"
                  categories={names}
                  onDataPointClick={chartClickHandler}
                  series={[{ name: t(METRIC_LABEL_KEYS[chartMetric]), values: chartSeries.map((item) => item.total) }]}
                  option={{
                    tooltip,
                    yAxis: {
                      minInterval: chartMetric === 'cost' ? undefined : 1,
                      axisLabel: { formatter: (value: number) => formatChartValue(value) }
                    }
                  }}
                />
              )}
            </Suspense>
          </>
        )}
      </div>
    )
  }

  if (chartType === 'pie') {
    const frames = periodKeys.map((periodKey, periodIndex) => ({
      label: formatPeriod(periodKey),
      data: chartSeries.map((item, seriesIndex) => ({
        name: names[seriesIndex],
        value: item.values[periodIndex] ?? 0
      }))
    }))
    const activeFrame = frames[activePieIndex]
    const emptyFrame = activeFrame && activeFrame.data.every((item) => item.value <= 0) ? activeFrame : undefined

    return (
      <div className="min-w-0 p-3">
        <Suspense fallback={<Skeleton className="h-80 rounded-md" />}>
          <div className="relative">
            <Chart
              type="pie"
              ariaLabel={t(CHART_TYPE_LABEL_KEYS.pie)}
              className="h-80"
              data={activeFrame?.data ?? []}
              emptyLabel={emptyFrame ? '' : undefined}
              loading={exploreTimelineLoading}
              loadingLabel={t('settings.usage.explore.loading')}
              onDataPointClick={chartClickHandler}
              onTimelineChange={handlePieTimelineChange}
              timeline={{ currentIndex: activePieIndex, frames }}
              option={{ tooltip, legend: {} }}
            />
            {!exploreTimelineLoading && emptyFrame && (
              <EmptyState
                compact
                className="pointer-events-none absolute inset-x-0 top-0 bottom-20 py-0"
                title={t('settings.usage.explore.noBreakdown')}
                description={emptyFrame.label}
              />
            )}
          </div>
        </Suspense>
      </div>
    )
  }

  const series = chartSeries.map((item, index) => ({
    id: item.key,
    name: names[index],
    values: item.values
  }))

  return (
    <div className="min-w-0 p-3">
      <Suspense fallback={<Skeleton className="h-80 rounded-md" />}>
        <Chart
          type={chartType}
          ariaLabel={t(CHART_TYPE_LABEL_KEYS[chartType])}
          categories={periodKeys.map(formatPeriod)}
          className="h-80"
          loading={exploreTimelineLoading}
          loadingLabel={t('settings.usage.explore.loading')}
          onDataPointClick={chartClickHandler}
          series={series}
          sortLegendOnHover={sortLegendOnHover}
          stack="total"
          visibleCategoryCount={rollup === 'daily' ? 30 : 16}
          option={{
            tooltip,
            legend: {},
            xAxis: { axisPointer: { type: chartType === 'bar' ? 'shadow' : 'line' } },
            yAxis: {
              minInterval: chartMetric === 'cost' ? undefined : 1,
              axisLabel: { formatter: (value: number) => formatChartValue(value) }
            }
          }}
        />
      </Suspense>
    </div>
  )
})
