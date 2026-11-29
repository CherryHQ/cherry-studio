import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

/**
 * True while the surrounding MenuList opts into menu mode: the list and its
 * items take WAI-ARIA menu semantics (Refs #25724). Default rendering stays a
 * plain in-page list.
 */
const MenuListMenuContext = React.createContext(false)

// ---------------------------------------------------------------------------
// MenuItem
// ---------------------------------------------------------------------------

const menuItemVariants = cva(
  cn(
    'group relative flex w-full items-center gap-2.5 rounded-lg font-normal',
    'border border-transparent',
    'transition-[color] duration-150',
    'outline-none select-none',
    'focus-visible:bg-accent',
    'disabled:pointer-events-none disabled:opacity-40',
    '[&_svg]:pointer-events-none [&_svg]:shrink-0'
  ),
  {
    variants: {
      variant: {
        default: cn(
          'text-foreground',
          'hover:bg-accent',
          'data-[active=true]:bg-accent',
          'data-[active=true]:border-transparent'
        ),
        ghost: cn('text-foreground', 'hover:bg-accent', 'data-[active=true]:bg-accent')
      },
      size: {
        default: 'px-2.5 py-1.5 text-sm',
        sm: 'px-2.5 py-1 text-xs'
      }
    },
    defaultVariants: {
      variant: 'default',
      size: 'default'
    }
  }
)

type MenuItemProps = React.ComponentProps<'button'> &
  VariantProps<typeof menuItemVariants> & {
    icon?: React.ReactNode
    label: React.ReactNode
    labelClassName?: string
    description?: React.ReactNode
    descriptionLines?: number
    descriptionClassName?: string
    active?: boolean
    suffix?: React.ReactNode
    asChild?: boolean
  }

function MenuItem({
  className,
  variant,
  size,
  icon,
  label,
  labelClassName,
  description,
  descriptionLines,
  descriptionClassName,
  active,
  disabled,
  suffix,
  asChild,
  ref,
  tabIndex,
  ...props
}: MenuItemProps) {
  const Comp = asChild ? Slot : 'button'
  const inMenu = React.useContext(MenuListMenuContext)
  const descriptionStyle =
    descriptionLines && descriptionLines > 0
      ? ({
          display: '-webkit-box',
          WebkitBoxOrient: 'vertical',
          WebkitLineClamp: descriptionLines
        } as React.CSSProperties)
      : undefined

  return (
    <Comp
      ref={ref}
      type={asChild ? undefined : 'button'}
      role={inMenu ? (active !== undefined ? 'menuitemradio' : 'menuitem') : undefined}
      aria-checked={inMenu && active !== undefined ? active : undefined}
      tabIndex={tabIndex ?? (inMenu ? -1 : undefined)}
      data-active={active || undefined}
      data-slot="menu-item"
      disabled={disabled || undefined}
      className={cn(menuItemVariants({ variant, size }), className)}
      {...props}>
      {icon && <span className="flex shrink-0 items-center justify-center">{icon}</span>}
      <span className={cn('min-w-0 text-left', suffix && 'flex-1')}>
        <span className={cn('block truncate', labelClassName)}>{label}</span>
        {description && (
          <span
            className={cn(
              'mt-0.5 block text-[10px] text-muted-foreground',
              descriptionLines ? 'overflow-hidden' : '',
              descriptionClassName
            )}
            style={descriptionStyle}>
            {description}
          </span>
        )}
      </span>
      {suffix && <span className="ml-auto flex shrink-0 items-center">{suffix}</span>}
    </Comp>
  )
}

MenuItem.displayName = 'MenuItem'

// ---------------------------------------------------------------------------
// MenuList
// ---------------------------------------------------------------------------

type MenuListProps = React.ComponentProps<'div'> & {
  /**
   * Opt into the WAI-ARIA menu pattern: menu/menuitem roles, roving focus,
   * ArrowUp/ArrowDown, Home/End and single-character typeahead. Leave unset
   * for in-page lists. Escape, outside-click close and focus return stay with
   * the surrounding Popover (Refs #25724).
   */
  menu?: boolean
}

