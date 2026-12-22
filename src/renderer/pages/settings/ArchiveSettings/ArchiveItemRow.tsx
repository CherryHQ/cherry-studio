import { type LucideIcon, RotateCcw, Trash2 } from 'lucide-react'
import { type ComponentProps, type FC, type RefObject, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Checkbox,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  NormalTooltip,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import type { ArchiveItem } from './archive'
import { computeDaysRemaining, formatDeletedTime } from './archive'

interface ArchiveItemRowProps {
  icon?: LucideIcon
  item: ArchiveItem
  retentionDays: number
  isRestoring: boolean
  showSelection: boolean
  selected: boolean
  onSelectedChange: (selected: boolean) => void
  /** Any row in this section has a mutation in flight — they share one instance. */
  isSectionBusy?: boolean
  onRestore: (item: ArchiveItem) => void
  onDelete: (item: ArchiveItem) => void
}

const ArchiveSelectionCheckbox = ({
  displayName,
  titleRef,
  className,
  ...props
}: ComponentProps<typeof Checkbox> & { displayName: string; titleRef: RefObject<HTMLDivElement | null> }) => {
  const [open, setOpen] = useState(false)

  return (
    <NormalTooltip
      content={displayName}
      open={open}
      onOpenChange={(nextOpen) => {
        const title = titleRef.current
        setOpen(nextOpen && !!title && title.scrollWidth > title.clientWidth)
      }}
      contentProps={{
        className: 'max-w-[min(20rem,var(--radix-tooltip-content-available-width))] wrap-anywhere',
        collisionPadding: 8,
        onClick: (event) => event.stopPropagation()
      }}>
      {/* A separate trigger preserves the checkbox's checked-state styling. */}
      <div className={cn('flex shrink-0', className)}>
        <Checkbox {...props} />
      </div>
    </NormalTooltip>
  )
}

const ArchiveItemRow: FC<ArchiveItemRowProps> = ({
  icon: Icon,
  item,
  retentionDays,
  isRestoring,
  showSelection,
  selected,
  onSelectedChange,
  isSectionBusy = false,
  onRestore,
  onDelete
}) => {
  const { t } = useTranslation()
  const titleRef = useRef<HTMLDivElement>(null)

  const deletedTime = formatDeletedTime(item.deletedAt)
  const displayName = item.name || t('settings.data.trash.unnamed')
  const deletedAtLabel = t('settings.data.trash.deleted_at', { time: deletedTime })
  const daysRemaining = computeDaysRemaining(item.deletedAt, retentionDays)
  const isBatchBlocked = isSectionBusy && !isRestoring

  const hasMedia = Boolean(item.icon || Icon)
  // Fix the checkbox, media and action tracks so spanning text cannot widen them.
  const compactColumns = showSelection
    ? hasMedia
      ? '@max-[14rem]/archive-list:grid-cols-[1.25rem_2.25rem_minmax(0,1fr)_4.25rem]'
      : '@max-[14rem]/archive-list:grid-cols-[1.25rem_minmax(0,1fr)_4.25rem]'
    : hasMedia
      ? '@max-[14rem]/archive-list:grid-cols-[2.25rem_minmax(0,1fr)_4.25rem]'
      : '@max-[14rem]/archive-list:grid-cols-[minmax(0,1fr)_4.25rem]'

  return (
    <Item
      role="listitem"
      size="sm"
      className={cn(
        'rounded-none border-0 px-0 py-2 data-[selectable=true]:cursor-pointer',
        '@max-[14rem]/archive-list:grid @max-[14rem]/archive-list:gap-x-1.5 @max-[14rem]/archive-list:gap-y-1',
        compactColumns
      )}
      data-selectable={showSelection && !isSectionBusy}
      onClick={(event) => {
        if (showSelection && !isSectionBusy && !(event.target as Element).closest('button')) {
          onSelectedChange(!selected)
        }
      }}>
      {showSelection && (
        <ArchiveSelectionCheckbox
          displayName={displayName}
          titleRef={titleRef}
          className="@max-[14rem]/archive-list:col-start-1 @max-[14rem]/archive-list:row-start-1"
          checked={selected}
          disabled={isSectionBusy}
          aria-label={t('settings.data.trash.selection.item', { name: displayName })}
          onCheckedChange={(checked) => onSelectedChange(checked === true)}
        />
      )}
      {hasMedia && (
        <ItemMedia
          className={cn(
            'size-9 text-muted-foreground @max-[14rem]/archive-list:row-start-1 @max-[14rem]/archive-list:translate-y-0! @max-[14rem]/archive-list:self-center!',
            showSelection ? '@max-[14rem]/archive-list:col-start-2' : '@max-[14rem]/archive-list:col-start-1'
          )}
          aria-hidden="true">
          {item.icon || (Icon && <Icon className="size-4.5" />)}
        </ItemMedia>
      )}
      <ItemContent className="min-w-0 basis-16 @max-[14rem]/archive-list:contents">
        <ItemTitle
          ref={titleRef}
          className="block w-full min-w-0 truncate @max-[14rem]/archive-list:col-[-3/-1] @max-[14rem]/archive-list:row-start-1"
          title={displayName}>
          {displayName}
        </ItemTitle>
        <ItemDescription className="line-clamp-none flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs wrap-anywhere @max-[14rem]/archive-list:col-[1/-2] @max-[14rem]/archive-list:row-start-2 @max-[14rem]/archive-list:line-clamp-2 @max-[14rem]/archive-list:text-wrap">
          {item.categoryLabel && <span>{item.categoryLabel} · </span>}
          {item.parentName && (
            <span className="truncate @max-[14rem]/archive-list:whitespace-normal" title={item.parentName}>
              {t('settings.data.trash.owned_by', { name: item.parentName })}
              {' · '}
            </span>
          )}
          <span title={deletedAtLabel} aria-label={deletedAtLabel}>
            {deletedTime}
          </span>
          {daysRemaining !== null && (
            <span>
              {' · '}
              {daysRemaining === 0
                ? t('settings.data.trash.days_remaining_expired')
                : daysRemaining === 'less-than-day'
                  ? t('settings.data.trash.days_remaining_lt_one')
                  : t('settings.data.trash.days_remaining', { count: daysRemaining })}
            </span>
          )}
        </ItemDescription>
      </ItemContent>
      <ItemActions className="ms-auto shrink-0 gap-1 @max-[14rem]/archive-list:col-[-2/-1] @max-[14rem]/archive-list:row-start-2 @max-[14rem]/archive-list:ms-0 @max-[14rem]/archive-list:justify-self-end @max-[14rem]/archive-list:self-center">
        <Tooltip title={t('settings.data.trash.restore.label')}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-8 text-muted-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
            aria-label={t('settings.data.trash.restore.label')}
            aria-disabled={isBatchBlocked || undefined}
            loading={isRestoring}
            onClick={() => {
              if (!isBatchBlocked) onRestore(item)
            }}>
            {!isRestoring && <RotateCcw aria-hidden="true" />}
          </Button>
        </Tooltip>
        <Tooltip title={t('settings.data.trash.permanent_delete.label')}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-8 text-muted-foreground hover:text-destructive focus-visible:text-destructive aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
            aria-label={t('settings.data.trash.permanent_delete.label')}
            aria-disabled={isBatchBlocked || undefined}
            disabled={isRestoring}
            onClick={() => {
              if (!isRestoring && !isSectionBusy) onDelete(item)
            }}>
            <Trash2 aria-hidden="true" />
          </Button>
        </Tooltip>
      </ItemActions>
    </Item>
  )
}

export default ArchiveItemRow
