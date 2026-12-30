import { ArrowDown, ArrowUp, ArrowUpDown, CircleAlert, Info, X } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  EmptyState,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { getGenerationTokensPerSecond } from '@renderer/utils/generationSpeed'
import { formatCompactNumber, formatCompactNumberWithTitle } from '@renderer/utils/number'
import { cn } from '@renderer/utils/style'
import { createDurationFormatter } from '@renderer/utils/time'
import type { AiUsageRecordListSortBy, AiUsageRecordSortOrder } from '@shared/data/api/schemas/aiUsageRecords'
import {
  type AiUsageRecordEntry,
  type AiUsageRecordModality,
  getAiUsageRecordTotalTokens
} from '@shared/data/types/aiUsageRecord'
import type { UniqueModelId } from '@shared/data/types/model'
import { getPromptCacheUsage } from '@shared/utils/promptCacheUsage'
import { isFreeUsageRecord } from '@shared/utils/usagePricing'

import { displayModelId } from './usageAnalytics'
import { formatCost } from './usageDisplay'
import type { UsageExportFormat } from './usageExport'
import { UsageExportMenu } from './UsageExportMenu'
import {
  UsageModelAvatar,
  UsagePanel,
  UsagePanelHeader,
  UsagePanelTitle,
  UsageSourceLabel
} from './UsageSettingsPrimitives'
import { useLoadMoreSentinel } from './useUsageData'

const EMPTY_VALUE = '-'
const MODALITY_LABEL_KEYS = {
  language: 'common.language',
  embedding: 'models.type.embedding',
  image: 'models.type.image',
  rerank: 'models.type.rerank'
} as const satisfies Record<AiUsageRecordModality, string>

interface UsageEntriesTableProps {
  entries: AiUsageRecordEntry[]
  entryTotal: number
  isLoading: boolean
  isRefreshing: boolean
  error?: Error
  hasNextPage: boolean
  sortBy: AiUsageRecordListSortBy
  sortOrder: AiUsageRecordSortOrder
  onSort: (sortBy: AiUsageRecordListSortBy) => void
  onLoadNext: () => void
  onRetryLoadMore?: () => void
  getProviderInfo: (id: string, snapshotName?: string | null) => { id: string; name: string }
  dateFormatter: Intl.DateTimeFormat
  timeFormatter: Intl.DateTimeFormat
  activeFilterLabel?: string
  onClearFilter?: () => void
  isCherryCloudModelFree?: (uniqueModelId: UniqueModelId) => boolean | undefined
  hideTitle?: boolean
  onExport?: (format: UsageExportFormat) => void
  isExporting?: boolean
}

