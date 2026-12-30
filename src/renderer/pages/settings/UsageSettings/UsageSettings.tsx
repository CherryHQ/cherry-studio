import { ArrowLeft, ChartColumn, ChartLine, ChartPie, ChevronRight, CircleAlert, type LucideIcon } from 'lucide-react'
import { type Dispatch, memo, type SetStateAction, useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ButtonGroup,
  EmptyState,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton
} from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useCherryCloudModelAvailability } from '@renderer/hooks/useCherryCloudModelAvailability'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { useCurrentDayStart } from '@renderer/hooks/useCurrentDayStart'
import { useProviders } from '@renderer/hooks/useProvider'
import { toast } from '@renderer/services/toast'
import { formatCompactNumber } from '@renderer/utils/number'
import { cn } from '@renderer/utils/style'
import type {
  AiUsageRecordGroupFilter,
  AiUsageRecordGroupIdentity,
  AiUsageRecordListSortBy,
  AiUsageRecordScope,
  AiUsageRecordStatsBucket
} from '@shared/data/api/schemas/aiUsageRecords'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import { CURRENCY, type Currency } from '@shared/data/types/model'

import { LocalAgentUsage } from './LocalAgentUsage'
import {
  type BoundedTimeRange,
  CHART_TYPE_KEYS,
  CHART_TYPE_LABEL_KEYS,
  displayModelId,
  getCacheUsageMetrics,
  getLongestStreak,
  getMetricValue,
  getRatioChange,
  getTimelineSeries,
  getUsageMetricLabelKey,
  getWindowRange,
  GROUP_BY_KEYS,
  GROUP_BY_LABEL_KEYS,
  METRIC_KEYS,
  rangeFromPeriodKey,
  ROLLUP_KEYS,
  ROLLUP_LABEL_KEYS,
  SCOPE_KEYS,
  SCOPE_LABEL_KEYS,
  TOP_COUNT_KEYS,
  toQueryRange,
  toUsageEntryGroupFilter,
  type UsageChartType,
  type UsageTopCount,
  WINDOW_KEYS,
  WINDOW_LABEL_KEYS
} from './usageAnalytics'
import { formatCost, parseDateKey } from './usageDisplay'
import { type UsageChartPointSelection, UsageDistributionChart } from './UsageDistributionChart'
import { UsageEntriesTable } from './UsageEntriesTable'
import { createCherryCloudModelFreeClassifier, exportUsageRecords, type UsageExportFormat } from './usageExport'
import { UsageExportMenu } from './UsageExportMenu'
import UsageHeatmap from './UsageHeatmap'
import {
  InsightCell,
  MetricCell,
  MetricStripSkeleton,
  UsageControlRow,
  UsageModelLabel,
  UsagePanel,
  UsagePanelHeader,
  UsageResponsiveShell,
  UsageSection,
  UsageSectionHeader,
  UsageSectionTitle
} from './UsageSettingsPrimitives'
import { useUsageData, useUsageEntriesData } from './useUsageData'

type UsageApiKeyStatsBucket = Extract<AiUsageRecordStatsBucket, { groupBy: 'apiKey' }>
type UsageApiKeyDisplay = Pick<
  UsageApiKeyStatsBucket,
  'apiKeyId' | 'apiKeyLabel' | 'apiKeyMasked' | 'apiKeyAttribution' | 'authMethod'
>

const logger = loggerService.withContext('UsageSettings')

const CHART_TYPE_ICONS: Record<UsageChartType, LucideIcon> = {
  bar: ChartColumn,
  line: ChartLine,
  pie: ChartPie
}

interface UsageEntryFilter {
  selectionKey: string
  windowScope: string
  range?: BoundedTimeRange
  groupFilter?: AiUsageRecordGroupFilter
  label: string
}

type ProviderLookup = ReadonlyMap<string, { name: string }>
type UsageGroupBy = (typeof GROUP_BY_KEYS)[number]
type UsageRollup = (typeof ROLLUP_KEYS)[number]

function resolveProviderInfo(providerMap: ProviderLookup, id: string, snapshotName?: string | null) {
  if (id.startsWith('local-agent:')) {
    const preset = getLocalAgentPreset(id.slice('local-agent:'.length))
    return { id, name: preset?.name ?? snapshotName ?? id }
  }
  const provider = providerMap.get(id)
  return { id, name: snapshotName ?? provider?.name ?? id }
}

