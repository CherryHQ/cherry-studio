import { type LucideIcon, RotateCcw, Trash2 } from 'lucide-react'
import type { FC } from 'react'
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
  Tooltip
} from '@cherrystudio/ui'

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

  const deletedTime = formatDeletedTime(item.deletedAt)
  const displayName = item.name || t('settings.data.trash.unnamed')
  const deletedAtLabel = t('settings.data.trash.deleted_at', { time: deletedTime })
  const daysRemaining = computeDaysRemaining(item.deletedAt, retentionDays)
  const isBatchBlocked = isSectionBusy && !isRestoring

  return (
    <Item
      role="listitem"
      size="sm"
      className="flex-nowrap rounded-none border-0 px-0 py-2 ring-ring/50 ring-inset data-[selectable=true]:cursor-pointer data-[selectable=true]:has-[[data-slot=checkbox]:focus-visible]:ring-1"
      data-selectable={showSelection && !isSectionBusy}
      onClick={(event) => {
        if (showSelection && !isSectionBusy && !(event.target as Element).closest('button')) {
          onSelectedChange(!selected)
        }
      }}>
      {showSelection && (
        <Checkbox
          checked={selected}
          disabled={isSectionBusy}
          aria-label={t('settings.data.trash.selection.item', { name: displayName })}
          onCheckedChange={(checked) => onSelectedChange(checked === true)}
        />
      )}
      {(item.icon || Icon) && (
        <ItemMedia className="size-9 text-muted-foreground" aria-hidden="true">
          {item.icon || (Icon && <Icon className="size-4.5" />)}
        </ItemMedia>
      )}
      <ItemContent className="min-w-0">
        <ItemTitle className="block w-full truncate" title={displayName}>
          {displayName}
        </ItemTitle>
        <ItemDescription className="line-clamp-none flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs">
          {item.categoryLabel && <span>{item.categoryLabel} · </span>}
          {item.parentName && (
            <span className="truncate" title={item.parentName}>
              {t('settings.data.trash.owned_by', { name: item.parentName })}
              {' · '}
            </span>
          )}
          <span title={deletedAtLabel} aria-label={deletedAtLabel}>
            {deletedTime}
          </span>
          {daysRemaining !== null && (
            <span>
              {'· '}
              {daysRemaining === 0
                ? t('settings.data.trash.days_remaining_expired')
                : daysRemaining === 'less-than-day'
                  ? t('settings.data.trash.days_remaining_lt_one')
                  : t('settings.data.trash.days_remaining', { count: daysRemaining })}
            </span>
          )}
        </ItemDescription>
      </ItemContent>
      <ItemActions className="shrink-0 gap-1">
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
