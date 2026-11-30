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
  /**
   * The element the menu belongs to (the editor). On Tab the menu closes and focus moves to the control after
   * (or, with Shift, before) this element, because the portaled menu has no useful place of its own in the
   * tab order. Without it Tab only closes the menu.
   */
  anchor?: HTMLElement | null
}

const TABBABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function isVisible(node: HTMLElement): boolean {
  for (let el: HTMLElement | null = node; el; el = el.parentElement) {
    if (el.hidden || el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true') return false
    const style = el.ownerDocument.defaultView?.getComputedStyle(el)
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
  }
  return true
}

/** Focus the tabbable control that follows (or precedes) the anchor in document order, else the anchor itself. */
function focusBeside(anchor: HTMLElement, menu: HTMLElement | null, backwards: boolean) {
  const candidates = Array.from(anchor.ownerDocument.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (node) => !anchor.contains(node) && !menu?.contains(node) && isVisible(node)
  )
  const side = backwards ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING
  const ordered = candidates.filter((node) => anchor.compareDocumentPosition(node) & side)
  const target = backwards ? ordered.at(-1) : ordered[0]
  for (const node of target ? [target] : []) {
    node.focus()
    if (anchor.ownerDocument.activeElement === node) return
  }
  anchor.focus()
}

export const ActionMenu: FC<ActionMenuProps> = ({
  show,
  position,
  items,
  onClose,
  onEscape,
  minWidth = 168,
  anchor
}) => {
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
        // The menu is portaled to the body, so Tab would leave it open behind the focus move, and sequential
        // navigation would start from the end of the body. Hand focus to the neighbor of the anchor instead.
        onClose()
        if (anchor) {
          e.preventDefault()
          e.stopPropagation()
          focusBeside(anchor, ref.current, e.shiftKey)
        }
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [show, onClose, onEscape, anchor])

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
