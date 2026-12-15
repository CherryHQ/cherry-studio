import type { ReactNode } from 'react'
import { useCallback } from 'react'

import { CommandContextMenu } from '@renderer/components/command'
import { useLongPressToContextMenu } from '@renderer/hooks/useLongPress'

import { type ResourceListItemBase, useResourceListActions, useResourceListItemAccessors } from '../resourceList/base'
import { useSessionHoverPreviewContextMenu } from '../resourceList/SessionHoverPreview'
import { bindMenu, menuEntries, type MenuCommandBinding } from './bindMenu'
import type { ResolvedAction } from './menuPresentation'
import { runConfirmed } from './useCommandView'

type ResourceListActionContextMenuProps<T extends ResourceListItemBase, TActionContext = unknown> = {
  actions?: readonly ResolvedAction<TActionContext>[]
  getActions?: () => readonly ResolvedAction<TActionContext>[]
  location?: 'topic.context' | 'agent.session.context' | 'resource.context'
  target?: MenuCommandBinding['target']
  overlay?: MenuCommandBinding['overlay']
  commands?: MenuCommandBinding
  item: T
  children: ReactNode
  onAction?: (action: ResolvedAction<TActionContext>) => void | Promise<void>
}

export function ResourceListActionContextMenu<T extends ResourceListItemBase, TActionContext = unknown>({
  location = 'resource.context',
  target,
  overlay,
  commands,
  actions,
  getActions,
  item,
  children,
  onAction
}: ResourceListActionContextMenuProps<T, TActionContext>) {
  const listActions = useResourceListActions()
  const { getItemId } = useResourceListItemAccessors<T>()
  const onContextMenuOpenChange = useSessionHoverPreviewContextMenu(getItemId(item))

  const read = getActions ?? (() => actions ?? [])
  const origin = target ?? { resourceId: getItemId(item) }
  const binding = onAction
    ? bindMenu(location, origin, read, async (action) => {
        await runConfirmed(() => ({ confirm: action.confirm, run: () => onAction(action) }))
      })
    : menuEntries(location, origin, read, commands)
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
    <CommandContextMenu {...binding} overlay={overlay} onOpenChange={onContextMenuOpenChange}>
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
