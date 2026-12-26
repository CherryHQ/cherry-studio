import { debounce } from 'es-toolkit/compat'
import { useCallback, useEffect, useMemo, useRef } from 'react'

import { useDataChange, useInfiniteFlatItems, useInfiniteQuery, useQuery } from '@renderer/data/hooks/useDataApi'
import {
  AI_USAGE_CACHE_RATES_DEFAULT_GROUP_LIMIT,
  AI_USAGE_CACHE_RATES_DEFAULT_LIMIT_PER_GROUP,
  type AiUsageRecordGroupFilter,
  type AiUsageRecordListSortBy,
  type AiUsageRecordScope,
  type AiUsageRecordSortOrder,
  type AiUsageRecordStatsBucket
} from '@shared/data/api/schemas/aiUsageRecords'
import { CURRENCY, type Currency } from '@shared/data/types/model'

import {
  applyTimelineCurrency,
  type BoundedTimeRange,
  EMPTY_STATS_METRICS,
  EMPTY_TIMELINE_BUCKETS,
  type GroupByKey,
  selectCostTotal,
  toQueryRange,
  type UsageMetricKey,
  type UsageRollupKey
} from './usageAnalytics'

const ENTRY_PAGE_SIZE = 25
const USAGE_REFRESH_DEBOUNCE_MS = 300
const EMPTY_STATS_BUCKETS: AiUsageRecordStatsBucket[] = []

interface UseUsageDataOptions {
  windowRange: BoundedTimeRange
  previousWindowRange: BoundedTimeRange
  scope?: AiUsageRecordScope
  groupBy: GroupByKey
  chartMetric: UsageMetricKey
  rollup: UsageRollupKey
  topCount: number
  selectedCurrency?: Currency
}

