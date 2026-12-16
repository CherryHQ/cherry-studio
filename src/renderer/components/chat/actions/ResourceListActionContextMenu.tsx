import type { ReactNode } from 'react'
import { useCallback } from 'react'

import { CommandContextMenu } from '@renderer/components/command'
import { useLongPressToContextMenu } from '@renderer/hooks/useLongPress'

import { type ResourceListItemBase, useResourceListActions, useResourceListItemAccessors } from '../resourceList/base'
import { useSessionHoverPreviewContextMenu } from '../resourceList/SessionHoverPreview'
import type { menuEntries } from './bindMenu'

export function ResourceListActionContextMenu<T extends ResourceListItemBase>({
  binding,
  item,
  children
}: {
  binding: ReturnType<typeof menuEntries>
  item: T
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
    <CommandContextMenu {...binding} onOpenChange={onContextMenuOpenChange}>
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
