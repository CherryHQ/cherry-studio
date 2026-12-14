import { BookOpen, Check, CircleAlert, Eye, FolderUp, LoaderCircle, RefreshCw, Trash2 } from 'lucide-react'
import type { KeyboardEvent, ReactNode } from 'react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, NormalTooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { CommandContextMenu, type CommandContextMenuExtraItem } from '@renderer/components/command'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import KnowledgeRowActionsMenu from '@renderer/pages/knowledge/components/KnowledgeRowActionsMenu'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { getKnowledgeItemFailureReason } from '@renderer/utils/knowledgeError'
import { formatRelativeTime } from '@renderer/utils/time'
import type { KnowledgeItem } from '@shared/data/types/knowledge'

import { KNOWLEDGE_ITEM_ROW_GRID, knowledgeDataSourceCheckboxClassName } from './styles'
import {
  type DataSourceStatusViewModel,
  dataSourceTypeDisplayConfig,
  resolveDataSourceStatusViewModel
} from './utils/models'
import { canReindexKnowledgeItem, toKnowledgeItemRowViewModel } from './utils/selectors'

export interface KnowledgeItemRowProps {
  item: KnowledgeItem
  selected: boolean
  onToggleSelect: (next: boolean) => void
  onClick: () => void
  onDelete: () => void | Promise<unknown>
  onPreviewSource: () => void | Promise<unknown>
  canMoveToRoot?: boolean
  onMoveToRoot?: () => void | Promise<unknown>
  onReindex: () => void | Promise<unknown>
  onViewChunks: () => void
}

/**
 * Live " NN%" suffix for a row whose index job is embedding. Mounted only while
 * `item.status === 'embedding'` and subscribed read-only, so ordinary rows never
 * create or pin the shared-cache key — the indexing job in main owns it end-to-end
 * (created when embedding actually starts, TTL-collected after the job exits).
 */
const KnowledgeItemEmbeddingProgress = ({ itemId }: { itemId: string }) => {
  const progress = useSharedCacheValue(`knowledge.item.embedding_progress.${itemId}` as const)
  if (progress == null) {
    return null
  }
  return ` ${progress}%`
}

/**
 * Live " NN%" suffix for a row whose linked document processor is running (remote OCR /
 * conversion). Mounted only while `item.status === 'processing'`; the main process mirrors the
 * processor task's progress into the shared cache while the item waits on it and clears it once
 * the task settles, so absence just means the conversion has not started.
 */
const KnowledgeItemFileProcessingProgress = ({ itemId }: { itemId: string }) => {
  const progress = useSharedCacheValue(`knowledge.item.file_processing_progress.${itemId}` as const)
  if (progress == null) {
    return null
  }
  return ` ${progress}%`
}

const KnowledgeDirectoryCopyStatus = ({ itemId }: { itemId: string }) => {
  const { t } = useTranslation()
  const progress = useSharedCacheValue(`knowledge.item.directory_copy_progress.${itemId}` as const)
  if (progress == null) {
    return t('knowledge.data_source.status.pending')
  }
  return t('knowledge.data_source.status.copying', { percent: progress })
}

const KnowledgeItemStatusBadge = ({
  failureReason,
  status,
  statusText
}: {
  failureReason: string | null
  status: DataSourceStatusViewModel
  statusText: ReactNode
}) => {
  const icon =
    status.icon === 'loader' ? (
      <LoaderCircle className={cn('size-3 animate-spin', status.textClassName)} />
    ) : status.icon === 'check' ? (
      <Check className={cn('size-3', status.textClassName)} />
    ) : (
      <CircleAlert className={cn('size-3', status.textClassName)} />
    )

  const content = (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 text-xs',
        failureReason && 'cursor-help',
        status.textClassName
      )}
      tabIndex={failureReason ? 0 : undefined}
      aria-label={failureReason ?? undefined}>
      {icon}
      <span>{statusText}</span>
    </span>
  )

  if (failureReason) {
    return (
      <NormalTooltip
        content={failureReason}
        side="bottom"
        contentProps={{
          className: 'max-w-72'
        }}>
        {content}
      </NormalTooltip>
    )
  }

  return content
}