export function useUsageData({
  windowRange,
  previousWindowRange,
  scope,
  groupBy,
  chartMetric,
  rollup,
  topCount,
  selectedCurrency
}: UseUsageDataOptions) {
  const scopeParam = useMemo(() => (scope ? { scope } : {}), [scope])
  const timelineQuery = useMemo(
    () => ({ metric: 'tokens' as const, limit: 1, ...scopeParam, ...toQueryRange(windowRange) }),
    [scopeParam, windowRange]
  )
  const timelineQueryResult = useQuery('/ai-usage-records/timeline', {
    query: timelineQuery,
    swrOptions: { keepPreviousData: false }
  })
  const costTotals = useMemo(() => timelineQueryResult.data?.costTotals ?? [], [timelineQueryResult.data?.costTotals])
  const activeCostTotal = selectCostTotal(costTotals, selectedCurrency)
  const costCurrency = activeCostTotal?.currency
  const queryCurrency = costCurrency ?? selectedCurrency ?? CURRENCY.USD

  const overviewStatsQuery = useMemo(
    () => ({
      groupBy: 'model' as const,
      metric: 'tokens' as const,
      currency: queryCurrency,
      limit: 1,
      ...scopeParam,
      ...toQueryRange(windowRange)
    }),
    [queryCurrency, scopeParam, windowRange]
  )
  const previousOverviewStatsQuery = useMemo(
    () => ({
      groupBy: 'model' as const,
      metric: 'tokens' as const,
      currency: queryCurrency,
      limit: 1,
      ...scopeParam,
      ...toQueryRange(previousWindowRange)
    }),
    [previousWindowRange, queryCurrency, scopeParam]
  )
  const exploreQuery = useMemo(
    () => ({
      groupBy,
      metric: chartMetric,
      currency: queryCurrency,
      limit: topCount,
      ...scopeParam,
      ...toQueryRange(windowRange)
    }),
    [chartMetric, groupBy, queryCurrency, scopeParam, topCount, windowRange]
  )
  const overviewStatsResult = useQuery('/ai-usage-records/stats', {
    query: overviewStatsQuery,
    swrOptions: { keepPreviousData: false }
  })
  const previousOverviewStatsResult = useQuery('/ai-usage-records/stats', {
    query: previousOverviewStatsQuery,
    swrOptions: { keepPreviousData: false }
  })
  const exploreStatsResult = useQuery('/ai-usage-records/stats', {
    query: exploreQuery,
    swrOptions: { keepPreviousData: false }
  })
  const exploreTimelineResult = useQuery('/ai-usage-records/timeline', {
    query: exploreQuery,
    enabled: rollup !== 'total',
    swrOptions: { keepPreviousData: false }
  })
  const cacheRatesResult = useQuery('/ai-usage-records/cache-rates', {
    query: {
      limitPerGroup: AI_USAGE_CACHE_RATES_DEFAULT_LIMIT_PER_GROUP,
      groupLimit: AI_USAGE_CACHE_RATES_DEFAULT_GROUP_LIMIT
    }
  })
  const refetchCacheRates = cacheRatesResult.refetch
  const refetchTimeline = timelineQueryResult.refetch
  const refetchOverviewStats = overviewStatsResult.refetch
  const refetchPreviousOverviewStats = previousOverviewStatsResult.refetch
  const refetchExploreStats = exploreStatsResult.refetch
  const refetchExploreTimeline = exploreTimelineResult.refetch
  const refetchOverview = useCallback(() => {
    void Promise.all([refetchTimeline(), refetchOverviewStats(), refetchPreviousOverviewStats()])
  }, [refetchOverviewStats, refetchPreviousOverviewStats, refetchTimeline])
  const refreshUsageReadModels = useMemo(
    () =>
      debounce(() => {
        void Promise.all([
          refetchCacheRates(),
          refetchTimeline(),
          refetchOverviewStats(),
          refetchPreviousOverviewStats(),
          refetchExploreStats(),
          refetchExploreTimeline()
        ])
      }, USAGE_REFRESH_DEBOUNCE_MS),
    [
      refetchCacheRates,
      refetchExploreStats,
      refetchExploreTimeline,
      refetchOverviewStats,
      refetchPreviousOverviewStats,
      refetchTimeline
    ]
  )
  useDataChange(
    [
      '/ai-usage-records',
      '/ai-usage-records/stats',
      '/ai-usage-records/timeline',
      '/ai-usage-records/cache-rates',
      '/ai-usage-records/local'
    ],
    refreshUsageReadModels
  )
  useEffect(() => () => refreshUsageReadModels.cancel(), [refreshUsageReadModels])

  const timelineRows = timelineQueryResult.data?.buckets ?? EMPTY_TIMELINE_BUCKETS
  const overviewBuckets = overviewStatsResult.data?.buckets ?? EMPTY_STATS_BUCKETS
  const exploreBuckets = exploreStatsResult.data?.buckets ?? EMPTY_STATS_BUCKETS
  const exploreTimelineRows =
    rollup === 'total' ? EMPTY_TIMELINE_BUCKETS : (exploreTimelineResult.data?.buckets ?? EMPTY_TIMELINE_BUCKETS)
  const timelineBuckets = useMemo(
    () => applyTimelineCurrency(timelineRows, timelineQueryResult.data?.dailyCosts ?? [], costCurrency),
    [costCurrency, timelineQueryResult.data?.dailyCosts, timelineRows]
  )

  return {
    cacheRateGroups: cacheRatesResult.data?.groups ?? [],
    cacheRatesLoading: cacheRatesResult.isLoading && cacheRatesResult.data === undefined,
    cacheRatesError: cacheRatesResult.data === undefined ? cacheRatesResult.error : undefined,
    costTotals,
    costCurrency,
    timelineBuckets,
    overviewBuckets,
    exploreBuckets,
    exploreTimelineRows,
    overviewTotals: overviewStatsResult.data?.totals ?? EMPTY_STATS_METRICS,
    previousOverviewTotals: previousOverviewStatsResult.data?.totals ?? EMPTY_STATS_METRICS,
    exploreTotals: exploreStatsResult.data?.totals ?? EMPTY_STATS_METRICS,
    exploreOther: exploreStatsResult.data?.other ?? EMPTY_STATS_METRICS,
    timelineLoading: timelineQueryResult.isLoading && timelineQueryResult.data === undefined,
    overviewLoading: overviewStatsResult.isLoading && overviewStatsResult.data === undefined,
    timelineError: timelineQueryResult.data === undefined ? timelineQueryResult.error : undefined,
    overviewError: overviewStatsResult.data === undefined ? overviewStatsResult.error : undefined,
    refetchOverview,
    exploreStatsError: exploreStatsResult.data === undefined ? exploreStatsResult.error : undefined,
    exploreStatsLoading: exploreStatsResult.isLoading && exploreStatsResult.data === undefined,
    exploreTimelineError: exploreTimelineResult.data === undefined ? exploreTimelineResult.error : undefined,
    exploreTimelineLoading: exploreTimelineResult.isLoading && exploreTimelineResult.data === undefined
  }
}