function formatApiKeyLabel(apiKey: UsageApiKeyDisplay, t: ReturnType<typeof useTranslation>['t']): string {
  if (apiKey.apiKeyAttribution === 'auth') {
    return apiKey.authMethod
      ? `${t('settings.usage.cards.providerAuth')} · ${apiKey.authMethod}`
      : t('settings.usage.cards.providerAuth')
  }

  if (!apiKey.apiKeyId) {
    return t('settings.usage.cards.unattributedApiKey')
  }

  const keyLabel = apiKey.apiKeyLabel || apiKey.apiKeyMasked || apiKey.apiKeyId
  const attributionLabel =
    apiKey.apiKeyAttribution === 'matched'
      ? t('settings.usage.cards.matchedApiKey')
      : t('settings.usage.cards.explicitApiKey')
  return `${keyLabel} · ${attributionLabel}`
}

function formatSourceLabel(bucket: AiUsageRecordGroupIdentity, t: ReturnType<typeof useTranslation>['t']): string {
  if (!bucket.sourceType || !bucket.sourceId) {
    return t('settings.usage.cards.unattributedSource')
  }

  return bucket.sourceName || bucket.sourceId
}

function formatBucketLabel(
  bucket: AiUsageRecordGroupIdentity,
  groupBy: UsageGroupBy,
  providerMap: ProviderLookup,
  t: ReturnType<typeof useTranslation>['t']
): string {
  if (groupBy === 'provider') {
    return resolveProviderInfo(providerMap, bucket.providerId ?? '', bucket.providerName).name
  }

  if (groupBy === 'model') {
    const modelName = displayModelId(bucket.modelId)
    return modelName || t('settings.usage.cards.none')
  }

  if (groupBy === 'source') {
    return formatSourceLabel(bucket, t)
  }

  return formatApiKeyLabel(
    {
      apiKeyId: bucket.apiKeyId ?? null,
      apiKeyLabel: bucket.apiKeyLabel ?? null,
      apiKeyMasked: bucket.apiKeyMasked ?? null,
      apiKeyAttribution: bucket.apiKeyAttribution ?? 'unknown',
      authMethod: bucket.authMethod ?? null
    },
    t
  )
}

interface UsageSettingsDeps {
  groupBy: UsageGroupBy
  isExportingOverview: boolean
  providerMap: ProviderLookup
  rollup: UsageRollup
  setActiveView: Dispatch<SetStateAction<'overview' | 'requests'>>
  setEntryFilter: Dispatch<SetStateAction<UsageEntryFilter | undefined>>
  setIsExportingOverview: Dispatch<SetStateAction<boolean>>
  t: ReturnType<typeof useTranslation>['t']
  usageScope: AiUsageRecordScope
  windowRange: BoundedTimeRange
  windowScope: string
}

function createUsageSettingsActions(depsRef: { current: UsageSettingsDeps }) {
  return {
    handleBackToOverview: () => {
      depsRef.current.setEntryFilter(undefined)
      depsRef.current.setActiveView('overview')
    },
    handleClearEntryFilter: () => {
      depsRef.current.setEntryFilter(undefined)
    },
    handleExportOverview: async (format: UsageExportFormat) => {
      const { isExportingOverview, providerMap, setIsExportingOverview, t, usageScope, windowRange } = depsRef.current
      if (isExportingOverview) return
      setIsExportingOverview(true)
      try {
        const result = await exportUsageRecords({
          format,
          query: {
            sortBy: 'createdAt',
            sortOrder: 'desc',
            scope: usageScope,
            ...toQueryRange(windowRange)
          },
          t,
          getProviderInfo: (id, snapshotName) => resolveProviderInfo(providerMap, id, snapshotName)
        })
        if (result.savedPath) {
          toast.success(t('settings.usage.export.success', { count: result.count }))
        }
      } catch (err) {
        logger.error('Failed to export usage overview records', err as Error)
        toast.error(t('settings.usage.export.failed'))
      } finally {
        setIsExportingOverview(false)
      }
    },
    handleSelectChartPoint: (selection: UsageChartPointSelection) => {
      const { groupBy, providerMap, rollup, setActiveView, setEntryFilter, t, windowRange, windowScope } =
        depsRef.current
      const range = selection.periodKey ? rangeFromPeriodKey(selection.periodKey, rollup, windowRange) : undefined
      const groupFilter = selection.identity ? toUsageEntryGroupFilter(groupBy, selection.identity) : undefined
      const groupLabel = selection.identity ? formatBucketLabel(selection.identity, groupBy, providerMap, t) : undefined
      const label = [selection.periodLabel, groupLabel].filter(Boolean).join(' · ')
      if (!range && !groupFilter) return
      setEntryFilter({
        selectionKey: selection.selectionKey,
        windowScope,
        range,
        groupFilter,
        label
      })
      setActiveView('requests')
    }
  }
}