const DirectoryStatus = ({
  itemId,
  ...statusProps
}: Parameters<typeof KnowledgeItemStatusBadge>[0] & { itemId: string }) => {
  const { t } = useTranslation()
  const reason = useSharedCacheValue(`knowledge.item.reindex_blocked.${itemId}` as const)
  if (!reason) return <KnowledgeItemStatusBadge {...statusProps} />

  const status = resolveDataSourceStatusViewModel('failed')
  return (
    <div className="min-w-0">
      <KnowledgeItemStatusBadge status={status} failureReason={reason} statusText={t(status.labelKey)} />
      <div className="line-clamp-1 text-xs text-error" title={reason}>
        {reason}
      </div>
    </div>
  )
}

const KnowledgeItemRow = ({
  item,
  selected,
  onToggleSelect,
  onClick,
  onDelete,
  onPreviewSource,
  canMoveToRoot,
  onMoveToRoot,
  onReindex,
  onViewChunks
}: KnowledgeItemRowProps) => {
  const {
    i18n: { language },
    t
  } = useTranslation()
  const { icon, status, title } = toKnowledgeItemRowViewModel(item, language)
  const Icon = icon.icon
  const Status = item.type === 'directory' ? DirectoryStatus : KnowledgeItemStatusBadge
  const failureReason = item.status === 'failed' ? getKnowledgeItemFailureReason(item, t) : null
  const canReindex = canReindexKnowledgeItem(item)
  const canViewChunks = item.status === 'completed'
  // Every row's primary click views its original content in-app: files/URLs delegate
  // preview/fallback/error handling to `previewSource`, directories drill into their children, and
  // notes open their stored `data.content`. All are status-independent — a note's text is present
  // from creation, well before its chunk view (`completed`) exists.
  const canActivate = true
  const typeLabel = t(dataSourceTypeDisplayConfig[item.type].filterLabelKey)
  const updatedAt = formatRelativeTime(item.updatedAt, language)
  const fullTitle = 'source' in item.data ? item.data.source : title

  // Row actions, surfaced via the whole-row right-click menu (replacing the old per-row more
  // button). Same shape the navigator's KnowledgeBaseRow uses, so presentation stays consistent.
  const contextMenuItems = useMemo<CommandContextMenuExtraItem[]>(() => {
    const items: CommandContextMenuExtraItem[] = []

    // Notes have no external source to preview — their original text opens via the row's primary
    // click — so the "preview original" action only applies to files, URLs, and directories.
    if (item.type !== 'note') {
      items.push({
        type: 'item',
        id: 'preview-source',
        label: t('knowledge.data_source.actions.preview_source'),
        icon: <BookOpen className="size-3.5" />,
        onSelect: () => {
          void Promise.resolve(onPreviewSource()).catch((error) => {
            toast.error(formatErrorMessageWithPrefix(error, t('knowledge.data_source.preview.failed')))
          })
        }
      })
    }

    if (canViewChunks) {
      items.push({
        type: 'item',
        id: 'view-chunks',
        label: t('knowledge.data_source.actions.view_chunks'),
        icon: <Eye className="size-3.5" />,
        onSelect: onViewChunks
      })
    }

    if (canReindex) {
      items.push({
        type: 'item',
        id: 'reindex',
        label: t('knowledge.data_source.actions.reindex'),
        icon: <RefreshCw className="size-3.5" />,
        onSelect: () => {
          void Promise.resolve(onReindex()).catch((error) => {
            toast.error(formatErrorMessageWithPrefix(error, t('knowledge.data_source.reindex_failed')))
          })
        }
      })
    }

    if (canMoveToRoot && onMoveToRoot) {
      items.push({
        type: 'item',
        id: 'move-to-root',
        label: t('knowledge.data_source.actions.move_to_root'),
        icon: <FolderUp className="size-3.5" />,
        onSelect: () => {
          void Promise.resolve(onMoveToRoot()).catch((error) => {
            toast.error(formatErrorMessageWithPrefix(error, t('knowledge.data_source.move_to_root_failed')))
          })
        }
      })
    }
    items.push({ type: 'separator' })
    items.push({
      type: 'item',
      id: 'delete',
      label: t('knowledge.data_source.actions.delete'),
      icon: <Trash2 className="size-3.5" />,
      destructive: true,
      onSelect: () => {
        void Promise.resolve(onDelete()).catch((error) => {
          toast.error(formatErrorMessageWithPrefix(error, t('knowledge.data_source.delete_failed')))
        })
      }
    })

    return items
  }, [
    canMoveToRoot,
    onMoveToRoot,
    canReindex,
    canViewChunks,
    item.type,
    onDelete,
    onPreviewSource,
    onReindex,
    onViewChunks,
    t
  ])

  // Keyboard equivalent for the row's primary click action. Only handle keys raised on the row
  // itself so Enter/Space on the checkbox (which bubble up) don't also open chunks.
  const handleRowKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onClick()
    }
  }

  return (
    <CommandContextMenu location="webcontents.context" extraItems={contextMenuItems}>
      <div
        role="row"
        data-state={selected ? 'selected' : undefined}
        tabIndex={canActivate ? 0 : undefined}
        aria-label={canActivate ? t('knowledge.data_source.table.open_row', { title }) : undefined}
        onClick={canActivate ? onClick : undefined}
        onKeyDown={canActivate ? handleRowKeyDown : undefined}
        className={cn(
          KNOWLEDGE_ITEM_ROW_GRID,
          'group/row rounded-md px-2.5 py-1.5 transition-[color]',
          canActivate && 'cursor-pointer focus-visible:bg-muted',
          // Match the navigator base rows: hover highlight for any row, solid selected background
          // for the checked one.
          selected ? 'bg-muted' : 'hover:bg-muted'
        )}>
        <div role="gridcell" className="flex items-center self-stretch" onClick={(event) => event.stopPropagation()}>
          {/* The label fills the whole cell so a click anywhere in the checkbox column toggles
              selection; the cell's stopPropagation keeps that click from also opening the row. */}
          <label className="flex size-full cursor-pointer items-center">
            <Checkbox
              size="sm"
              className={knowledgeDataSourceCheckboxClassName}
              aria-label={t('knowledge.data_source.table.select_row')}
              checked={selected}
              onCheckedChange={(next) => onToggleSelect(next === true)}
            />
          </label>
        </div>
        <div role="gridcell" className="flex min-w-0 items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded bg-background-subtle">
            <Icon className={cn('size-3.5', icon.iconClassName)} />
          </span>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm text-foreground" title={fullTitle}>
              {title}
            </span>
            {item.status === 'failed' ? (
              <span className="line-clamp-1 text-xs text-muted-foreground">{failureReason}</span>
            ) : null}
          </div>
        </div>
        <div role="gridcell" className="truncate text-xs text-muted-foreground">
          {typeLabel}
        </div>
        <div role="gridcell">
          <Status
            itemId={item.id}
            status={status}
            failureReason={failureReason}
            statusText={
              item.type === 'directory' && item.status === 'preparing' ? (
                <KnowledgeDirectoryCopyStatus itemId={item.id} />
              ) : (
                <>
                  {t(status.labelKey)}
                  {item.status === 'processing' ? <KnowledgeItemFileProcessingProgress itemId={item.id} /> : null}
                  {item.status === 'embedding' ? <KnowledgeItemEmbeddingProgress itemId={item.id} /> : null}
                </>
              )
            }
          />
        </div>
        <div role="gridcell" className="truncate text-xs text-foreground-tertiary">
          {updatedAt}
        </div>
        <div role="gridcell" className="flex items-center justify-center" onClick={(event) => event.stopPropagation()}>
          <KnowledgeRowActionsMenu items={contextMenuItems} />
        </div>
      </div>
    </CommandContextMenu>
  )
}

export default KnowledgeItemRow
