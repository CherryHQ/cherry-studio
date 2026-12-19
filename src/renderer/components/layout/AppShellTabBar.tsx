import { Slot } from '@radix-ui/react-slot'
import { ArrowLeft, ArrowLeftToLine, CopyX, PanelRightClose, Pin, PinOff, Plus, X } from 'lucide-react'
import { isValidElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Kbd, Tooltip } from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { CommandContextMenu, type MenuAction } from '@renderer/components/command'
import { OpenInNewWindowIcon } from '@renderer/components/icons/WindowIcons'
import type { Tab, TabsContextValue } from '@renderer/hooks/tab'
import { useLeadingWindowControlsOverlay } from '@renderer/hooks/useLeadingWindowControlsOverlay'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { MINI_APP_ROUTE_PREFIX } from '@renderer/utils/miniAppKeepAlive'
import { isMac, isWin } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'

import { getSidebarLayout } from '../Sidebar'
import { WindowControls } from '../WindowControls'
import { openLaunchpadInNewTab } from './launchpadTab'
import { ShellTabBarActions, TabBarAccountMenu } from './ShellTabBarActions'
import { TabIcon } from './TabIcon'
import { useTabDrag } from './useTabDrag'

import './ShellNavigation.css'

// ─── Props ────────────────────────────────────────────────────────────────────

type AppShellTabBarProps = {
  tabs: Tab[]
  shortcutHints?: ReadonlyMap<string, string | undefined>
  activeTabId: string
  isTabStyleConnected?: boolean
  isFullscreen?: boolean
  isFocusedTab?: boolean
  hasWorkspaceNavigation?: boolean
  setActiveTab: (id: string) => void
  closeTab: (id: string) => void
  closeTabs: (ids: readonly string[], activateId?: string) => void
  openTab?: TabsContextValue['openTab']
  reorderTabs: (type: 'pinned' | 'normal', oldIndex: number, newIndex: number) => void
  pinTab: (id: string) => void
  unpinTab: (id: string) => void
  detachTab?: (id: string) => void
}

// ─── Drag item props (grouped to reduce sub-component prop count) ─────────────

