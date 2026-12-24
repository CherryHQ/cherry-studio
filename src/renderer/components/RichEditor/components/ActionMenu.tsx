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
 * Moves focus to the next (+1) or previous (-1) tabbable element outside any open Radix menu, relative to `origin`.
 * When `origin` is not a tabbable candidate (-1), nothing is focused: the menu closes and, once unmounted, focus sits on `document.body`.
 */
const focusTabbableOutsideMenu = (origin: HTMLElement | null, direction: 1 | -1) => {
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>('a[href],button,input,select,textarea,iframe,[tabindex],[contenteditable]')
  ).filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.hasAttribute('disabled') &&
      !el.closest('[data-radix-menu-content]') &&
      // visibility:hidden elements are tabbable but cannot take focus. Opacity is not checked: opacity:0 elements
      // (transparent file inputs) remain focusable. Falls back to true where checkVisibility is unavailable (jsdom).
      (el.checkVisibility?.({ visibilityProperty: true }) ?? true)
  )

  const startIndex = origin ? candidates.indexOf(origin) : -1
  if (startIndex === -1) return
  // Tries each neighbor until one actually takes focus; Chromium silently ignores focus() on hidden elements.
  for (let i = startIndex + direction; i >= 0 && i < candidates.length; i += direction) {
    candidates[i].focus()
    if (document.activeElement === candidates[i]) return
  }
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

  // Radix runs this handler before its own Tab interception (composeEventHandlers), so preventDefault() opts out of it;
  // closing afterwards keeps focus from being trapped inside the menu.
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Tab') return
      event.preventDefault()
      focusTabbableOutsideMenu(returnFocusRef.current, event.shiftKey ? -1 : 1)
      onClose()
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
        onCloseAutoFocus={handleCloseAutoFocus}
        onKeyDown={handleKeyDown}>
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
