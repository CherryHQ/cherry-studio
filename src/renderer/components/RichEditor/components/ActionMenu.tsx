import type { FC } from 'react'
import React, { useCallback, useEffect, useRef } from 'react'

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@cherrystudio/ui'

export interface ActionMenuItem {
  key: string
  label: React.ReactNode
  icon?: React.ReactNode
  danger?: boolean
  onClick: () => void
}

export interface ActionMenuProps {
  show: boolean
  position: { x: number; y: number }
  items: ActionMenuItem[]
  onClose: () => void
  minWidth?: number
}

/**
 * Menu opened at pointer coordinates (table row/column handles). It is a regular DropdownMenu anchored to an
 * invisible fixed point, so it gets menu roles, arrow-key navigation and Escape handling from the primitive.
 */
export const ActionMenu: FC<ActionMenuProps> = ({ show, position, items, onClose, minWidth = 168 }) => {
  const returnFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (show) returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }, [show])

  // The anchor is an invisible point, so there is nothing to return focus to. Put focus back on whatever had it
  // before the menu opened, unless a menu action already moved it somewhere.
  const handleCloseAutoFocus = useCallback((e: Event) => {
    e.preventDefault()
    const previous = returnFocusRef.current
    const active = document.activeElement
    if (previous?.isConnected && (!active || active === document.body)) previous.focus()
  }, [])

  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) onClose()
    },
    [onClose]
  )

  return (
    <DropdownMenu modal={false} open={show} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden="true"
          style={{ position: 'fixed', left: position.x, top: position.y, width: 0, height: 0, pointerEvents: 'none' }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={0}
        style={{ minWidth }}
        onCloseAutoFocus={handleCloseAutoFocus}>
        {items.map((item) => (
          <DropdownMenuItem
            key={item.key}
            variant={item.danger ? 'destructive' : 'default'}
            onSelect={() => item.onClick()}>
            {item.icon ? <span className="flex shrink-0 items-center justify-center">{item.icon}</span> : null}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
