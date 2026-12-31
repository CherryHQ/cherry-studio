import { BookOpen, Check, CircleAlert, Eye, LoaderCircle, Pencil, RefreshCw, RotateCcw, Trash2 } from 'lucide-react'
import type { KeyboardEvent, ReactNode } from 'react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, NormalTooltip, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { CommandContextMenu, type MenuAction } from '@renderer/components/command'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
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
  /** False for BM25-only bases, which have no vectors to force re-embedding on. */
  canForceReindex?: boolean
  selected: boolean
  onToggleSelect: (next: boolean) => void
  onClick: () => void
  onDelete: () => void | Promise<unknown>
  onPreviewSource: () => void | Promise<unknown>
  onReindex: (options?: { force?: boolean }) => void | Promise<unknown>
  onRename?: () => void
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

function isStatusLabelOverflowing(label: HTMLElement): boolean {
  if (label.scrollWidth > label.clientWidth) return true
  if (typeof document === 'undefined' || typeof document.createRange !== 'function') return false

  // Integer widths can match even when a fraction of the text is clipped.
  const range = document.createRange()
  if (typeof range.getBoundingClientRect !== 'function') return false
  range.selectNodeContents(label)
  return range.getBoundingClientRect().width > label.getBoundingClientRect().width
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
  const [labelElement, setLabelElement] = useState<HTMLSpanElement | null>(null)
  const [overflowing, setOverflowing] = useState(false)
  const [keyboardFocused, setKeyboardFocused] = useState(false)
  const [tooltipOpen, setTooltipOpen] = useState(false)

  useEffect(() => {
    if (!labelElement) return undefined

    const update = () => setOverflowing(isStatusLabelOverflowing(labelElement))

    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null
    resize?.observe(labelElement)
    if (labelElement.parentElement) resize?.observe(labelElement.parentElement)

    // Progress suffixes subscribe to the cache independently of the badge.
    const mutation = typeof MutationObserver !== 'undefined' ? new MutationObserver(update) : null
    mutation?.observe(labelElement, { childList: true, characterData: true, subtree: true })
    return () => {
      resize?.disconnect()
      mutation?.disconnect()
    }
  }, [labelElement])

  useEffect(() => {
    if (labelElement) setOverflowing(isStatusLabelOverflowing(labelElement))
  }, [labelElement, statusText])

  useLayoutEffect(() => {
    if (failureReason) {
      setKeyboardFocused(false)
      setTooltipOpen(false)
      return
    }
    if (keyboardFocused) setTooltipOpen(overflowing)
  }, [failureReason, keyboardFocused, overflowing])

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
        'inline-flex shrink-0 items-center gap-1 text-xs @max-2xl:max-w-full @max-2xl:[&>svg]:shrink-0',
        failureReason && 'cursor-help',
        status.textClassName
      )}
      tabIndex={failureReason || overflowing ? 0 : keyboardFocused ? -1 : undefined}
      onFocus={failureReason ? undefined : (event) => setKeyboardFocused(event.currentTarget.matches(':focus-visible'))}
      onBlur={failureReason ? undefined : () => setKeyboardFocused(false)}
      onClick={(event) => {
        if (event.detail > 0) setKeyboardFocused(false)
      }}
      aria-label={failureReason ?? undefined}>
      {icon}
      <span ref={failureReason ? undefined : setLabelElement} className="@max-2xl:truncate">
        {statusText}
      </span>
    </span>
  )

  if (failureReason) {
    return (
      <NormalTooltip
        content={
          <ScrollArea
            className="max-h-(--radix-tooltip-content-available-height) [--scrollbar-thumb:var(--scrollbar-thumb-dark)] [--scrollbar-thumb-hover:var(--scrollbar-thumb-dark-hover)] dark:[--scrollbar-thumb:var(--scrollbar-thumb-light)] dark:[--scrollbar-thumb-hover:var(--scrollbar-thumb-light-hover)]"
            type="auto"
            viewportProps={{ className: 'overscroll-contain' }}
            contentProps={{ className: 'rounded-md px-3 py-1.5' }}
            onClick={(event) => event.stopPropagation()}>
            {failureReason}
          </ScrollArea>
        }
        side="bottom"
        contentProps={{
          'aria-label': failureReason,
          collisionPadding: 8,
          className: 'max-w-72 p-0',
          onClick: (event) => event.stopPropagation()
        }}>
        {content}
      </NormalTooltip>
    )
  }

  return (
    // Disabling an asChild tooltip replaces its trigger, so keep it mounted through keyboard focus.
    <Tooltip
      content={statusText}
      placement="top"
      delay={300}
      isDisabled={!overflowing && !keyboardFocused}
      isOpen={keyboardFocused ? overflowing && tooltipOpen : undefined}
      onOpenChange={keyboardFocused ? setTooltipOpen : undefined}
      asChild>
      {content}
    </Tooltip>
  )
}