const UsageEntriesSection = memo(function UsageEntriesSection({
  range,
  scope,
  currency,
  groupFilter,
  activeFilterLabel,
  onClearFilter,
  getProviderInfo,
  dateFormatter,
  timeFormatter
}: {
  range: BoundedTimeRange
  scope: AiUsageRecordScope
  currency: Currency | undefined
  groupFilter?: AiUsageRecordGroupFilter
  activeFilterLabel?: string
  onClearFilter?: () => void
  getProviderInfo: (id: string, snapshotName?: string | null) => { id: string; name: string }
  dateFormatter: Intl.DateTimeFormat
  timeFormatter: Intl.DateTimeFormat
}) {
  const { t } = useTranslation()
  const [sortBy, setSortBy] = usePersistCache('settings.usage.entry_sort_by')
  const [sortOrder, setSortOrder] = usePersistCache('settings.usage.entry_sort_order')
  const [isExporting, setIsExporting] = useState(false)
  const { entries, total, isLoading, isRefreshing, error, hasNext, loadNext, retryLoadMore } = useUsageEntriesData({
    windowRange: range,
    scope,
    currency,
    sortBy,
    sortOrder,
    groupFilter
  })
  const hasUnresolvedCherryCloudEntries = useMemo(
    () =>
      entries.some(
        (entry) =>
          entry.costSource !== 'provider' &&
          entry.pricingSnapshot?.isFreeQuota === undefined &&
          entry.providerId !== null &&
          isManagedCherryCloudModel(entry.providerId)
      ),
    [entries]
  )
  useCherryCloudModelAvailability(hasUnresolvedCherryCloudEntries)
  const { receipt } = useCherryCloudReceipt(hasUnresolvedCherryCloudEntries)
  const isCherryCloudModelFree = useMemo(() => createCherryCloudModelFreeClassifier(receipt), [receipt])
  const handleSort = (nextSortBy: AiUsageRecordListSortBy) => {
    setSortOrder((currentOrder) => (sortBy === nextSortBy && currentOrder === 'desc' ? 'asc' : 'desc'))
    setSortBy(nextSortBy)
  }
  const handleExport = useCallback(
    async (format: UsageExportFormat) => {
      if (isExporting) return
      setIsExporting(true)
      try {
        const result = await exportUsageRecords({
          format,
          query: {
            sortBy,
            sortOrder,
            scope,
            ...(sortBy === 'cost' ? { costCurrency: currency ?? CURRENCY.USD } : {}),
            ...groupFilter,
            ...toQueryRange(range)
          },
          t,
          getProviderInfo,
          isCherryCloudModelFree
        })
        if (result.savedPath) {
          toast.success(t('settings.usage.export.success', { count: result.count }))
        }
      } catch (err) {
        logger.error('Failed to export usage records', err as Error)
        toast.error(t('settings.usage.export.failed'))
      } finally {
        setIsExporting(false)
      }
    },
    [currency, getProviderInfo, groupFilter, isCherryCloudModelFree, isExporting, range, scope, sortBy, sortOrder, t]
  )

  return (
    <UsageEntriesTable
      entries={entries}
      entryTotal={total}
      isLoading={isLoading}
      isRefreshing={isRefreshing}
      error={error}
      hasNextPage={hasNext}
      sortBy={sortBy}
      sortOrder={sortOrder}
      onSort={handleSort}
      onLoadNext={loadNext}
      onRetryLoadMore={retryLoadMore}
      getProviderInfo={getProviderInfo}
      dateFormatter={dateFormatter}
      timeFormatter={timeFormatter}
      activeFilterLabel={activeFilterLabel}
      onClearFilter={onClearFilter}
      isCherryCloudModelFree={isCherryCloudModelFree}
      hideTitle
      onExport={(format) => {
        void handleExport(format)
      }}
      isExporting={isExporting}
    />
  )
})