interface DragItemProps {
  isDragging: boolean
  isGhost: boolean
  noTransition: boolean
  translateX: number
  onPointerDown: (e: React.PointerEvent) => void
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function TabBarLaunchpadButton({
  openTab,
  ref
}: {
  openTab: TabsContextValue['openTab']
  ref: React.Ref<HTMLButtonElement>
}) {
  const { t } = useTranslation()
  const label = t('title.launchpad')
  return (
    <Tooltip content={label} placement="bottom" delay={800}>
      <Button
        ref={ref}
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        onClick={() => openLaunchpadInNewTab(label, openTab)}
        className="shell-navigation-item sticky right-0 size-7 shrink-0 rounded-[10px] [-webkit-app-region:no-drag]">
        <Plus className="size-3.5" />
      </Button>
    </Tooltip>
  )
}

const TAB_DIVIDER_CLASS = 'h-3 w-px bg-border/80'
const DEFAULT_TAB_ICON_SIZE = 14
const MINI_APP_TAB_ICON_SIZE = 18

function getTabIconSize(tab: Pick<Tab, 'url'>): number {
  return tab.url.startsWith(MINI_APP_ROUTE_PREFIX) ? MINI_APP_TAB_ICON_SIZE : DEFAULT_TAB_ICON_SIZE
}

type PinnedTabButtonProps = {
  tab: Tab
  shortcutHint?: string
  iconSize: number
  isActive: boolean
  onSelect: () => void
  drag: DragItemProps
  tabRef: (el: HTMLButtonElement | null) => void
  ref?: React.Ref<HTMLButtonElement>
} & Omit<React.ComponentPropsWithoutRef<'button'>, 'onClick' | 'onPointerDown'>

const PinnedTabButton = ({
  tab,
  shortcutHint,
  iconSize,
  isActive,
  onSelect,
  drag,
  tabRef,
  ref,
  ...rest
}: PinnedTabButtonProps) => {
  return (
    <Tooltip placement="bottom" content={tab.title} delay={600}>
      {/* Spread `rest` (which carries injected ContextMenuTrigger props) first so the */}
      {/* drag handler / transform style / drag classes always win on a key collision. */}
      <button
        {...rest}
        ref={(el) => {
          tabRef(el)
          if (typeof ref === 'function') ref(el)
          else if (ref) ref.current = el
        }}
        data-tab-id={tab.id}
        data-active={isActive || undefined}
        type="button"
        onPointerDown={drag.onPointerDown}
        onClick={onSelect}
        title={tab.title}
        aria-label={tab.title}
        style={{
          ...rest.style,
          transform: `translateX(${drag.translateX}px)`,
          transition:
            drag.isDragging || drag.noTransition ? 'none' : 'transform 200ms ease, var(--app-nav-state-transition)',
          zIndex: drag.isDragging ? 50 : 'auto',
          opacity: drag.isGhost ? 0.3 : 1
        }}
        className={cn(
          'shell-navigation-item nodrag relative flex h-(--shell-pinned-tab-height) w-7 items-center justify-center rounded-full [-webkit-app-region:no-drag]',
          drag.isDragging ? 'cursor-grabbing' : 'cursor-default',
          rest.className
        )}>
        {shortcutHint ? (
          <Kbd className="rounded-full bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">{shortcutHint}</Kbd>
        ) : (
          <TabIcon tab={tab} size={iconSize} />
        )}
      </button>
    </Tooltip>
  )
}

type FocusedTabButtonProps = {
  tab: Tab
  onBack: () => void
  drag: DragItemProps
  tabRef: (el: HTMLButtonElement | null) => void
  ref?: React.Ref<HTMLButtonElement>
} & Omit<React.ComponentPropsWithoutRef<'button'>, 'onClick' | 'onPointerDown'>

const FocusedTabButton = ({ tab, onBack, drag, tabRef, ref, ...rest }: FocusedTabButtonProps) => {
  const { t } = useTranslation()
  const setRefs = useCallback(
    (el: HTMLButtonElement | null) => {
      tabRef(el)
      if (typeof ref === 'function') ref(el)
      else if (ref) ref.current = el
    },
    [tabRef, ref]
  )

  return (
    <button
      {...rest}
      ref={setRefs}
      data-tab-id={tab.id}
      data-ui="app.focused-tab-button"
      type="button"
      aria-label={t('common.back')}
      onPointerDown={drag.onPointerDown}
      onClick={onBack}
      style={{
        ...rest.style,
        transform: `translateX(${drag.translateX}px)`,
        transition: drag.isDragging || drag.noTransition ? 'none' : 'transform 150ms ease',
        opacity: drag.isGhost ? 0.3 : 1
      }}
      className={cn(
        'group nodrag flex h-8 w-auto shrink-0 appearance-none items-center gap-1.5 rounded-[8px] border-0 bg-transparent px-2.5 text-sm text-muted-foreground shadow-none transition-colors [-webkit-app-region:no-drag] hover:text-foreground',
        drag.isDragging ? 'cursor-grabbing' : 'cursor-pointer',
        rest.className
      )}>
      <ArrowLeft className="transition-colors group-hover:text-foreground" size={16} strokeWidth={1.7} aria-hidden />
      <span>{t('common.back')}</span>
    </button>
  )
}

type NormalTabButtonProps = {
  tab: Tab
  shortcutHint?: string
  iconSize: number
  isActive: boolean
  onSelect: () => void
  /** Mouse-initiated closes pass the tab's current width so the bar can freeze layout (Chrome-style). */
  onClose: (freezeWidth?: number) => void
  showClose?: boolean
  /** When set, the tab keeps this fixed width instead of flexing (close-in-place mode). */
  frozenWidth?: number | null
  /** Collapsing exit animation: the tab shrinks to zero width before it is removed. */
  isClosing?: boolean
  /** Whether the tab was the active one when its close started — pins its tone while collapsing. */
  closingWasActive?: boolean
  /** Animated unfreeze: the frozen width is gliding toward its natural flexed value. */
  isThawing?: boolean
  /** Chrome-style hairline in the gap left of this tab, splitting it from its predecessor. */
  showDivider?: boolean
  drag: DragItemProps
  tabRef: (el: HTMLButtonElement | null) => void
  ref?: React.Ref<HTMLButtonElement>
} & Omit<React.ComponentPropsWithoutRef<'button'>, 'onClick' | 'onPointerDown' | 'style' | 'className'>

const NormalTabButton = ({
  tab,
  shortcutHint,
  iconSize,
  isActive,
  onSelect,
  onClose,
  showClose = true,
  frozenWidth,
  isClosing = false,
  closingWasActive = false,
  isThawing = false,
  showDivider = false,
  drag,
  tabRef,
  ref,
  ...rest
}: NormalTabButtonProps) => {
  const { t } = useTranslation()
  const setRefs = useCallback(
    (el: HTMLButtonElement | null) => {
      tabRef(el)
      if (typeof ref === 'function') ref(el)
      else if (ref) ref.current = el
    },
    [tabRef, ref]
  )

  const canClose = showClose

  const closeFromPointer = (e: React.MouseEvent<HTMLElement>) => {
    const pointerType = (e.nativeEvent as MouseEvent & { pointerType?: string }).pointerType
    // Touch and pen devices without hover dispatch mouseleave before click, so
    // freezing on their synthetic click would leave the strip frozen forever.
    if (pointerType && pointerType !== 'mouse') {
      onClose()
      return
    }
    const tabButton = e.currentTarget.closest<HTMLElement>('[data-tab-id]')
    // Fractional width: freezing to a rounded offsetWidth would shift every tab
    // boundary at the freeze snap (flexbox resolves fractional widths).
    onClose(tabButton?.getBoundingClientRect().width || undefined)
  }

  return (
    // Spread injected ContextMenuTrigger props first; the explicit drag handler
    // below then overrides any colliding `onContextMenu` chain ordering. The
    // props type already excludes `onClick`/`onPointerDown`/`style`/`className`,
    // so the spread can't clobber those — the order is just belt-and-braces.
    <button
      {...rest}
      ref={setRefs}
      data-tab-id={tab.id}
      data-active={(isClosing ? closingWasActive : isActive) || undefined}
      data-hovered={(isClosing && !closingWasActive) || undefined}
      type="button"
      // Explicit name: the close button's aria-label must not leak into the
      // tab's accessible name via name-from-content.
      aria-label={tab.title}
      onPointerDown={drag.onPointerDown}
      onClick={(e) => {
        // Chromium's click events retain PointerEvent.pointerType, while the
        // following dblclick is a plain MouseEvent. Close on click #2 so touch
        // and pen can skip the mouse-only width freeze without closing twice.
        if (e.detail === 2 && canClose) {
          e.preventDefault()
          e.stopPropagation()
          closeFromPointer(e)
          return
        }
        onSelect()
      }}
      onAuxClick={(e) => {
        if (e.button === 1 && canClose) {
          e.preventDefault()
          e.stopPropagation()
          closeFromPointer(e)
        }
      }}
      onDoubleClick={(e) => {
        if (!canClose) return
        e.preventDefault()
        e.stopPropagation()
      }}
      style={{
        // Frozen tabs pin their flex-basis in px; the unfrozen value keeps the same
        // units so unfreezing animates smoothly (px→auto/percent widths cannot).
        // A closing tab collapses to zero width so its right siblings slide over.
        flex: isClosing ? '0 0 0px' : frozenWidth != null ? `0 0 ${frozenWidth}px` : '1 1 0px',
        borderInlineWidth: isClosing ? 0 : undefined,
        pointerEvents: isClosing ? 'none' : undefined,
        transform: `translateX(${drag.translateX}px)`,
        // Inline transition overrides the class `transition-all`, so every property
        // involved in the close/unfreeze animations must be listed here. `flex` is
        // transitioned ONLY during the collapse and the thaw glide — both interpolate
        // px→px flex-basis with grow pinned at 0. Everywhere else flex changes must
        // snap: animating flex-grow is never width-constant (entering the freeze, or
        // swapping the thawed px back to `flex: 1 1 0`, would wobble every sibling).
        transition:
          drag.isDragging || drag.noTransition
            ? 'none'
            : `var(--app-nav-state-transition), ${
                isClosing || isThawing
                  ? isClosing
                    ? 'transform 200ms ease, flex 200ms ease, margin 200ms ease, padding-inline 200ms ease, opacity 40ms linear 140ms'
                    : 'transform 200ms ease, flex 200ms ease, margin 200ms ease, padding-inline 200ms ease, opacity 200ms ease'
                  : 'transform 200ms ease, margin 200ms ease, padding-inline 200ms ease, opacity 200ms ease'
              }`,
        zIndex: drag.isDragging ? 50 : 'auto',
        // Keep the tab opaque through most of the collapse, then fade only near
        // the end so its surface cannot compress into a vertical line.
        opacity: drag.isGhost ? 0.3 : isClosing ? 0 : 1
      }}
      className={cn(
        'shell-navigation-item shell-tab nodrag group relative flex h-(--shell-tab-height) max-w-[160px] min-w-[56px] items-center gap-1.5 rounded-(--shell-tab-radius) px-2 [-webkit-app-region:no-drag]',
        drag.isDragging ? 'cursor-grabbing' : 'cursor-default',
        isClosing && '-mr-(--shell-tab-gap) min-w-0 overflow-hidden px-0'
      )}>
      {/* Offset the gap midpoint by the tab border and half the divider width. */}
      <span
        aria-hidden
        data-tab-divider
        data-visible={showDivider || undefined}
        className={cn(
          'pointer-events-none absolute top-1/2 -left-[calc(var(--shell-tab-gap)/2+1px)] -translate-y-1/2 transition-opacity duration-150',
          TAB_DIVIDER_CLASS,
          showDivider ? 'opacity-100' : 'opacity-0'
        )}
      />
      <TabIcon tab={tab} size={iconSize} className="shrink-0" />
      <span
        className="min-w-0 flex-1 overflow-hidden text-left font-normal text-xs/(--line-height-body-xs) whitespace-nowrap"
        style={{
          maskImage: 'linear-gradient(to right, black 80%, transparent 100%)',
          WebkitMaskImage: 'linear-gradient(to right, black 80%, transparent 100%)'
        }}>
        {tab.title}
      </span>
      {shortcutHint && (
        <Kbd className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
          {shortcutHint}
        </Kbd>
      )}
      {canClose &&
        !shortcutHint && (
          // Chrome-style right-side X: always visible on the active tab, hover-revealed
          // elsewhere. Hidden via opacity (not display) so it stays keyboard-focusable;
          // pointer events stay off until hover/focus so an invisible X never swallows clicks.
          <div
            role="button"
            tabIndex={0}
            aria-label={t('tab.close')}
            onClick={(e) => {
              e.stopPropagation()
              if (e.detail > 0) closeFromPointer(e)
              else onClose()
            }}
            onDoubleClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.stopPropagation()
                onClose()
              }
            }}
            className={cn(
              // Width collapses with the opacity so a hidden X frees its space for the
              // title instead of reserving a blank slot at the tab's right edge.
              'nodrag ml-auto flex h-[18px] shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-sm text-muted-foreground transition-all duration-150 hover:bg-foreground/10 hover:text-foreground focus-visible:bg-foreground/10 focus-visible:text-foreground',
              // A closing tab keeps its X visible (Chrome-style) — hover no longer
              // matches once pointer events are off, and the handover cleared isActive.
              isActive || isClosing
                ? 'w-[18px] opacity-100'
                : 'pointer-events-none w-0 opacity-0 group-hover:pointer-events-auto group-hover:w-[18px] group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:w-[18px] focus-visible:opacity-100'
            )}>
            <X size={10} />
          </div>
        )}
    </button>
  )
}