interface UseUsageEntriesDataOptions {
  windowRange: BoundedTimeRange
  scope?: AiUsageRecordScope
  currency: Currency | undefined
  sortBy: AiUsageRecordListSortBy
  sortOrder: AiUsageRecordSortOrder
  groupFilter?: AiUsageRecordGroupFilter
}

export function useUsageEntriesData({
  windowRange,
  scope,
  currency,
  sortBy,
  sortOrder,
  groupFilter
}: UseUsageEntriesDataOptions) {
  const queryCurrency = currency ?? CURRENCY.USD
  const entriesQuery = useMemo(
    () => ({
      sortBy,
      sortOrder,
      ...(scope ? { scope } : {}),
      ...(sortBy === 'cost' ? { costCurrency: queryCurrency } : {}),
      ...groupFilter,
      ...toQueryRange(windowRange)
    }),
    [groupFilter, queryCurrency, scope, sortBy, sortOrder, windowRange]
  )
  const { pages, isLoading, isRefreshing, error, hasNext, loadNext, refresh, reset } = useInfiniteQuery(
    '/ai-usage-records',
    {
      query: entriesQuery,
      limit: ENTRY_PAGE_SIZE,
      swrOptions: { keepPreviousData: true }
    }
  )
  const entries = useInfiniteFlatItems(pages)
  const total = pages[0]?.total ?? 0

  const entriesQueryKey = JSON.stringify(entriesQuery)
  const prevEntriesQueryKeyRef = useRef(entriesQueryKey)
  const lastLoadedQueryKeyRef = useRef<string | undefined>(undefined)
  if (!error && !isLoading && pages.length > 0) {
    lastLoadedQueryKeyRef.current = entriesQueryKey
  }
  const resetRef = useRef(reset)
  resetRef.current = reset
  useEffect(() => {
    if (prevEntriesQueryKeyRef.current === entriesQueryKey) return
    prevEntriesQueryKeyRef.current = entriesQueryKey
    resetRef.current()
  }, [entriesQueryKey])

  const refreshEntries = useMemo(
    () =>
      debounce(() => {
        reset()
        void refresh()
      }, USAGE_REFRESH_DEBOUNCE_MS),
    [refresh, reset]
  )
  useDataChange(['/ai-usage-records', '/ai-usage-records/local'], refreshEntries)
  useEffect(() => () => refreshEntries.cancel(), [refreshEntries])

  // Do not show previous-query rows under a newly applied filter/range if its initial fetch failed.
  const hasFailedNewQuery = Boolean(error && lastLoadedQueryKeyRef.current !== entriesQueryKey)
  const retryLoadMore = useCallback(() => {
    void refresh()
  }, [refresh])

  return {
    entries: hasFailedNewQuery ? [] : entries,
    total: hasFailedNewQuery ? 0 : total,
    isLoading,
    isRefreshing,
    error,
    hasNext: hasFailedNewQuery ? false : hasNext,
    loadNext,
    retryLoadMore
  }
}

export function useLoadMoreSentinel({
  hasNextPage,
  isLoading,
  disabled,
  itemCount,
  onLoadNext
}: {
  hasNextPage: boolean
  isLoading: boolean
  disabled?: boolean
  itemCount: number
  onLoadNext: () => void
}) {
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const onLoadNextRef = useRef(onLoadNext)
  onLoadNextRef.current = onLoadNext

  useEffect(() => {
    const element = sentinelRef.current
    if (!element || !hasNextPage || isLoading || disabled || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          observer.disconnect()
          onLoadNextRef.current()
        }
      },
      {
        root: element.closest('[data-slot="scroll-area-viewport"]'),
        rootMargin: '200px 0px'
      }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [disabled, hasNextPage, isLoading, itemCount])

  return sentinelRef
}