const DirectoryStatus = ({
  itemId,
  ...statusProps
}: Parameters<typeof KnowledgeItemStatusBadge>[0] & { itemId: string }) => {
  const { t } = useTranslation()
  const blocked = useSharedCacheValue(`knowledge.item.reindex_blocked.${itemId}` as const)
  if (!blocked) return <KnowledgeItemStatusBadge {...statusProps} />

  const reason = t('knowledge.reindex.directory_blocked')
  const status = resolveDataSourceStatusViewModel('failed')
  return (
    <div className="min-w-0">
      <KnowledgeItemStatusBadge status={status} failureReason={reason} statusText={t(status.labelKey)} />
      <OverflowTitle title={reason}>
        <div className="line-clamp-1 text-xs text-error">{reason}</div>
      </OverflowTitle>
    </div>
  )
}

const TruncatedGridCell = ({ text, className }: { text: string; className: string }) => {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const textRef = useRef<HTMLSpanElement>(null)
  const [overflowing, setOverflowing] = useState(false)
  const [keyboardFocused, setKeyboardFocused] = useState(false)
  const [tooltipOpen, setTooltipOpen] = useState(false)

  useEffect(() => {
    const label = textRef.current
    if (!element || !label) return undefined

    // Compare fractional widths so a visible ellipsis cannot be lost to integer rounding.
    const update = () => setOverflowing(label.getBoundingClientRect().width > element.getBoundingClientRect().width)
    update()

    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(update)
    observer.observe(element)
    observer.observe(label)
    return () => observer.disconnect()
  }, [element, text])

  useLayoutEffect(() => {
    if (keyboardFocused) setTooltipOpen(overflowing)
  }, [keyboardFocused, overflowing])

  return (
    // Disabling an asChild tooltip replaces its trigger, so keep it mounted through keyboard focus.
    <Tooltip
      content={text}
      placement="top"
      delay={300}
      isDisabled={!overflowing && !keyboardFocused}
      isOpen={keyboardFocused ? overflowing && tooltipOpen : undefined}
      onOpenChange={keyboardFocused ? setTooltipOpen : undefined}
      asChild>
      <div
        role="gridcell"
        ref={setElement}
        className={cn('relative truncate', className)}
        tabIndex={overflowing ? 0 : keyboardFocused ? -1 : undefined}
        onFocus={(event) => setKeyboardFocused(event.currentTarget.matches(':focus-visible'))}
        onBlur={() => setKeyboardFocused(false)}>
        {text}
        {/* Observe the natural width separately so the visible text keeps its native ellipsis. */}
        <span
          ref={textRef}
          aria-hidden="true"
          data-text={text}
          className="invisible absolute start-0 top-0 w-max before:content-[attr(data-text)]"
        />
      </div>
    </Tooltip>
  )
}