// ─── Tab right-click menu ─────────────────────────────────────────────────────

// ─── Tab capabilities (declarative rule table) ────────────────────────────────

interface TabCapabilities {
  /** Show a right-click context menu at all. */
  menu: boolean
  /** "Move to first" + drag-to-reorder, within the tab's own zone. */
  reorder: boolean
  /** Pin (normal) or unpin (pinned). */
  togglePin: boolean
  /** "Open in new window" (detach to its own window). */
  detach: boolean
  /** Close the tab (context-menu item + inline X). */
  close: boolean
  /** "Close other tabs" — every other normal tab; pinned tabs are exempt. */
  closeOthers: boolean
  /** "Close tabs to the right" — normal tabs after this one in the strip. */
  closeToRight: boolean
}

/**
 * Single source of truth for what a tab can do, derived from its zone and the
 * tab counts. Normal tabs can always be closed/detached; restorable tabs can also
 * be pinned. Transient mini-app tabs cannot be restored from the persistent pinned
 * store, so pinning is deliberately unavailable for them. If the last tab closes,
 * TabsProvider opens Launchpad as the empty-state fallback. Pinned tabs can be
 * closed via the context menu (no inline X), and the batch close actions only ever
 * clear the normal zone — pinned tabs are exempt as close *targets*, matching
 * browser convention. Reordering is per-zone. `normalIndex` is the tab's position
 * within the normal zone — required to offer "close tabs to the right"; for a
 * pinned tab every normal tab counts as being to its right.
 */
export function getTabCapabilities(
  tab: Pick<Tab, 'id' | 'isPinned' | 'metadata'>,
  ctx: { pinnedCount: number; normalCount: number; canDetach: boolean; normalIndex?: number }
): TabCapabilities {
  const detach = ctx.canDetach
  if (tab.isPinned) {
    const hasSiblings = ctx.pinnedCount > 1
    return {
      menu: true,
      reorder: hasSiblings,
      togglePin: true,
      detach,
      close: true,
      closeOthers: ctx.normalCount > 0,
      closeToRight: ctx.normalCount > 0
    }
  }
  const hasSiblings = ctx.normalCount > 1
  return {
    menu: true,
    reorder: hasSiblings,
    togglePin: tab.metadata?.transientMiniApp !== true,
    detach,
    close: true,
    closeOthers: hasSiblings,
    closeToRight: ctx.normalIndex !== undefined && ctx.normalIndex < ctx.normalCount - 1
  }
}

