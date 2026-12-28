import { useCallback, useMemo } from 'react'

import type { ResolvedAction } from './menuPresentation'
import { resolveSessionCommand, resolveSessionMenuActions, type SessionActionContext } from './sessionItemActions'

interface HistorySessionActions extends SessionActionContext {
  onDelete: () => void | Promise<void>
  onDeletePermanently?: () => void | Promise<void>
  onTogglePin?: () => void
  startEdit: () => void
}

export function useSessionMenuPreset<TItem>({
  getActionContext
}: {
  getActionContext: (item: TItem) => HistorySessionActions
}) {
  const getActions = useCallback(
    (item: TItem) => {
      const { onTogglePin, onDeletePermanently, ...state } = getActionContext(item)
      return resolveSessionMenuActions({
        ...state,
        canTogglePin: !!onTogglePin,
        canDeletePermanently: !!onDeletePermanently
      })
    },
    [getActionContext]
  )
  const onAction = useCallback(
    async (item: TItem, action: ResolvedAction, override?: Pick<HistorySessionActions, 'startEdit'>) => {
      const current = getActionContext(item)
      const command = resolveSessionCommand(
        { ...current, canTogglePin: !!current.onTogglePin, canDeletePermanently: !!current.onDeletePermanently },
        action.id
      )
      switch (command?.command) {
        case 'session.rename':
          return (override ?? current).startEdit()
        case 'session.toggle-pin':
          return current.onTogglePin?.()
        case 'session.delete':
          return current.onDelete()
        case 'session.delete-permanently':
          return current.onDeletePermanently?.()
      }
    },
    [getActionContext]
  )
  return useMemo(() => ({ getActions, onAction }), [getActions, onAction])
}
