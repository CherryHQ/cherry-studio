import type { FC } from 'react'
import React, { useCallback, useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'

import { MenuItem, MenuList } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'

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
  /** Called instead of onClose on Escape, so callers can restore focus (e.g. to the editor). */
  onEscape?: () => void
  minWidth?: number
}

export const ActionMenu: FC<ActionMenuProps> = ({ show, position, items, onClose, onEscape, minWidth = 168 }) => {
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!show) return
    const onDocMouseDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose()
      }
    }
    // Capture phase, so Escape and Tab are handled here before an enclosing Dialog or find bar sees them.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (onEscape) {
          onEscape()
        } else {
          onClose()
        }
      } else if (e.key === 'Tab') {
        // The menu is portaled to the body, so Tab would leave it open behind the focus move.
        onClose()
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [show, onClose, onEscape])

  const menuItems = useMemo(() => items.map((it) => ({ ...it })), [items])

  const onMenuClick = useCallback(
    (key: string) => {
      const found = items.find((i) => i.key === key)
      if (found) found.onClick()
      onClose()
    },
    [items, onClose]
  )

  if (!show) return null

  const node = (
    <div
      ref={ref}
      style={{
        position: 'fixed',
        left: position.x,
        top: position.y,
        zIndex: 2000,
        background: 'var(--background)',
        border: '1px solid var(--border)',
        borderRadius: 6,
        boxShadow: '0 6px 16px rgba(0,0,0,0.12)',
        overflow: 'hidden',
        minWidth
      }}>
      <MenuList menu className="gap-0 p-1">
        {menuItems.map((item) => (
          <MenuItem
            key={item.key}
            icon={item.icon}
            label={item.label}
            className={cn('rounded-sm px-2 py-1.5', item.danger && 'text-destructive')}
            onClick={() => onMenuClick(item.key)}
          />
        ))}
      </MenuList>
    </div>
  )

  return createPortal(node, document.body)
}