const TYPEAHEAD_RESET_MS = 500

const TABBABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function isRenderedAndInteractive(node: HTMLElement): boolean {
  for (let el: HTMLElement | null = node; el; el = el.parentElement) {
    if (el.hidden || el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true') return false
    const style = el.ownerDocument.defaultView?.getComputedStyle(el)
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
  }
  return true
}

/**
 * Tab pressed while the menu shell itself holds focus (after a click on its padding). Radix cancels that key and
 * every item has tabIndex -1, so nothing would move. Send focus to the next (or previous) tabbable element
 * after the element that opened the menu, which also dismisses a non-modal popup. Returns false when the
 * opener cannot be found, so the caller can fall back.
 */
function leaveFromShell(shell: HTMLElement, backwards: boolean): boolean {
  if (!shell.id) return false
  const doc = shell.ownerDocument
  const opener = Array.from(doc.querySelectorAll<HTMLElement>('[aria-controls]')).find(
    (node) => node.getAttribute('aria-controls') === shell.id
  )
  if (!opener) return false
  // Stay inside the dialog that owns the opener, and skip controls that are hidden (for example a retained
  // background tab) or that cannot take focus, so a Tab never lands somewhere the user cannot see.
  const scope = opener.closest<HTMLElement>('[role="dialog"], [role="alertdialog"], [aria-modal="true"]') ?? doc
  const tabbables = Array.from(scope.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (node) => !shell.contains(node) && !node.hasAttribute('data-radix-focus-guard') && isRenderedAndInteractive(node)
  )
  const index = tabbables.indexOf(opener)
  if (index === -1) return false
  const candidates = backwards ? tabbables.slice(0, index).reverse() : tabbables.slice(index + 1)
  for (const target of candidates) {
    target.focus()
    // Report success only when focus really moved, so the caller can fall back to the edge item.
    if (doc.activeElement === target) return true
  }
  return false
}

function MenuList({ className, menu = false, role, onKeyDown, ref, ...props }: MenuListProps) {
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const typeaheadRef = React.useRef({ chars: '', lastAt: 0 })

  const setRefs = React.useCallback(
    (node: HTMLDivElement | null) => {
      listRef.current = node
      const dispose = typeof ref === 'function' ? ref(node) : undefined
      if (ref && typeof ref !== 'function') ref.current = node
      return () => {
        listRef.current = null
        if (typeof dispose === 'function') dispose()
        else if (typeof ref === 'function') ref(null)
        else if (ref) ref.current = null
      }
    },
    [ref]
  )

  const menuItems = React.useCallback(
    () => Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-slot="menu-item"]:not([disabled])') ?? []),
    []
  )

  const moveFocus = React.useCallback(
    (delta: number) => {
      const items = menuItems()
      if (items.length === 0) return
      const index = items.indexOf(document.activeElement as HTMLElement)
      if (index === -1) {
        items[delta > 0 ? 0 : items.length - 1]?.focus()
      } else {
        items[(index + delta + items.length) % items.length]?.focus()
      }
    },
    [menuItems]
  )

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event)
    if (!menu) return
    // After a click on the menu padding the shell itself holds focus. Every item has tabIndex -1, so
    // Tab would find nothing to move to and stall there. Move focus to the edge item (last for Tab, first
    // for Shift+Tab), so the next Tab leaves the menu exactly as it does from any item.
    // Radix may already have cancelled this Tab (its focus scope does when the shell holds focus), so this
    // runs before the defaultPrevented check.
    if (event.key === 'Tab' && event.target === event.currentTarget) {
      event.preventDefault()
      if (leaveFromShell(event.currentTarget, event.shiftKey)) return
      const items = menuItems()
      const edge = event.shiftKey ? items[0] : items.at(-1)
      edge?.focus({ preventScroll: true })
      return
    }
    if (event.defaultPrevented) return
    // Never steal keys from an editable element embedded in the menu (for
    // example a search field in a filter menu).
    const target = event.target as HTMLElement | null
    if (target?.isContentEditable || target?.closest('input, textarea')) return
    // A portaled menu still bubbles through its React owners (for example
    // cmdk). Keep native button activation, but do not activate an owner row.
    if (event.key === 'Enter' || event.key === ' ') {
      if ((event.target as HTMLElement | null)?.closest('[data-slot="menu-item"]')) event.stopPropagation()
      return
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        moveFocus(1)
        return
      case 'ArrowUp':
        event.preventDefault()
        moveFocus(-1)
        return
      case 'Home':
        event.preventDefault()
        menuItems()[0]?.focus()
        return
      case 'End':
        event.preventDefault()
        menuItems().at(-1)?.focus()
        return
      default:
        break
    }
    // Single-character typeahead.
    if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) return
    const now = Date.now()
    const state = typeaheadRef.current
    state.chars = now - state.lastAt > TYPEAHEAD_RESET_MS ? event.key : state.chars + event.key
    state.lastAt = now
    // Repeated letters cycle single-character matches instead of building
    // an ever-longer prefix such as s/ss/sss.
    if (Array.from(state.chars.toLowerCase()).every((char) => char === event.key.toLowerCase())) {
      state.chars = event.key
    }
    const query = state.chars.toLowerCase()
    const items = menuItems()
    const activeIndex = items.indexOf(document.activeElement as HTMLElement)
    // With no focused item the search starts at the first one, so items[0] can match.
    const start = activeIndex === -1 ? 0 : activeIndex + (state.chars.length > 1 ? 0 : 1)
    const ordered = [...items.slice(start), ...items.slice(0, start)]
    const match = ordered.find((item) => item.textContent?.trim().toLowerCase().startsWith(query))
    if (match) {
      event.preventDefault()
      match.focus()
    }
  }

  React.useEffect(() => {
    if (!menu) return
    menuItems()[0]?.focus({ preventScroll: true })
    // Radix Presence can keep this node mounted when the popup reopens during its exit animation, so the mount
    // effect above does not run again. Focus the first item on each closed -> open transition of the node.
    const node = listRef.current
    if (!node) return
    const observer = new MutationObserver((records) => {
      const reopened =
        node.getAttribute('data-state') === 'open' && records.some((record) => record.oldValue === 'closed')
      if (reopened) menuItems()[0]?.focus({ preventScroll: true })
    })
    observer.observe(node, { attributes: true, attributeFilter: ['data-state'], attributeOldValue: true })
    return () => observer.disconnect()
  }, [menu, menuItems])

  return (
    <MenuListMenuContext.Provider value={menu}>
      <div
        ref={menu ? setRefs : ref}
        className={cn('flex flex-col gap-1', className)}
        onKeyDown={handleKeyDown}
        {...props}
        // After the spread, so a wrapper that merges its own role into this element (for
        // example Radix `PopoverContent asChild`, which sets role="dialog") cannot override it.
        role={menu ? 'menu' : role}
        // Also after the spread: `PopoverContent asChild` passes data-slot="popover-content", which would
        // otherwise hide the documented `[data-slot="menu-list"]` selector on converted menus.
        data-slot="menu-list"
      />
    </MenuListMenuContext.Provider>
  )
}

MenuList.displayName = 'MenuList'

// ---------------------------------------------------------------------------
// MenuDivider
// ---------------------------------------------------------------------------

type MenuDividerProps = React.ComponentProps<'div'>

function MenuDivider({ className, ref, ...props }: MenuDividerProps) {
  return (
    <div
      ref={ref}
      data-slot="menu-divider"
      role="separator"
      className={cn('my-1 h-px bg-border', className)}
      {...props}
    />
  )
}

MenuDivider.displayName = 'MenuDivider'

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export { MenuDivider, MenuItem, menuItemVariants, MenuList }
export type { MenuDividerProps, MenuItemProps, MenuListProps }