export function UsageEntriesTable({
  entries,
  entryTotal,
  isLoading,
  isRefreshing,
  error,
  hasNextPage,
  sortBy,
  sortOrder,
  onSort,
  onLoadNext,
  onRetryLoadMore,
  getProviderInfo,
  dateFormatter,
  timeFormatter,
  activeFilterLabel,
  onClearFilter,
  isCherryCloudModelFree,
  hideTitle = false,
  onExport,
  isExporting = false
}: UsageEntriesTableProps) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage
  const durationFormatter = useMemo(() => createDurationFormatter(locale), [locale])
  const integerFormatter = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }), [locale])
  const percentFormatter = useMemo(
    () => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }),
    [locale]
  )
  const isInitialLoading = isLoading && entries.length === 0
  const loadMoreRef = useLoadMoreSentinel({
    hasNextPage,
    isLoading: isLoading || isRefreshing,
    disabled: Boolean(error),
    itemCount: entries.length,
    onLoadNext
  })
  const getAriaSort = (column: AiUsageRecordListSortBy) =>
    sortBy === column ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'
  const renderSortHeader = (column: AiUsageRecordListSortBy, label: string, align: 'left' | 'right' = 'left') => {
    const isActive = sortBy === column
    const Icon = isActive ? (sortOrder === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown

    return (
      <Button
        variant="ghost"
        size="sm"
        className={cn(
          '-mx-2 h-7 gap-1 px-2 text-xs font-medium text-muted-foreground hover:text-foreground',
          isActive && 'text-foreground',
          align === 'right' && 'ml-auto'
        )}
        onClick={() => onSort(column)}>
        <span>{label}</span>
        <Icon className="size-3" />
      </Button>
    )
  }
  const formatMilliseconds = (value: number | null | undefined) => {
    if (value === null || value === undefined) {
      return EMPTY_VALUE
    }

    return durationFormatter(value)
  }
  const formatTps = (value: number | undefined) =>
    value === undefined ? EMPTY_VALUE : t('settings.usage.table.tpsValue', { value: integerFormatter.format(value) })

  return (
    <UsagePanel>
      <UsagePanelHeader
        className={cn('flex min-w-0 flex-wrap items-center justify-between gap-3 px-4', hideTitle && 'py-2.5')}>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {!hideTitle && <UsagePanelTitle>{t('settings.usage.explore.entries')}</UsagePanelTitle>}
          {hideTitle && (
            <span className="text-xs font-medium tabular-nums text-muted-foreground">
              {t('settings.usage.explore.totalEntries', { count: entryTotal })}
            </span>
          )}
          {activeFilterLabel && onClearFilter && (
            <div className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-background px-2.5 py-0.5 text-xs text-foreground">
              <span className="truncate">{activeFilterLabel}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-4 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                aria-label={t('common.clear')}
                onClick={onClearFilter}>
                <X className="size-3" />
              </Button>
            </div>
          )}
        </div>
        {(!hideTitle || onExport) && (
          <div className="flex items-center gap-2">
            {!hideTitle && (
              <div className="text-xs tabular-nums text-foreground-tertiary">
                {t('settings.usage.explore.totalEntries', { count: entryTotal })}
              </div>
            )}
            {onExport && (
              <UsageExportMenu
                disabled={entryTotal === 0 || isInitialLoading}
                isExporting={isExporting}
                onExport={onExport}
              />
            )}
          </div>
        )}
      </UsagePanelHeader>
      <div className="min-w-0" aria-busy={isLoading || isRefreshing}>
        {isInitialLoading ? (
          <div className="flex flex-col gap-2 p-4">
            {Array.from({ length: 6 }, (_, index) => (
              <Skeleton key={index} className="h-12 rounded-lg" />
            ))}
          </div>
        ) : error && entries.length === 0 ? (
          <div className="p-4" role="alert">
            <EmptyState compact icon={CircleAlert} title={t('common.error')} />
          </div>
        ) : entries.length > 0 ? (
          <>
            <div className="overflow-x-auto">
              <Table className="min-w-[920px] table-fixed">
                <colgroup>
                  <col className="w-[24%]" />
                  <col className="w-[15%]" />
                  <col className="w-[14%]" />
                  <col className="w-[13%]" />
                  <col className="w-[10%]" />
                  <col className="w-[10%]" />
                  <col className="w-[7%]" />
                  <col className="w-[7%]" />
                </colgroup>
                <TableHeader>
                  <TableRow className="bg-muted/20 hover:bg-muted/20">
                    <TableHead className="pl-4 text-xs">{t('settings.usage.table.model')}</TableHead>
                    <TableHead className="text-xs">{t('settings.usage.table.source')}</TableHead>
                    <TableHead aria-sort={getAriaSort('createdAt')}>
                      {renderSortHeader('createdAt', t('settings.usage.table.date'))}
                    </TableHead>
                    <TableHead className="text-right" aria-sort={getAriaSort('totalTokens')}>
                      {renderSortHeader('totalTokens', t('settings.usage.table.tokens'), 'right')}
                    </TableHead>
                    <TableHead className="text-right text-xs">{t('settings.usage.table.cacheRate')}</TableHead>
                    <TableHead className="text-right" aria-sort={getAriaSort('cost')}>
                      {renderSortHeader('cost', t('settings.usage.table.cost'), 'right')}
                    </TableHead>
                    <TableHead className="text-right" aria-sort={getAriaSort('timeFirstTokenMs')}>
                      {renderSortHeader('timeFirstTokenMs', t('settings.usage.table.ttft'), 'right')}
                    </TableHead>
                    <TableHead className="pr-4 text-right" aria-sort={getAriaSort('tokensPerSecond')}>
                      {renderSortHeader('tokensPerSecond', t('settings.usage.table.tps'), 'right')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="divide-y divide-border-subtle">
                  {entries.map((entry) => {
                    const cacheUsage =
                      entry.recordKind === 'invocation' && entry.modality === 'language'
                        ? getPromptCacheUsage(entry)
                        : null
                    const tps = getGenerationTokensPerSecond(entry)
                    const totalTokens = getAiUsageRecordTotalTokens(entry)
                    const tokenDisplay =
                      totalTokens === null ? undefined : formatCompactNumberWithTitle(totalTokens, locale)
                    const hasTokenSplit = entry.inputTokens !== null || entry.outputTokens !== null
                    const sourceName = entry.sourceId
                      ? entry.sourceName || entry.sourceId
                      : t(MODALITY_LABEL_KEYS[entry.modality])
                    const modelName = entry.modelName || displayModelId(entry.modelId) || EMPTY_VALUE
                    const providerName = getProviderInfo(entry.providerId ?? '', entry.providerName).name || EMPTY_VALUE
                    const createdAt = new Date(entry.createdAt)
                    const createdAtLabel = `${dateFormatter.format(createdAt)} ${timeFormatter.format(createdAt)}`
                    const isFree = isFreeUsageRecord(entry, { isCherryCloudModelFree })
                    const formattedCost =
                      entry.cost !== null && entry.cost !== undefined
                        ? formatCost(entry.cost, entry.costCurrency)
                        : null
                    const ttftDisplay = formatMilliseconds(entry.timeFirstTokenMs)
                    const tpsDisplay = formatTps(tps)

                    return (
                      <TableRow key={entry.id} className="transition-colors hover:bg-muted/30">
                        <TableCell className="min-w-0 py-3 pl-4">
                          <div className="flex min-w-0 items-center gap-3">
                            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60">
                              <UsageModelAvatar modelId={entry.modelId} providerId={entry.providerId ?? ''} size={18} />
                            </div>
                            <div className="min-w-0">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <OverflowTitle title={modelName}>
                                  <span className="truncate text-sm leading-5 font-medium text-foreground">
                                    {modelName}
                                  </span>
                                </OverflowTitle>
                                {entry.recordKind === 'local-turn' ? (
                                  <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-3.5 text-muted-foreground">
                                    {t('settings.usage.local.turn')}
                                  </span>
                                ) : null}
                              </div>
                              <OverflowTitle title={providerName}>
                                <div className="truncate text-xs leading-4 text-muted-foreground">{providerName}</div>
                              </OverflowTitle>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="min-w-0 py-3">
                          <div className="flex min-w-0 items-center">
                            {entry.sourceId ? (
                              <UsageSourceLabel
                                sourceType={entry.sourceType}
                                sourceIcon={entry.sourceIcon}
                                size={14}
                                className="max-w-full gap-1.5 rounded-full bg-muted/60 px-2.5 py-0.5 text-xs leading-4 font-medium text-foreground-secondary [&>span:last-child]:truncate">
                                {sourceName}
                              </UsageSourceLabel>
                            ) : (
                              <span className="inline-flex max-w-full items-center truncate rounded-full bg-muted/60 px-2.5 py-0.5 text-xs leading-4 text-muted-foreground">
                                {sourceName}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="min-w-0 py-3 text-xs text-muted-foreground">
                          <OverflowTitle title={createdAtLabel}>
                            <time dateTime={entry.createdAt} className="block truncate whitespace-nowrap tabular-nums">
                              {createdAtLabel}
                            </time>
                          </OverflowTitle>
                        </TableCell>
                        <TableCell className="py-3 text-right whitespace-nowrap tabular-nums">
                          {!tokenDisplay ? (
                            <span className="text-xs text-foreground-disabled">{EMPTY_VALUE}</span>
                          ) : (
                            <div title={tokenDisplay.title}>
                              <div className="text-sm leading-5 font-semibold text-foreground">{tokenDisplay.text}</div>
                              {hasTokenSplit ? (
                                <div className="text-[11px] leading-4 text-foreground-tertiary">
                                  ↑ {formatCompactNumber(entry.inputTokens ?? 0)} · ↓{' '}
                                  {formatCompactNumber(entry.outputTokens ?? 0)}
                                </div>
                              ) : null}
                            </div>
                          )}
                        </TableCell>
                        <TableCell
                          className={cn(
                            'py-3 text-right text-xs whitespace-nowrap tabular-nums',
                            cacheUsage ? 'text-muted-foreground' : 'text-foreground-disabled'
                          )}>
                          {cacheUsage ? percentFormatter.format(cacheUsage.hitRate) : '—'}
                        </TableCell>
                        <TableCell className="py-3 text-right whitespace-nowrap tabular-nums">
                          {isFree ? (
                            <span className="inline-flex items-center justify-end gap-1">
                              <span className="inline-flex items-center rounded-full bg-success-subtle px-2 py-0.5 text-[11px] leading-4 font-medium text-success-subtle-foreground">
                                {t('settings.usage.table.free')}
                              </span>
                              {entry.costSource === 'computed' && formattedCost !== null ? (
                                <Popover>
                                  <PopoverTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon"
                                      className="size-5 shrink-0 text-muted-foreground hover:text-foreground"
                                      aria-label={t('settings.usage.table.freeEstimateDetails')}>
                                      <Info className="size-3.5" />
                                    </Button>
                                  </PopoverTrigger>
                                  <PopoverContent
                                    align="end"
                                    className="w-72 space-y-2 p-3 text-left whitespace-normal">
                                    <div className="text-xs leading-4 font-medium text-foreground">
                                      {t('settings.usage.table.freeNotCharged')}
                                    </div>
                                    <div className="flex items-center justify-between gap-3 text-xs leading-5">
                                      <span className="text-muted-foreground">
                                        {t('settings.usage.table.localEstimate')}
                                      </span>
                                      <span className="font-medium tabular-nums text-foreground">{formattedCost}</span>
                                    </div>
                                    <p className="text-[11px] leading-4 text-muted-foreground">
                                      {t('settings.usage.table.freeEstimateBasis')}
                                    </p>
                                  </PopoverContent>
                                </Popover>
                              ) : null}
                            </span>
                          ) : formattedCost !== null ? (
                            <div className="flex flex-col items-end">
                              <span className="text-sm leading-5 font-medium text-foreground">{formattedCost}</span>
                              {entry.costSource === 'computed' ? (
                                <span className="text-[10px] leading-3.5 text-foreground-tertiary">
                                  {t('chat.message.token_details.cost_estimated')}
                                </span>
                              ) : null}
                            </div>
                          ) : (
                            <span className="text-xs text-foreground-tertiary">
                              {t('settings.usage.table.unpriced')}
                            </span>
                          )}
                        </TableCell>
                        <TableCell
                          className={cn(
                            'py-3 text-right text-xs whitespace-nowrap tabular-nums',
                            ttftDisplay === EMPTY_VALUE ? 'text-foreground-disabled' : 'text-muted-foreground'
                          )}>
                          {ttftDisplay}
                        </TableCell>
                        <TableCell
                          className={cn(
                            'py-3 pr-4 text-right text-xs whitespace-nowrap tabular-nums',
                            tpsDisplay === EMPTY_VALUE ? 'text-foreground-disabled' : 'text-muted-foreground'
                          )}>
                          {tpsDisplay}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
            {hasNextPage && (
              <div
                ref={loadMoreRef}
                className="flex min-h-10 items-center justify-center gap-2 border-t border-border-subtle px-4 py-2 text-xs text-muted-foreground"
                aria-live="polite">
                {isLoading || isRefreshing ? (
                  t('settings.usage.explore.loading')
                ) : error ? (
                  <>
                    <span role="alert">{t('common.error')}</span>
                    {onRetryLoadMore ? (
                      <Button type="button" variant="outline" size="sm" onClick={onRetryLoadMore}>
                        {t('common.retry')}
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </div>
            )}
          </>
        ) : (
          <div className="p-4">
            <EmptyState
              compact
              title={t('settings.usage.explore.noEntries')}
              description={t('settings.usage.explore.noEntriesDescription')}
            />
          </div>
        )}
      </div>
    </UsagePanel>
  )
}
