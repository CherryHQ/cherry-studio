import type { ReactNode } from 'react'

import { Button, MenuItem, Tooltip } from '@cherrystudio/ui'
import { CommandContextMenu } from '@renderer/components/command'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'

import { SIDEBAR_ICON_PRESENTATION } from './constants'
import type { SidebarClickGuard } from './SidebarSortableList'
import { SidebarSortableList } from './SidebarSortableList'
import { SidebarTooltip } from './Tooltip'
import type { ResolvedSidebarEntry, SidebarIconPresentation, SidebarVisibleLayout } from './types'

export interface SidebarListProps {
  layout: SidebarVisibleLayout
  entries: ResolvedSidebarEntry[]
  onReorder?: (event: { oldIndex: number; newIndex: number }) => void
  onContextMenuOpenChange?: (open: boolean) => void
}

/**
 * Renders resolved shortcuts as one continuous, drag-reorderable list.
 * A single `SidebarSortableList` (one dnd-kit context) backs the whole list, so a
 * drag can move an item to any position regardless of its resource provider.
 */
export function SidebarList({ layout, ...props }: SidebarListProps) {
  if (layout === 'icon') return <IconList {...props} />
  return <FullList {...props} />
}

type ListProps = Omit<SidebarListProps, 'layout'>

function EntryContextMenu({
  resourceId,
  children,
  items,
  onOpenChange
}: {
  children: ReactNode
  resourceId: string
  items?: ResolvedSidebarEntry['contextMenuItems']
  onOpenChange?: (open: boolean) => void
}) {
  if (!items?.length) return <>{children}</>

  return (
    <CommandContextMenu
      location="resource.context"
      target={{ resourceId }}
      contributions={items}
      onOpenChange={onOpenChange}>
      {children}
    </CommandContextMenu>
  )
}

function createAuxClickHandler(entry: ResolvedSidebarEntry, guardClick: SidebarClickGuard) {
  if (entry.disabled || !entry.onOpenNewTab) return undefined
  return guardClick(entry.key, (e: React.MouseEvent) => {
    if (e.button === 1) {
      e.preventDefault()
      entry.onOpenNewTab?.()
    }
  })
}

// Cancel middle-button autoscroll on press and Linux primary-selection paste on release.
function preventMiddleClickDefault(e: React.MouseEvent) {
  if (e.button === 1) e.preventDefault()
}

function SidebarEntryIcon({
  entry,
  presentation
}: {
  entry: ResolvedSidebarEntry
  presentation: SidebarIconPresentation
}) {
  return (
    <span
      data-slot="sidebar-entry-icon"
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center"
      style={{ width: presentation.slotSize, height: presentation.slotSize }}>
      {entry.renderIcon({ ...presentation, active: !entry.disabled && entry.isActive })}
    </span>
  )
}

function IconList({ entries, onReorder, onContextMenuOpenChange }: ListProps) {
  return (
    <SidebarSortableList
      items={entries}
      itemKey="key"
      onReorder={onReorder}
      className="flex flex-col items-center gap-1 px-1.5 [-webkit-app-region:no-drag]">
      {(entry, guardClick) => {
        const isActive = !entry.disabled && entry.isActive

        return (
          <SidebarTooltip
            key={entry.key}
            content={entry.statusLabel ? `${entry.label} — ${entry.statusLabel}` : entry.label}>
            <EntryContextMenu
              resourceId={entry.key}
              items={entry.contextMenuItems}
              onOpenChange={onContextMenuOpenChange}>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={entry.label}
                aria-description={entry.statusLabel}
                aria-disabled={entry.disabled || undefined}
                aria-current={isActive ? 'page' : undefined}
                data-ui={entry.dataUi}
                data-active={isActive || undefined}
                data-dnd-row-control
                onClick={entry.disabled ? undefined : guardClick(entry.key, entry.onOpen)}
                onMouseDown={preventMiddleClickDefault}
                onMouseUp={preventMiddleClickDefault}
                onAuxClick={createAuxClickHandler(entry, guardClick)}
                className={cn(
                  'shell-navigation-item relative flex items-center justify-center rounded-full border-[0.5px] border-transparent [--app-nav-state-transition:none] aria-disabled:cursor-not-allowed',
                  isMac
                    ? "size-9 [&_svg:not([class*='size-'])]:size-4.5"
                    : "size-8.5 [&_svg:not([class*='size-'])]:size-4.25"
                )}>
                <SidebarEntryIcon
                  entry={entry}
                  presentation={isMac ? SIDEBAR_ICON_PRESENTATION.icon : SIDEBAR_ICON_PRESENTATION.compact}
                />
              </Button>
            </EntryContextMenu>
          </SidebarTooltip>
        )
      }}
    </SidebarSortableList>
  )
}

function FullSidebarEntry({
  entry,
  guardClick,
  onContextMenuOpenChange
}: {
  entry: ResolvedSidebarEntry
  guardClick: SidebarClickGuard
  onContextMenuOpenChange?: ListProps['onContextMenuOpenChange']
}) {
  const [labelRef, labelOverflows] = useTextOverflow<HTMLSpanElement>(entry.label)
  const isActive = !entry.disabled && entry.isActive
  const content =
    labelOverflows && entry.statusLabel ? `${entry.label} — ${entry.statusLabel}` : entry.statusLabel || entry.label

  // Keep the row mounted so resizing preserves focus and drag state.
  return (
    <div>
      <Tooltip
        content={content}
        placement="right"
        delay={400}
        fullWidthTrigger
        isOpen={labelOverflows || entry.statusLabel ? undefined : false}>
        <EntryContextMenu resourceId={entry.key} items={entry.contextMenuItems} onOpenChange={onContextMenuOpenChange}>
          <MenuItem
            variant="ghost"
            icon={<SidebarEntryIcon entry={entry} presentation={SIDEBAR_ICON_PRESENTATION.full} />}
            label={entry.label}
            labelRef={labelRef}
            aria-label={entry.label}
            aria-description={entry.statusLabel}
            active={isActive}
            aria-current={isActive ? 'page' : undefined}
            aria-disabled={entry.disabled || undefined}
            data-ui={entry.dataUi}
            data-dnd-row-control
            onClick={entry.disabled ? undefined : guardClick(entry.key, entry.onOpen)}
            onMouseDown={preventMiddleClickDefault}
            onMouseUp={preventMiddleClickDefault}
            onAuxClick={createAuxClickHandler(entry, guardClick)}
            className="shell-navigation-item rounded-full border-[0.5px] [--app-nav-state-transition:none] aria-disabled:cursor-not-allowed"
          />
        </EntryContextMenu>
      </Tooltip>
    </div>
  )
}

function FullList({ entries, onReorder, onContextMenuOpenChange }: ListProps) {
  return (
    <SidebarSortableList
      items={entries}
      itemKey="key"
      onReorder={onReorder}
      className="space-y-0.5 px-2 [-webkit-app-region:no-drag]">
      {(entry, guardClick) => (
        <FullSidebarEntry
          key={entry.key}
          entry={entry}
          guardClick={guardClick}
          onContextMenuOpenChange={onContextMenuOpenChange}
        />
      )}
    </SidebarSortableList>
  )
}