const TabRightClickMenu = ({
  tabId,
  isPinned,
  capabilities,
  onMoveToFirst,
  onTogglePin,
  onDetach,
  onClose,
  onCloseOthers,
  onCloseToRight,
  onOpenChange,
  children
}: {
  tabId: string
  isPinned: boolean
  capabilities: TabCapabilities
  onMoveToFirst: () => void
  onTogglePin: () => void
  onDetach: () => void
  onClose: () => void
  onCloseOthers: () => void
  onCloseToRight: () => void
  /** Mirrors the open state up to the bar, which counts an open menu as a lit tab. */
  onOpenChange?: (open: boolean) => void
  children: React.ReactNode
}) => {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const handleOpenChange = (open: boolean) => {
    setMenuOpen(open)
    onOpenChange?.(open)
  }

  const items = useMemo<MenuAction[]>(() => {
    const entries: Array<{ enabled: boolean; item: MenuAction }> = [
      {
        enabled: capabilities.reorder,
        item: {
          type: 'command',
          id: 'tab.move-to-first',
          label: t('tab.move_to_first'),
          icon: <ArrowLeftToLine size={14} />,
          run: onMoveToFirst
        }
      },
      {
        enabled: capabilities.togglePin,
        item: {
          type: 'command',
          id: 'tab.pin',
          label: isPinned ? t('tab.unpin') : t('tab.pin'),
          icon: isPinned ? <PinOff size={14} /> : <Pin size={14} />,
          run: onTogglePin
        }
      },
      {
        enabled: capabilities.detach,
        item: {
          type: 'command',
          id: 'tab.open-in-new-window',
          label: t('tab.open_in_new_window'),
          icon: <OpenInNewWindowIcon size={14} />,
          run: onDetach
        }
      },
      {
        enabled: capabilities.close,
        item: { type: 'separator' }
      },
      {
        enabled: capabilities.close,
        item: {
          type: 'command',
          id: 'tab.close',
          label: t('tab.close'),
          icon: <X size={14} />,
          run: onClose
        }
      },
      {
        enabled: capabilities.closeOthers,
        item: {
          type: 'command',
          id: 'tab.close-others',
          label: t('tab.close_others'),
          icon: <CopyX size={14} />,
          run: onCloseOthers
        }
      },
      {
        enabled: capabilities.closeToRight,
        item: {
          type: 'command',
          id: 'tab.close-to-right',
          label: t('tab.close_to_right'),
          icon: <PanelRightClose size={14} />,
          run: onCloseToRight
        }
      }
    ]
    return entries.filter((entry) => entry.enabled).map((entry) => entry.item)
  }, [t, isPinned, capabilities, onMoveToFirst, onTogglePin, onDetach, onClose, onCloseOthers, onCloseToRight])

  if (!capabilities.menu || items.length === 0) {
    return <>{children}</>
  }

  return (
    <CommandContextMenu
      location="resource.context"
      target={{ resourceId: tabId }}
      contributions={items}
      contentClassName="min-w-[130px]"
      onOpenChange={handleOpenChange}>
      {/* data-menu-open drives the tab's menu-open highlight. Unlike Radix's
          data-state, it is also set when the menu shows as a native OS popup. */}
      {isValidElement(children) ? <Slot data-menu-open={menuOpen || undefined}>{children}</Slot> : children}
    </CommandContextMenu>
  )
}

// ─── Main Component ───────────────────────────────────────────────────────────