function UsageSettings() {
  const { t, i18n } = useTranslation()
  const [windowKey, setWindowKey] = usePersistCache('settings.usage.window')
  const [rawUsageScope, setUsageScope] = usePersistCache('settings.usage.scope')
  const usageScope: AiUsageRecordScope = rawUsageScope === 'local-agent' ? 'local-agent' : 'provider'
  const isLocalAgentScope = usageScope === 'local-agent'
  const [groupBy, setGroupBy] = usePersistCache('settings.usage.group_by')
  const [chartMetric, setChartMetric] = usePersistCache('settings.usage.chart_metric')
  const [selectedChartType, setSelectedChartType] = usePersistCache('settings.usage.chart_type')
  const [rollup, setRollup] = usePersistCache('settings.usage.rollup')
  const [topCount, setTopCount] = usePersistCache('settings.usage.top_count')
  const [persistedCurrency, setSelectedCurrency] = usePersistCache('settings.usage.currency')
  // Drill-down filter and secondary view are session-scoped: restoring a past date would reopen on an empty range.
  const [activeView, setActiveView] = useState<'overview' | 'requests'>('overview')
  const [entryFilter, setEntryFilter] = useState<UsageEntryFilter | undefined>()
  const [isExportingOverview, setIsExportingOverview] = useState(false)
  const selectedCurrency = persistedCurrency ?? undefined
  const chartType: UsageChartType =
    selectedChartType === 'pie' ? 'pie' : selectedChartType === 'line' && rollup !== 'total' ? 'line' : 'bar'

  const today = useCurrentDayStart()
  const windowRange = useMemo(() => getWindowRange(windowKey, today), [windowKey, today])
  const windowScope = `${windowRange.from}:${windowRange.to}:${usageScope}`
  if (entryFilter && entryFilter.windowScope !== windowScope) {
    setEntryFilter(undefined)
  }
  const previousWindowRange = useMemo(
    () => getWindowRange(windowKey, windowRange.from - 1),
    [windowKey, windowRange.from]
  )

  const { providers } = useProviders()
  const providerMap = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers])

  const {
    costTotals,
    costCurrency,
    timelineBuckets,
    overviewBuckets,
    exploreTimelineRows,
    exploreBuckets,
    exploreOther,
    exploreStatsLoading,
    exploreStatsError,
    overviewTotals,
    previousOverviewTotals,
    exploreTotals,
    timelineLoading,
    overviewLoading,
    timelineError,
    overviewError,
    refetchOverview,
    exploreTimelineError,
    exploreTimelineLoading
  } = useUsageData({
    windowRange,
    previousWindowRange,
    scope: usageScope,
    groupBy,
    chartMetric,
    rollup,
    topCount,
    selectedCurrency
  })

  const activeDateKeys = useMemo(
    () =>
      timelineBuckets
        .filter((bucket) => (isLocalAgentScope ? bucket.turnCount > 0 : bucket.requestCount > 0))
        .map((bucket) => bucket.date),
    [isLocalAgentScope, timelineBuckets]
  )
  const totalTokens = overviewTotals.totalTokens
  const totalRequests = overviewTotals.requestCount
  const totalTurns = overviewTotals.turnCount
  const totalActivity = isLocalAgentScope ? totalTurns : totalRequests
  const previousTotalTokens = previousOverviewTotals.totalTokens
  const previousTotalRequests = previousOverviewTotals.requestCount
  const previousTotalTurns = previousOverviewTotals.turnCount
  const previousTotalActivity = isLocalAgentScope ? previousTotalTurns : previousTotalRequests
  const activeDays = activeDateKeys.length
  const longestStreak = useMemo(() => getLongestStreak(activeDateKeys), [activeDateKeys])
  const cacheMetrics = useMemo(() => getCacheUsageMetrics([overviewTotals]), [overviewTotals])
  const previousCacheMetrics = useMemo(() => getCacheUsageMetrics([previousOverviewTotals]), [previousOverviewTotals])
  const totalCost = costCurrency ? overviewTotals.totalCost : undefined
  const previousTotalCost = costCurrency ? previousOverviewTotals.totalCost : undefined
  const costTrendValues = useMemo(
    () => getTimelineSeries(timelineBuckets, windowRange, (bucket) => bucket.totalCost),
    [timelineBuckets, windowRange]
  )
  const requestTrendValues = useMemo(
    () =>
      getTimelineSeries(timelineBuckets, windowRange, (bucket) =>
        isLocalAgentScope ? bucket.turnCount : bucket.requestCount
      ),
    [isLocalAgentScope, timelineBuckets, windowRange]
  )
  const tokenTrendValues = useMemo(
    () => getTimelineSeries(timelineBuckets, windowRange, (bucket) => bucket.totalTokens),
    [timelineBuckets, windowRange]
  )
  const cacheHitRateTrendValues = useMemo(
    () =>
      getTimelineSeries(timelineBuckets, windowRange, (bucket) => {
        const observableTokens = bucket.totalNoCacheTokens + bucket.totalCacheReadTokens + bucket.totalCacheWriteTokens
        return observableTokens > 0 ? bucket.totalCacheReadTokens / observableTokens : 0
      }),
    [timelineBuckets, windowRange]
  )
  const cacheHitRateDelta =
    cacheMetrics.hitRate !== undefined && previousCacheMetrics.hitRate !== undefined
      ? cacheMetrics.hitRate - previousCacheMetrics.hitRate
      : undefined
  const peakDay = useMemo(
    () =>
      timelineBuckets.reduce<(typeof timelineBuckets)[number] | undefined>(
        (best, bucket) => (!best || bucket.totalTokens > best.totalTokens ? bucket : best),
        undefined
      ),
    [timelineBuckets]
  )
  const topModel = useMemo(
    () =>
      overviewBuckets
        .filter(
          (bucket): bucket is Extract<AiUsageRecordStatsBucket, { groupBy: 'model' }> => bucket.groupBy === 'model'
        )
        .reduce<Extract<AiUsageRecordStatsBucket, { groupBy: 'model' }> | undefined>(
          (best, bucket) => (!best || bucket.totalTokens > best.totalTokens ? bucket : best),
          undefined
        ),
    [overviewBuckets]
  )

  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'short', day: 'numeric' }),
    [i18n.language]
  )
  const monthFormatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'short' }),
    [i18n.language]
  )
  const percentFormatter = useMemo(
    () =>
      new Intl.NumberFormat(i18n.language, {
        style: 'percent',
        maximumFractionDigits: 1,
        signDisplay: 'exceptZero'
      }),
    [i18n.language]
  )
  const hitRateFormatter = useMemo(
    () =>
      new Intl.NumberFormat(i18n.language, {
        style: 'percent',
        minimumFractionDigits: 1,
        maximumFractionDigits: 1
      }),
    [i18n.language]
  )
  const formatDelta = useCallback((value: number) => percentFormatter.format(value), [percentFormatter])
  const entryDateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        month: 'short',
        day: 'numeric'
      }),
    [i18n.language]
  )
  const entryTimeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        hour: '2-digit',
        minute: '2-digit'
      }),
    [i18n.language]
  )

  const windowOptions = useMemo(
    () =>
      WINDOW_KEYS.map((value) => ({
        value,
        label: t(WINDOW_LABEL_KEYS[value])
      })),
    [t]
  )
  const scopeOptions = useMemo(
    () =>
      SCOPE_KEYS.map((value) => ({
        value,
        label: t(SCOPE_LABEL_KEYS[value])
      })),
    [t]
  )
  const groupByOptions = useMemo(
    () =>
      GROUP_BY_KEYS.map((value) => ({
        value,
        label: t(GROUP_BY_LABEL_KEYS[value])
      })),
    [t]
  )
  const metricOptions = useMemo(
    () =>
      METRIC_KEYS.map((value) => ({
        value,
        label: t(getUsageMetricLabelKey(value, usageScope))
      })),
    [t, usageScope]
  )
  const activeMetricLabel = t(getUsageMetricLabelKey(chartMetric, usageScope))
  const currencyOptions = useMemo(
    () => costTotals.map((item) => ({ value: item.currency, label: item.currency })),
    [costTotals]
  )
  const rollupOptions = useMemo(
    () =>
      ROLLUP_KEYS.map((value) => ({
        value,
        label: t(ROLLUP_LABEL_KEYS[value])
      })),
    [t]
  )
  const topCountOptions = useMemo(
    () => TOP_COUNT_KEYS.map((value) => ({ value: String(value), label: String(value) })),
    []
  )
  const chartTypeOptions = useMemo(
    () => CHART_TYPE_KEYS.map((value) => ({ value, label: t(CHART_TYPE_LABEL_KEYS[value]) })),
    [t]
  )

  const hasUsage =
    totalActivity > 0 ||
    timelineBuckets.some((bucket) => (isLocalAgentScope ? bucket.turnCount > 0 : bucket.requestCount > 0))
  // Explore refetches must not blank the window-scoped cards;
  // the distribution chart renders its own skeleton.
  const isInitialLoading = timelineLoading || overviewLoading
  const hasOverviewError = Boolean((overviewError || timelineError) && !isInitialLoading)
  const totalExploreMetric = getMetricValue(exploreTotals, chartMetric)

  const getProviderInfo = useCallback(
    (id: string, snapshotName?: string | null) => resolveProviderInfo(providerMap, id, snapshotName),
    [providerMap]
  )
  const getBucketLabel = useCallback(
    (bucket: AiUsageRecordGroupIdentity) => formatBucketLabel(bucket, groupBy, providerMap, t),
    [groupBy, providerMap, t]
  )

  const [depsRef] = useState<{ current: UsageSettingsDeps }>(() => ({
    current: {
      groupBy,
      isExportingOverview,
      providerMap,
      rollup,
      setActiveView,
      setEntryFilter,
      setIsExportingOverview,
      t,
      usageScope,
      windowRange,
      windowScope
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      groupBy,
      isExportingOverview,
      providerMap,
      rollup,
      setActiveView,
      setEntryFilter,
      setIsExportingOverview,
      t,
      usageScope,
      windowRange,
      windowScope
    }
  }, [depsRef, groupBy, isExportingOverview, providerMap, rollup, t, usageScope, windowRange, windowScope])
  const [actions] = useState(() => createUsageSettingsActions(depsRef))

  const formatChartValue = (value: number) =>
    chartMetric === 'cost' ? formatCost(value, exploreTotals.costCurrency) : formatCompactNumber(value)

  const headerActions = (
    <>
      <SegmentedControl
        aria-label={t('settings.usage.scope.label')}
        options={scopeOptions}
        value={usageScope}
        onValueChange={setUsageScope}
        size="sm"
      />
      {currencyOptions.length > 1 && (
        <SegmentedControl
          aria-label={t('settings.usage.currency')}
          options={currencyOptions}
          value={costCurrency}
          onValueChange={setSelectedCurrency}
          size="sm"
        />
      )}
      <SegmentedControl options={windowOptions} value={windowKey} onValueChange={setWindowKey} size="sm" />
    </>
  )

  const secondaryEntriesTitle = t(isLocalAgentScope ? 'settings.usage.local.turns' : 'settings.usage.explore.entries')

  if (activeView === 'requests') {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <UsageResponsiveShell key="requests">
          <div className="flex flex-col gap-3">
            <div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="-ml-2 gap-1.5 text-muted-foreground hover:text-foreground"
                onClick={actions.handleBackToOverview}>
                <ArrowLeft className="size-4" />
                {t('common.back')}
              </Button>
            </div>
            <SettingsPageHeader
              className="mb-0 pl-0"
              title={secondaryEntriesTitle}
              description={`${t(WINDOW_LABEL_KEYS[windowKey])} · ${t(SCOPE_LABEL_KEYS[usageScope])}`}
              action={headerActions}
            />
          </div>
          <UsageEntriesSection
            range={entryFilter?.range ?? windowRange}
            scope={usageScope}
            currency={costCurrency}
            groupFilter={entryFilter?.groupFilter}
            activeFilterLabel={entryFilter?.label}
            onClearFilter={actions.handleClearEntryFilter}
            getProviderInfo={getProviderInfo}
            dateFormatter={entryDateFormatter}
            timeFormatter={entryTimeFormatter}
          />
        </UsageResponsiveShell>
      </div>
    )
  }

  const overviewEntryCount = overviewTotals.recordCount || totalActivity
  const summaryDescription = isLocalAgentScope
    ? t('settings.usage.summaryLocalAgent', {
        window: t(WINDOW_LABEL_KEYS[windowKey]),
        tokens: formatCompactNumber(totalTokens),
        turns: formatCompactNumber(totalTurns)
      })
    : t('settings.usage.summary', {
        window: t(WINDOW_LABEL_KEYS[windowKey]),
        tokens: formatCompactNumber(totalTokens),
        requests: formatCompactNumber(totalRequests)
      })
  const activityCardLabel = isLocalAgentScope
    ? t('settings.usage.local.totalTurns')
    : t('settings.usage.cards.totalRequests')
  const activityCardValue = totalActivity
  const previousActivityCardValue = previousTotalActivity
  const dailyAverageHelper = isLocalAgentScope
    ? t('settings.usage.tooltip.turns', { count: totalTurns })
    : t('settings.usage.tooltip.requests', { count: totalRequests })

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <UsageResponsiveShell key="overview">
        <div id="setting-usage-overview" className="scroll-mt-6">
          <SettingsPageHeader
            className="mb-0 pl-0"
            title={t('settings.usage.overview.title')}
            description={hasOverviewError ? t(WINDOW_LABEL_KEYS[windowKey]) : summaryDescription}
            action={headerActions}
          />
        </div>

        <UsageSection>
          <UsagePanel>
            {isInitialLoading ? (
              <MetricStripSkeleton />
            ) : hasOverviewError ? (
              <div className="p-4" role="alert">
                <EmptyState
                  compact
                  icon={CircleAlert}
                  title={t('common.error')}
                  actionLabel={t('common.retry')}
                  onAction={refetchOverview}
                />
              </div>
            ) : (
              <div
                className={cn(
                  'grid min-w-0 grid-cols-1 gap-px bg-border @[560px]/usage:grid-cols-2 @[900px]/usage:grid-cols-4',
                  hasUsage && 'border-b border-border'
                )}>
                <MetricCell
                  label={t('settings.usage.cards.totalCost')}
                  helper={t('settings.usage.cards.costDisclosure')}
                  trendValues={costTrendValues}
                  delta={getRatioChange(totalCost, previousTotalCost)}
                  deltaLabel={t('settings.usage.cards.lastPeriod')}
                  formatDelta={formatDelta}
                  value={totalCost !== undefined ? formatCost(totalCost, costCurrency) : t('settings.usage.cards.none')}
                />
                <MetricCell
                  label={activityCardLabel}
                  trendValues={requestTrendValues}
                  delta={getRatioChange(activityCardValue, previousActivityCardValue)}
                  deltaLabel={t('settings.usage.cards.lastPeriod')}
                  formatDelta={formatDelta}
                  value={formatCompactNumber(activityCardValue)}
                />
                <MetricCell
                  label={t('settings.usage.cards.totalTokens')}
                  trendValues={tokenTrendValues}
                  delta={getRatioChange(totalTokens, previousTotalTokens)}
                  deltaLabel={t('settings.usage.cards.lastPeriod')}
                  formatDelta={formatDelta}
                  value={formatCompactNumber(totalTokens)}
                />
                <MetricCell
                  label={t('settings.usage.cards.cacheHitRate')}
                  trendValues={cacheHitRateTrendValues}
                  delta={cacheHitRateDelta}
                  deltaLabel={t('settings.usage.cards.lastPeriod')}
                  formatDelta={formatDelta}
                  value={
                    cacheMetrics.hitRate !== undefined ? (
                      hitRateFormatter.format(cacheMetrics.hitRate)
                    ) : (
                      <span className="text-sm leading-5">{t('settings.usage.cards.cacheStartsWithNewRequests')}</span>
                    )
                  }
                  helper={
                    cacheMetrics.hitRate !== undefined
                      ? t('settings.usage.cards.cacheObservedTokens', {
                          tokens: formatCompactNumber(cacheMetrics.observableTokens)
                        })
                      : undefined
                  }
                />
              </div>
            )}

            {!isInitialLoading && !hasOverviewError && hasUsage && (
              <div className="grid min-w-0 grid-cols-1 gap-px bg-border @[560px]/usage:grid-cols-2 @[900px]/usage:grid-cols-4">
                <InsightCell
                  label={t('settings.usage.cards.activeDays')}
                  value={activeDays}
                  helper={t('settings.usage.cards.streak', { days: longestStreak })}
                />
                <InsightCell
                  label={t('settings.usage.cards.peakDay')}
                  value={peakDay ? formatCompactNumber(peakDay.totalTokens) : t('settings.usage.cards.none')}
                  helper={peakDay ? dateFormatter.format(parseDateKey(peakDay.date)) : undefined}
                />
                <InsightCell
                  label={t('settings.usage.cards.topModel')}
                  value={
                    topModel?.modelId ? (
                      <UsageModelLabel modelId={topModel.modelId} providerId={topModel.providerId ?? ''} size={16}>
                        {displayModelId(topModel.modelId)}
                      </UsageModelLabel>
                    ) : (
                      t('settings.usage.cards.none')
                    )
                  }
                  helper={topModel ? formatCompactNumber(topModel.totalTokens) : undefined}
                />
                <InsightCell
                  label={t('settings.usage.cards.dailyAverage')}
                  value={formatCompactNumber(activeDays > 0 ? totalTokens / activeDays : 0)}
                  helper={dailyAverageHelper}
                />
              </div>
            )}
          </UsagePanel>

          {!hasOverviewError && hasUsage && (
            <UsagePanel>
              <UsageHeatmap
                buckets={timelineBuckets}
                costCurrency={costCurrency}
                isLoading={timelineLoading}
                range={windowRange}
              />
            </UsagePanel>
          )}

          {!hasOverviewError && !hasUsage && !isInitialLoading && (
            <UsagePanel className="p-3 @[640px]/usage:p-4">
              <EmptyState
                compact
                title={t('settings.usage.empty.title')}
                description={t('settings.usage.empty.description')}
              />
            </UsagePanel>
          )}
        </UsageSection>

        <UsageSection className={cn((hasOverviewError || !hasUsage) && 'hidden')}>
          <UsageSectionHeader>
            <div className="min-w-0">
              <UsageSectionTitle>{t('settings.usage.explore.analysis')}</UsageSectionTitle>
              <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1 text-xs text-foreground-tertiary">
                <span>{t(WINDOW_LABEL_KEYS[windowKey])}</span>
                {exploreStatsError ? (
                  <span className="ml-1 text-muted-foreground">· {t('common.error')}</span>
                ) : exploreStatsLoading ? (
                  <Skeleton className="ml-1 h-3 w-12" />
                ) : (
                  <span className="ml-1 text-muted-foreground">· {formatChartValue(totalExploreMetric)}</span>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <UsageExportMenu
                disabled={overviewEntryCount === 0}
                isExporting={isExportingOverview}
                onExport={(format) => {
                  void actions.handleExportOverview(format)
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0 gap-1.5 text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setEntryFilter(undefined)
                  setActiveView('requests')
                }}>
                <span>{secondaryEntriesTitle}</span>
                <span className="text-foreground-tertiary tabular-nums">
                  · {t('settings.usage.explore.totalEntries', { count: overviewEntryCount })}
                </span>
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </UsageSectionHeader>

          <div className="flex min-w-0 flex-col gap-3">
            <UsagePanel>
              <UsagePanelHeader className="flex min-w-0 flex-wrap items-end gap-3">
                <UsageControlRow className="w-40" label={t('settings.usage.explore.groupBy')}>
                  <Select value={groupBy} onValueChange={(value) => setGroupBy(value as typeof groupBy)}>
                    <SelectTrigger size="sm" className="w-full" aria-label={t('settings.usage.explore.groupBy')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {groupByOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </UsageControlRow>
                <UsageControlRow className="w-32" label={t('settings.usage.explore.metric')}>
                  <Select value={chartMetric} onValueChange={(value) => setChartMetric(value as typeof chartMetric)}>
                    <SelectTrigger size="sm" className="w-full" aria-label={t('settings.usage.explore.metric')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {metricOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </UsageControlRow>
                <UsageControlRow className="w-24" label={t('settings.usage.explore.top')}>
                  <Select
                    value={String(topCount)}
                    onValueChange={(value) => setTopCount(Number(value) as UsageTopCount)}>
                    <SelectTrigger size="sm" className="w-full" aria-label={t('settings.usage.explore.top')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {topCountOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </UsageControlRow>
                <UsageControlRow className="@[760px]/usage:ml-auto" label={t('settings.usage.explore.chart')}>
                  <ButtonGroup attached={false} aria-label={t('settings.usage.explore.chart')}>
                    {chartTypeOptions.map((option) => {
                      const Icon = CHART_TYPE_ICONS[option.value]
                      const isActive = chartType === option.value

                      return (
                        <Button
                          key={option.value}
                          type="button"
                          variant={isActive ? 'secondary' : 'ghost'}
                          size="sm"
                          aria-pressed={isActive}
                          disabled={rollup === 'total' && option.value === 'line'}
                          onClick={() => setSelectedChartType(option.value)}>
                          <Icon className="size-3.5" />
                          {option.label}
                        </Button>
                      )
                    })}
                  </ButtonGroup>
                </UsageControlRow>
                <UsageControlRow label={t('settings.usage.explore.granularity')}>
                  <SegmentedControl options={rollupOptions} value={rollup} onValueChange={setRollup} size="sm" />
                </UsageControlRow>
              </UsagePanelHeader>
              <UsageDistributionChart
                sortLegendOnHover={groupBy === 'model' && rollup === 'daily'}
                range={windowRange}
                timelineBuckets={timelineBuckets}
                exploreTimelineRows={exploreTimelineRows}
                exploreBuckets={exploreBuckets}
                exploreOther={exploreOther}
                exploreTotals={exploreTotals}
                exploreStatsLoading={exploreStatsLoading}
                exploreStatsError={exploreStatsError}
                rollup={rollup}
                chartMetric={chartMetric}
                metricLabel={activeMetricLabel}
                chartType={chartType}
                topCount={topCount}
                costCurrency={costCurrency}
                exploreTimelineError={exploreTimelineError}
                exploreTimelineLoading={exploreTimelineLoading}
                dateFormatter={dateFormatter}
                monthFormatter={monthFormatter}
                getBucketLabel={getBucketLabel}
                onSelectPoint={actions.handleSelectChartPoint}
              />
            </UsagePanel>
          </div>
        </UsageSection>

        {isLocalAgentScope && <LocalAgentUsage range={windowRange} />}
      </UsageResponsiveShell>
    </div>
  )
}

export default UsageSettings
