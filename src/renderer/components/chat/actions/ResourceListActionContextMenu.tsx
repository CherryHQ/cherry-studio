import { PointerSensor, useDragDropManager } from '@dnd-kit/react'
import type { ReactNode } from 'react'
import { useCallback, useMemo } from 'react'

import { CommandContextMenu, type CommandContextMenuExtraItem } from '@renderer/components/command'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { useLongPressToContextMenu } from '@renderer/hooks/useLongPress'

import { type ResourceListItemBase, useResourceListActions, useResourceListItemAccessors } from '../resourceList/base'
import { useSessionHoverPreviewContextMenu } from '../resourceList/SessionHoverPreview'
import { actionsToCommandMenuExtraItems } from './actionMenuItems'
import type { ResolvedAction } from './actionTypes'

type ResourceListActionContextMenuProps<T extends ResourceListItemBase, TActionContext = unknown> = {
  actions?: readonly ResolvedAction<TActionContext>[]
  getActions?: () => readonly ResolvedAction<TActionContext>[]
  item: T
  children: ReactNode
  onAction: (action: ResolvedAction<TActionContext>) => void | Promise<void>
}

const EMPTY_ACTIONS: readonly ResolvedAction[] = []
const EMPTY_EXTRA_ITEMS: readonly CommandContextMenuExtraItem[] = []

/**
 * Resource-list (topics, agent sessions, …) row context menu, rendered through the
 * command system's CommandContextMenu so it honors the `menu.presentation_mode`
 * preference (Cherry vs Native). Actions map to extra items; an action's inline
 * confirm becomes a `ConfirmActionPopup` that runs the action in-dialog (a native
 * OS menu cannot host an inline dialog).
 */
export function ResourceListActionContextMenu<T extends ResourceListItemBase, TActionContext = unknown>({
  actions,
  getActions,
  item,
  children,
  onAction
}: ResourceListActionContextMenuProps<T, TActionContext>) {
  const manager = useDragDropManager()
  const listActions = useResourceListActions()
  const { getItemId } = useResourceListItemAccessors<T>()
  const onContextMenuOpenChange = useSessionHoverPreviewContextMenu(getItemId(item))

  const runAction = useCallback(
    async (action: ResolvedAction<TActionContext>) => {
      if (!action.availability.enabled) return
      const confirm = action.confirm
      if (confirm) {
        // Confirm gates a fallible action: ConfirmActionPopup runs it in-dialog and
        // surfaces failures (toast + retry), so a rejected action is never silent.
        await ConfirmActionPopup.show({
          title: confirm.title,
          content: confirm.description ?? confirm.content,
          okText: confirm.confirmText,
          cancelText: confirm.cancelText,
          danger: confirm.destructive,
          action: () => onAction(action)
        })
        return
      }
      await onAction(action)
    },
    [onAction]
  )

  const extraItems = useMemo(
    () =>
      actionsToCommandMenuExtraItems(
        actions ?? (EMPTY_ACTIONS as readonly ResolvedAction<TActionContext>[]),
        runAction
      ),
    [actions, runAction]
  )
  const getExtraItems = useCallback(
    () => (getActions ? actionsToCommandMenuExtraItems(getActions(), runAction) : extraItems),
    [extraItems, getActions, runAction]
  )

  // Set the active context-menu item on the right-click itself, not via `onOpenChange`:
  // open-change does not include the clicked row, while this wrapper fires for both
  // Cherry and native presentation modes.
  const markActiveItem = useCallback(() => listActions.openContextMenu(getItemId(item)), [listActions, getItemId, item])

  // Touch pointers don't reliably fire `contextmenu`, so a sustained hold
  // dispatches a synthetic one at the press point. The synthetic event bubbles
  // through this same wrapper (row identity) into CommandContextMenu, which
  // keeps cherry/native handling identical to right-click — including the
  // topic pin (favorite) entry.
  const longPress = useLongPressToContextMenu({
    onLongPress(pointerDown) {
      if (!manager) return
      const { activatorEvent, status } = manager.dragOperation
      if (activatorEvent === pointerDown && (status.initializing || status.dragging)) {
        manager.registry.sensors.get(PointerSensor)?.destroy()
      }
    }
  })

  return (
    <CommandContextMenu
      location="webcontents.context"
      onOpenChange={onContextMenuOpenChange}
      extraItems={getActions ? EMPTY_EXTRA_ITEMS : extraItems}
      getExtraItems={getActions ? getExtraItems : undefined}>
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
