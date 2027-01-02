import { Loader, type LucideIcon } from 'lucide-react'
import type { FC } from 'react'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { Button, Checkbox, EmptyState, ItemGroup } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { SettingDivider, SettingRow } from '@renderer/components/SettingsPrimitives'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { ArchiveDomain } from '@shared/data/api/schemas/archives'

import type { ArchiveBatchOutcome, ArchiveItem } from './archive'
import ArchiveItemRow from './ArchiveItemRow'

const logger = loggerService.withContext('ArchiveSection')

export interface PermanentDeleteOptions {
  detachReferences?: boolean
}

export interface PendingPermanentDelete {
  items: ArchiveItem[]
  /** Domains present in `items`; the confirmation states what deleting each one removes. */
  domains: ArchiveDomain[]
  run: (items: ArchiveItem[], options?: PermanentDeleteOptions) => Promise<ArchiveBatchOutcome>
  fileEntryIds?: string[]
}

export type ArchiveSectionPagination =
  | { kind: 'cursor'; hasMore: boolean; isLoadingMore: boolean; onLoadMore: () => void }
  | {
      kind: 'offset'
      page: number
      totalPages: number
      totalCount: number
      hasPrev: boolean
      hasNext: boolean
      onPrevPage: () => void
      onNextPage: () => void
    }

interface ArchiveSectionProps {
  /** Omitted by the mixed "All" section, which supplies domains per request. */
  domain?: ArchiveDomain
  icon?: LucideIcon
  items: ArchiveItem[]
  isLoading: boolean
  error: Error | undefined
  onRetry: () => void
  pagination?: ArchiveSectionPagination
  batchToolbarContainer?: HTMLDivElement | null
  isBatchMode: boolean
  onBatchAvailabilityChange?: (available: boolean) => void
  retentionDays: number
  pendingRestoreId: string | null
  isPermanentDeleting: boolean
  onRestore: (item: ArchiveItem) => void
  onRestoreMany: (items: ArchiveItem[]) => Promise<ArchiveBatchOutcome>
  onPermanentDelete: (item: ArchiveItem, options?: PermanentDeleteOptions) => Promise<ArchiveBatchOutcome>
  onPermanentDeleteMany: (items: ArchiveItem[], options?: PermanentDeleteOptions) => Promise<ArchiveBatchOutcome>
  onRequestDelete: (request: PendingPermanentDelete) => void
  includeFileReferencePreview?: boolean
}