export const AppShellTabBar = ({
  tabs,
  shortcutHints,
  activeTabId,
  isTabStyleConnected = false,
  isFullscreen = false,
  isFocusedTab = false,
  hasWorkspaceNavigation = false,
  setActiveTab,
  closeTab,
  closeTabs,
  openTab,
  reorderTabs,
  pinTab,
  unpinTab,
  detachTab
}: AppShellTabBarProps) => {
  const { t } = useTranslation()
  const [sidebarWidth] = usePersistCache('ui.sidebar.width')
  const isSidebarHidden = getSidebarLayout(sidebarWidth) === 'hidden'
  const isMacTransparentWindow = useMacTransparentWindow()
  const hasLeadingWindowControls = useLeadingWindowControlsOverlay()
  const [macWindowControls, setMacWindowControls] = useState<{
    width: number
    height: number
    scale: number
  } | null>(null)
  useLayoutEffect(() => {
    if (!isMac) return
    const overlay = (
      navigator as Navigator & {
        windowControlsOverlay?: EventTarget & { visible: boolean; getTitlebarAreaRect(): DOMRect }
      }
    ).windowControlsOverlay
    if (!overlay) return
    const update = () => {
      const { x, width, height } = overlay.getTitlebarAreaRect()
      if (!overlay.visible || height <= 0 || Math.abs(x + width - window.innerWidth) > 1) return
      const scale = window.devicePixelRatio
      // Native resize shifts x and rounds width; reserve changes only with titlebar height or scale.
      setMacWindowControls((current) =>
        current?.height === height && current.scale === scale
          ? current
          : { width: window.innerWidth - width, height, scale }
      )
    }
    update()
    overlay.addEventListener('geometrychange', update)
    window.addEventListener('resize', update)
    return () => {
      overlay.removeEventListener('geometrychange', update)
      window.removeEventListener('resize', update)
    }
  }, [])
  const leadingWindowControlsWidth =
    isMac && macWindowControls ? `${macWindowControls.width}px` : 'env(titlebar-area-x, 0px)'
  const tabLeadingInset = hasWorkspaceNavigation
    ? 'var(--workspace-navigation-tab-inset)'
    : (isMac || hasLeadingWindowControls) && !isFullscreen
      ? isFocusedTab
        ? `calc(${leadingWindowControlsWidth} + 2px)`
        : `max(0px, calc(${leadingWindowControlsWidth} - max(0.375rem, var(--sidebar-width, 0px)) + 2px))`
      : undefined
  // Chrome-style close-in-place: a pointer-initiated close freezes every normal
  // tab at the closed tab's width, so the next tab's X lands under the cursor for
  // repeated closing. Tabs re-flex once the mouse leaves the strip.
  const [frozenTabWidth, setFrozenTabWidth] = useState<number | null>(null)
  // Animated unfreeze: frozen width glides to its natural flexed value, then unfreezes.
  const [isThawing, setIsThawing] = useState(false)
  // Tabs currently playing their collapse animation (id → whether they were the
  // active tab when the close started); removal is deferred until the animation ends.
  const [closingTabIds, setClosingTabIds] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  // Tab under the cursor, and the one whose context menu is open — both count as
  // lit, so they suppress the dividers on either side of themselves.
  const [hoveredTabId, setHoveredTabId] = useState<string | null>(null)
  const [menuOpenTabId, setMenuOpenTabId] = useState<string | null>(null)
  // Pointer closes are registered before the double-rAF animation starts. This
  // deduplicates click/double-click sequences and lets concurrent closes skip
  // every tab that is already on its way out.
  const pendingCloseIdsRef = useRef(new Set<string>())
  const animationFrameIdsRef = useRef(new Set<number>())
  const closeTimersRef = useRef<number[]>([])
  const thawTimerRef = useRef<number | null>(null)
  const stripPointerInsideRef = useRef(false)
  const thawAfterCollapseRef = useRef(false)
  const handleStripMouseLeaveRef = useRef<() => void>(() => undefined)
  // The deferred close/handover callbacks (double-rAF + 200ms) must not act on
  // click-time closures: TabsProvider's closeTabs reads tabs/activeTabId
  // non-functionally, so a stale reference computes fallback/active decisions
  // against a world that no longer exists (e.g. two rapid closes skip the
  // launchpad fallback and leave a dangling active id).
  const closeTabRef = useRef(closeTab)
  closeTabRef.current = closeTab
  const setActiveTabRef = useRef(setActiveTab)
  setActiveTabRef.current = setActiveTab
  const requestTrackedAnimationFrame = useCallback((callback: FrameRequestCallback) => {
    const frameId = requestAnimationFrame((timestamp) => {
      animationFrameIdsRef.current.delete(frameId)
      callback(timestamp)
    })
    animationFrameIdsRef.current.add(frameId)
  }, [])
  useEffect(
    () => () => {
      animationFrameIdsRef.current.forEach((frameId) => cancelAnimationFrame(frameId))
      animationFrameIdsRef.current.clear()
      closeTimersRef.current.forEach((timer) => window.clearTimeout(timer))
      if (thawTimerRef.current != null) window.clearTimeout(thawTimerRef.current)
      pendingCloseIdsRef.current.clear()
    },
    []
  )

  const { pinnedTabs, normalTabs } = useMemo(() => {
    if (isFocusedTab) {
      return { pinnedTabs: [], normalTabs: tabs }
    }

    const pinned: Tab[] = []
    const normal: Tab[] = []
    for (const tab of tabs) {
      if (tab.isPinned) {
        pinned.push(tab)
      } else {
        normal.push(tab)
      }
    }
    return { pinnedTabs: pinned, normalTabs: normal }
  }, [isFocusedTab, tabs])
  const visualTabsRef = useRef<Tab[]>([])
  visualTabsRef.current = [...pinnedTabs, ...normalTabs]
  const activeTabIdRef = useRef(activeTabId)
  activeTabIdRef.current = activeTabId
  const hasUnpinnedTabs = normalTabs.length > 0
  const normalReorderStartIndex = 0
  // Shared input for `getTabCapabilities` — every per-tab affordance is derived
  // from this, so the render stays declarative.
  const tabContext = useMemo(
    () => ({ pinnedCount: pinnedTabs.length, normalCount: normalTabs.length, canDetach: !!detachTab }),
    [pinnedTabs.length, normalTabs.length, detachTab]
  )

  // ─── Context menu actions ───────────────────────────────────────────────────

  const handlePinToggle = useCallback(
    (tabId: string) => {
      const tab = tabs.find((t) => t.id === tabId)
      if (!tab) return
      if (tab.isPinned) {
        unpinTab(tabId)
      } else {
        pinTab(tabId)
      }
    },
    [tabs, pinTab, unpinTab]
  )

  const handleMoveToFirst = useCallback(
    (tabId: string) => {
      const tab = tabs.find((t) => t.id === tabId)
      if (!tab) return
      // `normalTabs`/`pinnedTabs` now mirror the TabsContext arrays that
      // `reorderTabs` splices (the default `chat` tab is no longer pulled out),
      // so the bar index maps straight onto the context index.
      const list = tab.isPinned ? pinnedTabs : normalTabs
      const currentIndex = list.findIndex((t) => t.id === tabId)
      const targetIndex = tab.isPinned ? 0 : normalReorderStartIndex
      if (currentIndex > targetIndex) {
        reorderTabs(tab.isPinned ? 'pinned' : 'normal', currentIndex, targetIndex)
      }
    },
    [tabs, pinnedTabs, normalTabs, normalReorderStartIndex, reorderTabs]
  )

  // Batch close actions only touch the normal zone — pinned tabs are exempt,
  // matching browser convention. The right-clicked tab is passed as the
  // preferred survivor so focus lands on it when the active tab gets closed.
  const handleCloseOthers = useCallback(
    (tabId: string) => {
      closeTabs(
        normalTabs.filter((t) => t.id !== tabId).map((t) => t.id),
        tabId
      )
    },
    [normalTabs, closeTabs]
  )

  const handleCloseToRight = useCallback(
    (tabId: string) => {
      // A pinned tab is not in normalTabs (index -1): the whole normal zone
      // sits to its right, so slice(0) closes every normal tab.
      const index = normalTabs.findIndex((t) => t.id === tabId)
      closeTabs(
        normalTabs.slice(index + 1).map((t) => t.id),
        tabId
      )
    },
    [normalTabs, closeTabs]
  )

  // ─── Drag logic (extracted to useTabDrag) ──────────────────────────────────

  const {
    tabBarRef,
    tabListRef: stripRef,
    rightInsetRef,
    tabRefs,
    noTransition,
    getTranslateX,
    handlePointerDown,
    handleTabClick,
    isDragging,
    isGhost
  } = useTabDrag({
    pinnedTabs,
    normalTabs,
    normalReorderStartIndex,
    canDetach: !!detachTab,
    reorderTabs,
    closeTab,
    setActiveTab
  })

  useLayoutEffect(() => {
    const shell = tabBarRef.current?.closest<HTMLElement>('[data-ui~="app.shell"]')
    if (!shell || !tabLeadingInset) return
    shell.style.setProperty('--shell-tab-leading-inset', tabLeadingInset)
    return () => {
      shell.style.removeProperty('--shell-tab-leading-inset')
    }
  }, [tabBarRef, tabLeadingInset])

  useLayoutEffect(() => {
    const strip = stripRef.current
    if (!strip) return

    const revealActiveTab = () => {
      const activeTab = tabRefs.current.get(activeTabId)
      if (!activeTab || strip.scrollWidth <= strip.clientWidth) return

      const { left, right } = strip.getBoundingClientRect()
      const { paddingLeft, paddingRight } = window.getComputedStyle(strip)
      const tabRect = activeTab.getBoundingClientRect()
      const visibleLeft = left + (Number.parseFloat(paddingLeft) || 0)
      const visibleRight =
        Math.min(right, rightInsetRef.current?.getBoundingClientRect().left ?? right) -
        (Number.parseFloat(paddingRight) || 0)
      if (tabRect.left < visibleLeft) {
        strip.scrollLeft += tabRect.left - visibleLeft
      } else if (tabRect.right > visibleRight) {
        strip.scrollLeft += tabRect.right - visibleRight
      }
    }

    // Switching styles changes tab gaps without resizing the strip. Zoom can change its width.
    revealActiveTab()
    const observer = new ResizeObserver(revealActiveTab)
    observer.observe(strip)
    return () => observer.disconnect()
  }, [activeTabId, isTabStyleConnected, rightInsetRef, stripRef, tabRefs])

  const handleSelectTab = useCallback(
    (tab: Tab) => {
      handleTabClick(tab.id)
    },
    [handleTabClick]
  )

  // ─── Tab dividers ───────────────────────────────────────────────────────────

  /** A tab that draws its own surface — its own edges already separate it, so the dividers beside it go. */
  const isTabLit = (tabId: string) =>
    tabId === activeTabId ||
    tabId === hoveredTabId ||
    tabId === menuOpenTabId ||
    closingTabIds.has(tabId) ||
    isDragging(tabId) ||
    isGhost(tabId)

  // A reorder drag only translates tabs; the arrays keep their pre-drop order,
  // so "the tab before me" no longer matches what the eye sees. Rather than
  // predict the visual order, drop every divider until the drag settles.
  const isReordering = normalTabs.some((tab) => isDragging(tab.id))

  // ─── Close-in-place freeze/thaw ─────────────────────────────────────────────

  /**
   * Width each normal tab would get once the strip un-freezes. Switching straight
   * back to `flex: 1 1 0%` cannot animate (grow-driven widths jump), so the thaw
   * glides the frozen px value to this target first, then swaps to flex.
   */
  const computeThawedTabWidth = () => {
    const strip = stripRef.current
    const pendingCloseIds = pendingCloseIdsRef.current
    const aliveTabs = normalTabs.filter((tab) => !pendingCloseIds.has(tab.id))
    const firstEl = aliveTabs[0] ? tabRefs.current.get(aliveTabs[0].id) : undefined
    if (!strip || !firstEl || aliveTabs.length === 0) return null
    // A scrolled overflowing strip breaks the viewport-rect math below (the first
    // tab sits behind the strip's left edge) — fall back to the instant unfreeze.
    if (strip.scrollLeft > 0) return null
    const stripStyle = window.getComputedStyle(strip)
    const gap = Number.parseFloat(stripStyle.columnGap) || 0
    const launchpad = rightInsetRef.current
    const rightLimit =
      strip.getBoundingClientRect().right -
      Number.parseFloat(stripStyle.paddingRight) -
      (launchpad ? launchpad.offsetWidth + gap : 0)
    // Tabs still collapsing left of the first alive tab shift its rect right by
    // their transient width; that space belongs to the post-close layout.
    const firstAliveIndex = normalTabs.findIndex((tab) => tab.id === aliveTabs[0].id)
    const closingBeforeFootprint = normalTabs
      .slice(0, firstAliveIndex)
      .filter((tab) => pendingCloseIds.has(tab.id))
      .reduce((sum, tab) => {
        const element = tabRefs.current.get(tab.id)
        if (!element) return sum
        const marginRight = Number.parseFloat(window.getComputedStyle(element).marginRight) || 0
        return sum + element.getBoundingClientRect().width + gap + marginRight
      }, 0)
    const available =
      rightLimit - (firstEl.getBoundingClientRect().left - closingBeforeFootprint) - (aliveTabs.length - 1) * gap
    if (available <= 0) return null
    // Keep the fraction: flexbox resolves fractional widths, and rounding here
    // would make the final frozen→flex swap visibly shift the strip.
    return Math.min(160, Math.max(56, available / aliveTabs.length))
  }

  const handleStripMouseLeave = () => {
    stripPointerInsideRef.current = false
    setHoveredTabId(null)
    if ([...pendingCloseIdsRef.current].some((id) => !closingTabIds.has(id))) {
      thawAfterCollapseRef.current = true
      return
    }
    if (frozenTabWidth == null) return
    // A leave→re-enter→leave during an in-flight glide must not fall through to
    // the instant unfreeze (a mid-transition swap snaps the remaining distance),
    // and the previous glide's timer must not fire into the restarted one.
    if (thawTimerRef.current != null) {
      window.clearTimeout(thawTimerRef.current)
      thawTimerRef.current = null
    }
    const target = computeThawedTabWidth()
    if (target == null || (target === frozenTabWidth && !isThawing)) {
      setIsThawing(false)
      setFrozenTabWidth(null)
      return
    }
    setIsThawing(true)
    setFrozenTabWidth(target)
    // Buffer over the 200ms glide: swapping while the CSS transition is still
    // running would snap the remaining distance instantly.
    thawTimerRef.current = window.setTimeout(() => {
      thawTimerRef.current = null
      setIsThawing(false)
      // The px value now matches the flexed width, so the swap is invisible.
      setFrozenTabWidth(null)
    }, 280)
  }
  handleStripMouseLeaveRef.current = handleStripMouseLeave

  // A growing tab set unfreezes immediately so new tabs use the current strip width.
  const prevNormalCountRef = useRef(normalTabs.length)
  useEffect(() => {
    if (normalTabs.length > prevNormalCountRef.current && frozenTabWidth != null) {
      if (thawTimerRef.current != null) {
        window.clearTimeout(thawTimerRef.current)
        thawTimerRef.current = null
      }
      setIsThawing(false)
      setFrozenTabWidth(null)
    }
    prevNormalCountRef.current = normalTabs.length
  }, [normalTabs.length, frozenTabWidth])

  // ─── Render ─────────────────────────────────────────────────────────────────

  return (
    <>
      <header
        ref={tabBarRef}
        data-ui="app.tab-bar"
        data-macos={isMac || undefined}
        style={{
          minHeight: isWin ? 'env(titlebar-area-height, 0px)' : undefined,
          paddingLeft: tabLeadingInset
        }}
        className={cn(
          'shell-navigation relative flex h-(--app-top-chrome-height) w-full shrink-0 items-center gap-2 select-none',
          !hasWorkspaceNavigation && '[-webkit-app-region:drag]',
          isMacTransparentWindow ? 'bg-transparent' : 'shell-navigation-surface',
          'pl-0'
        )}>
        {/* Keep Electron's draggable region clear of the workspace buttons to its left. */}
        {hasWorkspaceNavigation && (
          <div
            aria-hidden="true"
            className="shell-tab-bar-drag-region pointer-events-none absolute inset-y-0 right-0 left-(--workspace-navigation-tab-inset) [-webkit-app-region:drag]"
          />
        )}
        {!isMac && isSidebarHidden && !isFocusedTab && <TabBarAccountMenu align="start" />}
        {/* Tab buttons are no-drag; empty tabbar space remains available for moving the window. */}
        <div
          ref={stripRef}
          data-testid="app-shell-tab-strip"
          onFocus={({ currentTarget: strip, target }) => {
            if (!target.matches(':focus-visible')) return
            const tab = target.closest('[data-tab-id]')
            if (!tab || !strip.contains(tab)) return

            const left = strip.getBoundingClientRect().left + strip.clientLeft
            const right = left + strip.clientWidth
            const bounds = tab.getBoundingClientRect()
            if (bounds.left < left) strip.scrollLeft += bounds.left - left
            else if (bounds.right > right) strip.scrollLeft += bounds.right - right
          }}
          onMouseEnter={() => {
            stripPointerInsideRef.current = true
            thawAfterCollapseRef.current = false
          }}
          onMouseLeave={handleStripMouseLeave}
          // Padding keeps the tabs' halos inside the scroll clip; the margin cancels it.
          className="-my-[3px] -mr-2 -ml-3 flex min-w-0 flex-1 items-center gap-x-(--shell-tab-gap) self-stretch overflow-x-auto px-3 py-[3px] [&::-webkit-scrollbar]:hidden">
          {/* Pinned tabs */}
          {pinnedTabs.length > 0 && (
            <div className="shell-pinned-tabs flex h-(--shell-pinned-tab-height) shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
              {pinnedTabs.map((tab) => {
                const caps = getTabCapabilities(tab, tabContext)
                return (
                  <TabRightClickMenu
                    tabId={tab.id}
                    key={tab.id}
                    isPinned
                    capabilities={caps}
                    onMoveToFirst={() => handleMoveToFirst(tab.id)}
                    onTogglePin={() => handlePinToggle(tab.id)}
                    onDetach={() => detachTab?.(tab.id)}
                    onClose={() => closeTab(tab.id)}
                    onCloseOthers={() => handleCloseOthers(tab.id)}
                    onCloseToRight={() => handleCloseToRight(tab.id)}
                    onOpenChange={(open) =>
                      setMenuOpenTabId(open ? tab.id : (current) => (current === tab.id ? null : current))
                    }>
                    <PinnedTabButton
                      tab={tab}
                      shortcutHint={shortcutHints?.get(tab.id)}
                      iconSize={getTabIconSize(tab)}
                      isActive={tab.id === activeTabId}
                      onSelect={() => handleSelectTab(tab)}
                      drag={{
                        isDragging: isDragging(tab.id),
                        isGhost: isGhost(tab.id),
                        noTransition,
                        translateX: getTranslateX(tab.id, 'pinned'),
                        onPointerDown:
                          caps.reorder || caps.detach ? (e) => handlePointerDown(e, tab, 'pinned') : () => undefined
                      }}
                      tabRef={(el) => {
                        if (el) {
                          tabRefs.current.set(tab.id, el)
                        } else {
                          tabRefs.current.delete(tab.id)
                        }
                      }}
                    />
                  </TabRightClickMenu>
                )
              })}
            </div>
          )}

          {pinnedTabs.length > 0 && hasUnpinnedTabs && (
            <div aria-hidden data-tab-divider data-visible className={cn('mx-0.5 shrink-0', TAB_DIVIDER_CLASS)} />
          )}

          {/* Normal tabs — affordances come entirely from getTabCapabilities. */}
          {normalTabs.map((tab, index) => {
            const caps = isFocusedTab
              ? {
                  menu: true,
                  reorder: false,
                  togglePin: false,
                  detach: !!detachTab,
                  close: true,
                  closeOthers: false,
                  closeToRight: false
                }
              : getTabCapabilities(tab, { ...tabContext, normalIndex: index })
            if (isFocusedTab) {
              return (
                <TabRightClickMenu
                  tabId={tab.id}
                  key={tab.id}
                  isPinned={false}
                  capabilities={caps}
                  onMoveToFirst={() => handleMoveToFirst(tab.id)}
                  onTogglePin={() => handlePinToggle(tab.id)}
                  onDetach={() => detachTab?.(tab.id)}
                  onClose={() => closeTab(tab.id)}
                  onCloseOthers={() => handleCloseOthers(tab.id)}
                  onCloseToRight={() => handleCloseToRight(tab.id)}>
                  <FocusedTabButton
                    tab={tab}
                    onBack={() => {
                      if (handleTabClick(tab.id)) closeTab(tab.id)
                    }}
                    drag={{
                      isDragging: isDragging(tab.id),
                      isGhost: isGhost(tab.id),
                      noTransition,
                      translateX: getTranslateX(tab.id, 'normal'),
                      onPointerDown:
                        caps.reorder || caps.detach ? (e) => handlePointerDown(e, tab, 'normal') : () => undefined
                    }}
                    tabRef={(el) => {
                      if (el) {
                        tabRefs.current.set(tab.id, el)
                      } else {
                        tabRefs.current.delete(tab.id)
                      }
                    }}
                  />
                </TabRightClickMenu>
              )
            }
            const prevTab = normalTabs[index - 1]
            const showDivider = !!prevTab && !isReordering && !isTabLit(tab.id) && !isTabLit(prevTab.id)
            return (
              <TabRightClickMenu
                tabId={tab.id}
                key={tab.id}
                isPinned={false}
                capabilities={caps}
                onMoveToFirst={() => handleMoveToFirst(tab.id)}
                onTogglePin={() => handlePinToggle(tab.id)}
                onDetach={() => detachTab?.(tab.id)}
                onClose={() => closeTab(tab.id)}
                onCloseOthers={() => handleCloseOthers(tab.id)}
                onCloseToRight={() => handleCloseToRight(tab.id)}
                onOpenChange={(open) =>
                  setMenuOpenTabId(open ? tab.id : (current) => (current === tab.id ? null : current))
                }>
                <NormalTabButton
                  tab={tab}
                  shortcutHint={shortcutHints?.get(tab.id)}
                  iconSize={getTabIconSize(tab)}
                  isActive={tab.id === activeTabId}
                  onSelect={() => handleSelectTab(tab)}
                  onClose={(freezeWidth) => {
                    // Non-pointer closes (keyboard) remove immediately — the collapse
                    // animation and width freeze only make sense with a cursor parked
                    // on the strip.
                    if (!freezeWidth) {
                      closeTab(tab.id)
                      return
                    }
                    if (pendingCloseIdsRef.current.has(tab.id)) return
                    pendingCloseIdsRef.current.add(tab.id)
                    stripPointerInsideRef.current = true
                    if (thawTimerRef.current != null) {
                      window.clearTimeout(thawTimerRef.current)
                      thawTimerRef.current = null
                    }
                    setIsThawing(false)
                    setFrozenTabWidth(freezeWidth)
                    const wasActive = tab.id === activeTabIdRef.current
                    // Two-phase: let the freeze snap paint first, then start the
                    // collapse — otherwise the collapse transition starts from the
                    // flexed grow-based state and every sibling wobbles. The active
                    // handover happens in the SAME commit as the tone pinning: doing
                    // it earlier leaves the tab active-less but not yet pinned for a
                    // couple of frames, which flashes the hover tint.
                    requestTrackedAnimationFrame(() =>
                      requestTrackedAnimationFrame(() => {
                        const activeId = activeTabIdRef.current
                        const pendingCloseIds = pendingCloseIdsRef.current
                        if (pendingCloseIds.has(activeId)) {
                          const currentTabs = visualTabsRef.current
                          const activeIndex = currentTabs.findIndex((candidate) => candidate.id === activeId)
                          const rightTab = currentTabs
                            .slice(activeIndex + 1)
                            .find((candidate) => !pendingCloseIds.has(candidate.id))
                          const leftTab = [...currentTabs.slice(0, activeIndex)]
                            .reverse()
                            .find((candidate) => !pendingCloseIds.has(candidate.id))
                          const survivor = rightTab ?? leftTab
                          if (survivor) {
                            // Keep deferred callbacks in this frame consistent even
                            // before React propagates the new activeTabId prop.
                            activeTabIdRef.current = survivor.id
                            setActiveTabRef.current(survivor.id)
                          }
                        }
                        setClosingTabIds((prev) => (prev.has(tab.id) ? prev : new Map(prev).set(tab.id, wasActive)))
                        if (thawAfterCollapseRef.current && !stripPointerInsideRef.current) {
                          thawAfterCollapseRef.current = false
                          requestTrackedAnimationFrame(() => {
                            if (!stripPointerInsideRef.current) handleStripMouseLeaveRef.current()
                          })
                        }
                        closeTimersRef.current.push(
                          window.setTimeout(() => {
                            pendingCloseIdsRef.current.delete(tab.id)
                            setClosingTabIds((prev) => {
                              const nextMap = new Map(prev)
                              nextMap.delete(tab.id)
                              return nextMap
                            })
                            closeTabRef.current(tab.id)
                          }, 200)
                        )
                      })
                    )
                  }}
                  showClose={caps.close}
                  frozenWidth={frozenTabWidth}
                  isClosing={closingTabIds.has(tab.id)}
                  closingWasActive={closingTabIds.get(tab.id) ?? false}
                  isThawing={isThawing}
                  showDivider={showDivider}
                  onMouseEnter={() => setHoveredTabId(tab.id)}
                  onMouseLeave={() => setHoveredTabId((current) => (current === tab.id ? null : current))}
                  drag={{
                    isDragging: isDragging(tab.id),
                    isGhost: isGhost(tab.id),
                    noTransition,
                    translateX: getTranslateX(tab.id, 'normal'),
                    onPointerDown:
                      caps.reorder || caps.detach ? (e) => handlePointerDown(e, tab, 'normal') : () => undefined
                  }}
                  tabRef={(el) => {
                    if (el) {
                      tabRefs.current.set(tab.id, el)
                    } else {
                      tabRefs.current.delete(tab.id)
                    }
                  }}
                />
              </TabRightClickMenu>
            )
          })}
          {!isFocusedTab && isSidebarHidden && openTab && (
            <TabBarLaunchpadButton openTab={openTab} ref={rightInsetRef} />
          )}
        </div>

        {isFocusedTab ? (
          <div className="flex h-full shrink-0 items-stretch">
            {detachTab && (
              <div className="flex items-center pr-2 [-webkit-app-region:no-drag]">
                <Tooltip content={t('tab.open_in_new_window')} placement="bottom" delay={800}>
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={t('tab.open_in_new_window')}
                    onClick={() => detachTab(activeTabId)}
                    className="group size-8 cursor-pointer rounded-[8px] p-0">
                    <OpenInNewWindowIcon
                      className="text-foreground-tertiary transition-colors group-hover:text-foreground"
                      size={16}
                    />
                  </Button>
                </Tooltip>
              </div>
            )}
            <WindowControls />
          </div>
        ) : (
          <ShellTabBarActions />
        )}
      </header>
    </>
  )
}
