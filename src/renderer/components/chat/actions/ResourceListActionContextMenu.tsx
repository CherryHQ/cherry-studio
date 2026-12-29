import { MoreHorizontal } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { CommandContextMenu, CommandPopupMenu } from '@renderer/components/command'
import { useLongPressToContextMenu } from '@renderer/hooks/useLongPress'
import { cn } from '@renderer/utils/style'

import {
  ResourceList,
  type ResourceListItemBase,
  useResourceListActions,
  useResourceListItemAccessors
} from '../resourceList/base'
import { useSessionHoverPreviewContextMenu } from '../resourceList/SessionHoverPreview'
import type { menuEntries } from './bindMenu'

export function ResourceListActionContextMenu<T extends ResourceListItemBase>({
  binding,
  item,
  contentClassName,
  onOpenChange,
  children
}: {
  binding: ReturnType<typeof menuEntries>
  item: T
  contentClassName?: string
  onOpenChange?: (open: boolean) => void
  children: ReactNode
}) {
  const listActions = useResourceListActions()
  const { getItemId } = useResourceListItemAccessors<T>()
  const onContextMenuOpenChange = useSessionHoverPreviewContextMenu(getItemId(item))

  // Set the active context-menu item on the right-click itself, not via `onOpenChange`:
  // open-change does not include the clicked row, while this wrapper fires for both
  // Cherry and native presentation modes.
  const markActiveItem = useCallback(() => listActions.openContextMenu(getItemId(item)), [listActions, getItemId, item])

  // Touch pointers don't reliably fire `contextmenu`, so a sustained hold
  // dispatches a synthetic one at the press point. The synthetic event bubbles
  // through this same wrapper (row identity) into CommandContextMenu, which
  // keeps cherry/native handling identical to right-click — including the
  // topic pin (favorite) entry.
  const longPress = useLongPressToContextMenu()

  return (
    <CommandContextMenu
      {...binding}
      contentClassName={contentClassName}
      onOpenChange={(open) => {
        onContextMenuOpenChange(open)
        onOpenChange?.(open)
      }}>
      <span
        className="contents"
        onClickCapture={longPress.onClickCapture}
        onContextMenu={markActiveItem}
        onPointerCancel={longPress.onPointerCancel}
        onPointerDown={longPress.onPointerDown}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}>
        {children}
      </span>
    </CommandContextMenu>
  )
}

export const CONVERSATION_ROW_MENU_CLASS_NAME = 'min-w-48'

export function ConversationRowPopupMenu({
  binding,
  itemId,
  active,
  onOpenChange
}: {
  binding: ReturnType<typeof menuEntries>
  itemId: string
  active: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const updateHoverPreview = useSessionHoverPreviewContextMenu(itemId)

  return (
    <span onClick={(event) => event.stopPropagation()}>
      <CommandPopupMenu
        {...binding}
        align="end"
        side="bottom"
        contentClassName={CONVERSATION_ROW_MENU_CLASS_NAME}
        onOpenChange={(open) => {
          updateHoverPreview(open)
          onOpenChange(open)
        }}>
        <ResourceList.GroupHeaderActionButton
          aria-label={t('common.more')}
          className={cn('size-5 min-h-5 min-w-5', active && 'bg-muted text-foreground!')}>
          <MoreHorizontal />
        </ResourceList.GroupHeaderActionButton>
      </CommandPopupMenu>
    </span>
  )
}