const ArchiveSection: FC<ArchiveSectionProps> = ({
  domain,
  icon,
  items,
  isLoading,
  error,
  onRetry,
  pagination,
  batchToolbarContainer,
  isBatchMode,
  onBatchAvailabilityChange,
  retentionDays,
  pendingRestoreId,
  isPermanentDeleting,
  onRestore,
  onRestoreMany,
  onPermanentDelete,
  onPermanentDeleteMany,
  onRequestDelete,
  includeFileReferencePreview = false
}) => {
  const { t } = useTranslation()
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [isBatchActionPending, setIsBatchActionPending] = useState(false)
  const itemIds = useMemo(() => new Set(items.map((item) => item.id)), [items])
  const selectedItems = useMemo(() => items.filter((item) => selectedIds.has(item.id)), [items, selectedIds])
  const isSectionBusy = pendingRestoreId !== null || isBatchActionPending || isPermanentDeleting

  const canBatchManage = !isLoading && !error && items.length > 0

  useEffect(() => {
    onBatchAvailabilityChange?.(canBatchManage)
  }, [canBatchManage, onBatchAvailabilityChange])

  useEffect(() => {
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => itemIds.has(id)))
      return next.size === current.size ? current : next
    })
  }, [itemIds])

  useEffect(() => {
    if (!isBatchMode) setSelectedIds(new Set())
  }, [isBatchMode])

  const applyOutcome = (outcome: ArchiveBatchOutcome) => {
    if (outcome.succeeded.length === 0) return
    setSelectedIds((current) => {
      const next = new Set(current)
      for (const id of outcome.succeeded) next.delete(id)
      return next
    })
  }

  const showBatchOutcome = (action: 'restore' | 'permanent_delete', outcome: ArchiveBatchOutcome) => {
    const succeeded = outcome.succeeded.length
    const stale = outcome.failed.filter(({ reason }) => reason === 'no-longer-in-recycle-bin').length
    const failed = outcome.failed.length - stale
    if (action === 'permanent_delete' && stale > 0) {
      toast.warning(
        t('settings.data.trash.permanent_delete.batch_stale_summary', {
          succeeded,
          stale,
          failed
        })
      )
      return
    }
    const options = { count: succeeded, succeeded, failed }
    const message =
      action === 'restore'
        ? outcome.failed.length === 0
          ? t('settings.data.trash.restore.batch_success', options)
          : t('settings.data.trash.restore.batch_partial', options)
        : outcome.failed.length === 0
          ? t('settings.data.trash.permanent_delete.batch_success', options)
          : t('settings.data.trash.permanent_delete.batch_partial', options)
    const refused = outcome.failed.find(({ reason }) => reason === 'assistant-already-active')
    toast[outcome.failed.length === 0 ? 'success' : 'warning'](
      refused ? { title: message, description: refused.error } : message
    )
  }

  const handleRestoreSelected = async () => {
    const targets = selectedItems
    if (targets.length === 0) return
    setIsBatchActionPending(true)
    try {
      const outcome = await onRestoreMany(targets)
      applyOutcome(outcome)
      showBatchOutcome('restore', outcome)
    } catch (error) {
      logger.error('batch restore failed', error as Error)
      toast.error(t('settings.data.trash.restore.error'))
    } finally {
      setIsBatchActionPending(false)
    }
  }

  const requestPermanentDelete = (targets: ArchiveItem[], isBatch: boolean) => {
    if (targets.length === 0) return
    onRequestDelete({
      items: targets,
      domains: domain ? [domain] : [],
      fileEntryIds: includeFileReferencePreview ? targets.map((item) => item.id) : undefined,
      run: async (confirmedItems, options) => {
        setIsBatchActionPending(true)
        try {
          const outcome =
            isBatch && options
              ? await onPermanentDeleteMany(confirmedItems, options)
              : isBatch
                ? await onPermanentDeleteMany(confirmedItems)
                : options
                  ? await onPermanentDelete(confirmedItems[0], options)
                  : await onPermanentDelete(confirmedItems[0])
          applyOutcome(outcome)
          if (isBatch) showBatchOutcome('permanent_delete', outcome)
          return outcome
        } finally {
          setIsBatchActionPending(false)
        }
      }
    })
  }

  // Show offset prev/next whenever more than one page exists OR the user has
  // been stranded on a now-empty page past the first (so Prev remains reachable).
  const showOffsetControls = pagination?.kind === 'offset' && (pagination.totalPages > 1 || pagination.page > 1)
  const isBatchActionDisabled = selectedItems.length === 0 || isLoading || Boolean(error) || isSectionBusy

  const batchToolbarItems = (
    <>
      <div className="me-auto flex max-w-full min-w-0 flex-wrap items-center gap-2">
        <Checkbox
          checked={selectedItems.length === 0 ? false : selectedItems.length === items.length ? true : 'indeterminate'}
          disabled={items.length === 0 || isLoading || Boolean(error) || isSectionBusy}
          aria-label={t('settings.data.trash.selection.select_all_visible')}
          onCheckedChange={(checked) => setSelectedIds(checked === true ? new Set(itemIds) : new Set())}
        />
        {!isLoading && !error && selectedItems.length > 0 && (
          <span className="text-sm text-muted-foreground">
            {t('settings.data.trash.selection.count', { count: selectedItems.length })}
          </span>
        )}
        {selectedItems.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="min-h-8 max-w-full py-1 text-center whitespace-normal text-muted-foreground"
            disabled={isBatchActionDisabled}
            onClick={() => setSelectedIds(new Set())}>
            {t('settings.data.trash.selection.clear')}
          </Button>
        )}
      </div>
      <div className="flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          className="min-h-8 max-w-full py-1 text-center whitespace-normal"
          disabled={isBatchActionDisabled}
          onClick={handleRestoreSelected}>
          {t('settings.data.trash.restore.selected', { count: selectedItems.length })}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="min-h-8 max-w-full py-1 text-center whitespace-normal text-destructive"
          disabled={isBatchActionDisabled}
          onClick={() => requestPermanentDelete(selectedItems, true)}>
          {t('settings.data.trash.permanent_delete.selected', { count: selectedItems.length })}
        </Button>
      </div>
    </>
  )

  return (
    <>
      {isBatchMode &&
        (batchToolbarContainer ? (
          createPortal(batchToolbarItems, batchToolbarContainer)
        ) : (
          <SettingRow className="justify-end gap-x-3">{batchToolbarItems}</SettingRow>
        ))}
      {isLoading ? (
        <div className="flex min-h-16 items-center justify-center">
          <Loader size={16} className="animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <SettingRow className="py-2">
          <span className="text-sm text-destructive">{t('settings.data.trash.error.load')}</span>
          <Button variant="outline" size="sm" className="ml-auto h-8" onClick={onRetry}>
            {t('common.retry')}
          </Button>
        </SettingRow>
      ) : (
        <>
          {items.length === 0 ? (
            <EmptyState title={t('settings.data.trash.empty.section')} />
          ) : (
            <ItemGroup className="@container/archive-list">
              {items.map((item, index) => (
                <Fragment key={item.id}>
                  {index > 0 && (
                    <SettingDivider className={cn(settingsFlatDividerClassName, 'my-0')} aria-hidden="true" />
                  )}
                  <ArchiveItemRow
                    icon={icon}
                    item={item}
                    retentionDays={retentionDays}
                    isRestoring={pendingRestoreId === item.id}
                    showSelection={isBatchMode}
                    selected={selectedIds.has(item.id)}
                    onSelectedChange={(selected) =>
                      setSelectedIds((current) => {
                        const next = new Set(current)
                        if (selected) next.add(item.id)
                        else next.delete(item.id)
                        return next
                      })
                    }
                    // One mutation instance backs every row, so a second in-flight action would
                    // share and clobber its state — freeze the whole section until this one lands.
                    isSectionBusy={isSectionBusy}
                    onRestore={onRestore}
                    onDelete={(target) => requestPermanentDelete([target], false)}
                  />
                </Fragment>
              ))}
            </ItemGroup>
          )}
          {pagination?.kind === 'cursor' && items.length > 0 && pagination.hasMore && (
            <div className="flex items-center justify-center">
              <Button
                variant="ghost"
                size="sm"
                className="h-8"
                loading={pagination.isLoadingMore}
                onClick={pagination.onLoadMore}>
                {t('settings.data.trash.load_more')}
              </Button>
            </div>
          )}
          {showOffsetControls && pagination?.kind === 'offset' && (
            <div className="flex items-center justify-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                className="h-8"
                disabled={!pagination.hasPrev}
                onClick={pagination.onPrevPage}>
                {t('settings.data.trash.page_prev')}
              </Button>
              <span className="text-xs text-muted-foreground">
                {pagination.page}/{Math.max(pagination.totalPages, pagination.page)}
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="h-8"
                disabled={!pagination.hasNext}
                onClick={pagination.onNextPage}>
                {t('settings.data.trash.page_next')}
              </Button>
            </div>
          )}
        </>
      )}
    </>
  )
}

export default ArchiveSection