const KnowledgeItemRow = ({
  item,
  canForceReindex = true,
  selected,
  onToggleSelect,
  onClick,
  onDelete,
  onPreviewSource,
  onReindex,
  onRename,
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
  // Only settled files are renamed: their stored name is final and no job is writing under it.
  const canRename = Boolean(onRename) && item.type === 'file' && canReindex
  // Every row's primary click views its original content in-app: files/URLs delegate
  // preview/fallback/error handling to `previewSource`, directories drill into their children, and
  // notes open their stored `data.content`. All are status-independent — a note's text is present
  // from creation, well before its chunk view (`completed`) exists.
  const canActivate = true
  const typeLabel = t(dataSourceTypeDisplayConfig[item.type].filterLabelKey)
  const statusLabel = t(status.labelKey)
  const statusText = useMemo<ReactNode>(() => {
    if (item.type === 'directory' && item.status === 'preparing') {
      return <KnowledgeDirectoryCopyStatus itemId={item.id} />
    }
    if (item.status === 'processing') {
      return (
        <>
          {statusLabel}
          <KnowledgeItemFileProcessingProgress itemId={item.id} />
        </>
      )
    }
    if (item.status === 'embedding') {
      return (
        <>
          {statusLabel}
          <KnowledgeItemEmbeddingProgress itemId={item.id} />
        </>
      )
    }
    return statusLabel
  }, [item.id, item.status, item.type, statusLabel])
  const updatedAt = formatRelativeTime(item.updatedAt, language)
  const fullTitle = 'source' in item.data ? item.data.source : title

  // Row actions, surfaced via the whole-row right-click menu (replacing the old per-row more
  // button). Same shape the navigator's KnowledgeBaseRow uses, so presentation stays consistent.
  const contextMenuItems = useMemo<MenuAction[]>(() => {
    const items: MenuAction[] = []

    // Notes have no external source to preview — their original text opens via the row's primary
    // click — so the "preview original" action only applies to files, URLs, and directories.
    if (item.type !== 'note') {
      items.push({
        type: 'command',
        id: 'preview-source',
        label: t('knowledge.data_source.actions.preview_source'),
        icon: <BookOpen className="size-3.5" />,
        run: () => {
          void Promise.resolve(onPreviewSource()).catch((error) => {
            toast.error(formatErrorMessageWithPrefix(error, t('knowledge.data_source.preview.failed')))
          })
        }
      })
    }

    if (canViewChunks) {
      items.push({
        type: 'command',
        id: 'view-chunks',
        label: t('knowledge.data_source.actions.view_chunks'),
        icon: <Eye className="size-3.5" />,
        run: onViewChunks
      })
    }

    if (canReindex) {
      const reindex = (options?: { force?: boolean }) => {
        void Promise.resolve(onReindex(options)).catch((error) => {
          toast.error(formatErrorMessageWithPrefix(error, t('knowledge.data_source.reindex_failed')))
        })
      }
      items.push({
        type: 'command',
        id: 'reindex',
        label: t('knowledge.data_source.actions.reindex'),
        icon: <RefreshCw className="size-3.5" />,
        run: () => reindex()
      })
      // Folders already embed everything again, and BM25-only bases have no vectors to force.
      if (canForceReindex && item.type !== 'directory') {
        items.push({
          type: 'command',
          id: 'force-reindex',
          label: t('knowledge.data_source.actions.force_reindex'),
          icon: <RotateCcw className="size-3.5" />,
          run: () => reindex({ force: true })
        })
      }
    }

    if (canRename) {
      items.push({
        type: 'command',
        id: 'rename',
        label: t('knowledge.data_source.actions.rename'),
        icon: <Pencil className="size-3.5" />,
        run: () => onRename?.()
      })
    }

    items.push({ type: 'separator' })
    items.push({
      type: 'command',
      id: 'delete',
      label: t('knowledge.data_source.actions.delete'),
      icon: <Trash2 className="size-3.5" />,
      destructive: true,
      run: () => {
        void Promise.resolve(onDelete()).catch((error) => {
          toast.error(formatErrorMessageWithPrefix(error, t('knowledge.data_source.delete_failed')))
        })
      }
    })

    return items
  }, [
    canForceReindex,
    canReindex,
    canRename,
    canViewChunks,
    item.type,
    onDelete,
    onPreviewSource,
    onReindex,
    onRename,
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
    <CommandContextMenu location="resource.context" target={{ resourceId: item.id }} contributions={contextMenuItems}>
      <div
        role="row"
        data-knowledge-item-id={item.id}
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
            <span
              className={cn('text-sm text-foreground', item.type === 'directory' ? 'wrap-anywhere' : 'truncate')}
              title={fullTitle}>
              {title}
            </span>
            {item.status === 'failed' ? (
              <span className="line-clamp-1 text-xs text-muted-foreground">{failureReason}</span>
            ) : null}
          </div>
        </div>
        <TruncatedGridCell text={typeLabel} className="text-xs text-muted-foreground" />
        <div role="gridcell">
          <Status itemId={item.id} status={status} failureReason={failureReason} statusText={statusText} />
        </div>
        <TruncatedGridCell text={updatedAt} className="text-xs text-foreground-tertiary" />
        <div role="gridcell" className="flex items-center justify-center" onClick={(event) => event.stopPropagation()}>
          <KnowledgeRowActionsMenu resourceId={item.id} items={contextMenuItems} />
        </div>
      </div>
    </CommandContextMenu>
  )
}

export default KnowledgeItemRow
