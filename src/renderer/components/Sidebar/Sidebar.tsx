import '../layout/ShellNavigation.css'
import { Search } from 'lucide-react'
import React, { useCallback, useEffect, useRef, useState } from 'react'

import { Button } from '@cherrystudio/ui'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useLeadingWindowControlsOverlay } from '@renderer/hooks/useLeadingWindowControlsOverlay'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'

import { getSidebarDisplayWidthCss, getSidebarLayout } from './constants'
import { SidebarFooter, type SidebarFooterActions } from './SidebarFooter'
import { SidebarList } from './SidebarList'
import { SidebarTooltip } from './Tooltip'
import type { ResolvedSidebarEntry, SidebarUser, SidebarVisibleLayout } from './types'
import { useSidebarResize } from './useSidebarResize'

const FLOATING_SIDEBAR_ANIMATION_MS = 200
const SIDEBAR_TOP_PADDING = 'pt-[var(--shell-content-inset,0.375rem)]'

export interface SidebarProps {
  width: number
  setWidth: (width: number) => void
  entries: ResolvedSidebarEntry[]
  fixedEntry?: ResolvedSidebarEntry
  emptyHint?: string
  user?: SidebarUser
  isFloating?: boolean
  floatingOpen?: boolean
  isFullscreen?: boolean
  searchLabel?: string
  extensionsLabel?: string
  actions?: SidebarFooterActions
  userAction?: SidebarFooterActions
  extraContent?: (layout: SidebarVisibleLayout) => React.ReactNode
  onHoverChange?: (visible: boolean) => void
  onResizePreview?: (width: number | null) => void
  onResizeCollapse?: (previousWidth: number) => void
  onSearchClick?: () => void
  onExtensionsClick?: () => void
  renderUserTrigger?: (trigger: React.ReactElement) => React.ReactElement
  onEntriesReorder?: (event: { oldIndex: number; newIndex: number }) => void
  onDismiss?: () => void
}

export function Sidebar({
  width,
  setWidth,
  entries,
  fixedEntry,
  emptyHint,
  user,
  isFloating = false,
  floatingOpen = true,
  isFullscreen = false,
  searchLabel = '',
  extensionsLabel = '',
  actions,
  userAction,
  extraContent,
  onHoverChange,
  onResizePreview,
  onResizeCollapse,
  onSearchClick,
  onExtensionsClick,
  renderUserTrigger,
  onEntriesReorder,
  onDismiss
}: SidebarProps) {
  const isMacTransparentWindow = useMacTransparentWindow()
  const hasLeadingWindowControls = useLeadingWindowControlsOverlay()
  const { sidebarRef, startResizing } = useSidebarResize(width, setWidth, onResizePreview, onResizeCollapse)
  const { isPresent: floatingPresent } = useExitPresence(
    isFloating && floatingOpen ? true : null,
    FLOATING_SIDEBAR_ANIMATION_MS
  )
  const hoverTimeout = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const contextMenuOpenRef = useRef(false)
  const footerOverlayOpenRef = useRef(false)
  const floatingPointerInsideRef = useRef(false)
  const layout = getSidebarLayout(width)
  const showFooter = Boolean(extensionsLabel || onExtensionsClick || actions || userAction || user)
  const showSearch = Boolean(onSearchClick)

  const handleDismiss = useCallback(() => {
    onDismiss?.()
  }, [onDismiss])

  const clearHoverDismiss = useCallback(() => {
    if (!hoverTimeout.current) return

    clearTimeout(hoverTimeout.current)
    hoverTimeout.current = null
  }, [])

  const scheduleHoverDismiss = useCallback(() => {
    clearHoverDismiss()
    if (floatingOpen) hoverTimeout.current = setTimeout(handleDismiss, 300)
  }, [clearHoverDismiss, floatingOpen, handleDismiss])

  useEffect(() => clearHoverDismiss, [clearHoverDismiss, floatingOpen])

  const handleContextMenuOpenChange = useCallback(
    (open: boolean) => {
      contextMenuOpenRef.current = open
      setContextMenuOpen(open)

      if (open) {
        clearHoverDismiss()
        return
      }

      if (isFloating && !floatingPointerInsideRef.current && !footerOverlayOpenRef.current) {
        scheduleHoverDismiss()
      }
    },
    [clearHoverDismiss, isFloating, scheduleHoverDismiss]
  )

  const handleFooterOverlayOpenChange = useCallback(
    (open: boolean) => {
      footerOverlayOpenRef.current = open

      if (open) {
        clearHoverDismiss()
        return
      }

      if (isFloating && !floatingPointerInsideRef.current && !contextMenuOpenRef.current) {
        scheduleHoverDismiss()
      }
    },
    [clearHoverDismiss, isFloating, scheduleHoverDismiss]
  )

  if (isFloating && !floatingPresent) return null

  const listProps = {
    entries,
    onReorder: onEntriesReorder,
    onContextMenuOpenChange: handleContextMenuOpenChange
  }
  const windowDragClassName = contextMenuOpen ? '[-webkit-app-region:no-drag]' : '[-webkit-app-region:drag]'
  const contentLayout = isFloating ? 'full' : layout
  const emptyState =
    entries.length === 0 && contentLayout === 'full' && emptyHint ? (
      <p className="px-4 py-3 text-xs text-muted-foreground [-webkit-app-region:no-drag]">{emptyHint}</p>
    ) : null
  const shortcutsContent = contentLayout !== 'hidden' && (
    <>
      <SidebarList layout={contentLayout} {...listProps} />
      {fixedEntry && (
        <div className={cn(entries.length > 0 && (contentLayout === 'icon' ? 'mt-1' : 'mt-0.5'))}>
          <SidebarList
            layout={contentLayout}
            entries={[fixedEntry]}
            onContextMenuOpenChange={handleContextMenuOpenChange}
          />
        </div>
      )}
      {extraContent?.(contentLayout)}
      {emptyState}
    </>
  )

  const footerProps = {
    user,
    renderUserTrigger,
    userAction,
    actions,
    extensionsLabel,
    onExtensionsClick,
    onOverlayOpenChange: handleFooterOverlayOpenChange
  }

  // --- Floating sidebar ---
  if (isFloating) {
    return (
      <div
        className={cn('fixed inset-0 z-40', !floatingOpen && 'motion-reduce:hidden')}
        inert={!floatingOpen}
        onClick={handleDismiss}>
        <div
          className={cn(
            'shell-navigation fixed top-0 bottom-0 left-0 flex w-43.5 select-none flex-col rounded-r-[12px] bg-sidebar shadow-lg shadow-black/15 backdrop-blur-2xl backdrop-saturate-150 dark:shadow-black/25 motion-reduce:animate-none',
            floatingOpen
              ? 'animate-in slide-in-from-left-2'
              : 'animate-out fill-mode-forwards fade-out-0 slide-out-to-left-full',
            '[-webkit-app-region:no-drag]',
            (isMac && !isFullscreen) || hasLeadingWindowControls
              ? 'pt-[env(titlebar-area-height)]'
              : !isMac && SIDEBAR_TOP_PADDING
          )}
          style={{ animationDuration: `${FLOATING_SIDEBAR_ANIMATION_MS}ms` }}
          onClick={(event) => event.stopPropagation()}
          onMouseLeave={() => {
            floatingPointerInsideRef.current = false
            if (!contextMenuOpenRef.current && !footerOverlayOpenRef.current) {
              scheduleHoverDismiss()
            }
          }}
          onMouseEnter={() => {
            floatingPointerInsideRef.current = true
            clearHoverDismiss()
          }}>
          {showSearch && (
            <div className="px-3 py-2">
              <Button
                type="button"
                variant="ghost"
                aria-label={searchLabel}
                onClick={() => {
                  onSearchClick?.()
                  handleDismiss()
                }}
                className="flex cursor-pointer items-center gap-2 rounded-md bg-sidebar-accent/50 px-2.5 py-1.5 text-muted-foreground text-xs transition-colors [-webkit-app-region:no-drag] hover:bg-accent">
                <Search size={13} />
                <span>{searchLabel}</span>
              </Button>
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto py-1 [&::-webkit-scrollbar]:hidden">{shortcutsContent}</div>

          {showFooter && (
            <div className="shrink-0">
              <SidebarFooter layout="full" {...footerProps} />
            </div>
          )}
        </div>
      </div>
    )
  }

  // --- Hidden sidebar (hover zone + resize handle) ---
  if (layout === 'hidden') {
    return (
      <div ref={sidebarRef} className="relative h-full w-1.5 shrink-0">
        <div
          className="absolute inset-y-0 left-0 z-50 w-4 [-webkit-app-region:no-drag]"
          onMouseEnter={() => {
            if (hoverTimeout.current) clearTimeout(hoverTimeout.current)
            hoverTimeout.current = setTimeout(() => onHoverChange?.(true), 200)
          }}
          onMouseLeave={() => {
            if (hoverTimeout.current) clearTimeout(hoverTimeout.current)
          }}>
          <div
            onMouseDown={(event) => {
              onHoverChange?.(false)
              startResizing(event)
            }}
            className="group/handle h-full w-full cursor-col-resize">
            <div className="ml-0.5 h-full w-0.5 rounded-full bg-border-strong opacity-0 transition-opacity group-hover/handle:opacity-100" />
          </div>
        </div>
      </div>
    )
  }

  // --- Visible sidebar (icon / full) ---
  return (
    <div
      ref={sidebarRef}
      style={{ width: getSidebarDisplayWidthCss(width) }}
      className={cn(
        'shell-navigation group/sidebar relative z-20 flex h-full shrink-0 select-none flex-col',
        windowDragClassName,
        isMacTransparentWindow ? 'bg-transparent' : 'shell-navigation-surface'
      )}>
      {/* Search */}
      {showSearch &&
        (layout === 'full' ? (
          <div className="px-3 py-2">
            <Button
              type="button"
              variant="ghost"
              aria-label={searchLabel}
              onClick={onSearchClick}
              className="flex cursor-pointer items-center gap-2 rounded-md bg-sidebar-accent px-2.5 py-1.5 text-muted-foreground text-xs transition-colors [-webkit-app-region:no-drag] hover:bg-accent">
              <Search size={13} />
              <span>{searchLabel}</span>
            </Button>
          </div>
        ) : (
          <div className="flex justify-center py-1.5 [-webkit-app-region:no-drag]">
            <SidebarTooltip content={searchLabel}>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={searchLabel}
                onClick={onSearchClick}
                className={cn(
                  'flex items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground',
                  isMac ? 'size-9' : 'size-8.5'
                )}>
                <Search size={16} strokeWidth={1.6} />
              </Button>
            </SidebarTooltip>
          </div>
        ))}

      {/* Content */}
      <div
        className={cn(
          'min-h-0 flex-1 overflow-y-auto pb-1 [&::-webkit-scrollbar]:hidden',
          isMac && (isFullscreen ? 'pt-(--shell-tab-top)' : 'pt-1'),
          // Keep the focus halo inside the scroll clip while aligning the first icon with the tab bar.
          isMac && !isFullscreen && layout === 'icon' && '-mt-1'
        )}>
        {shortcutsContent}
      </div>

      {/* Footer */}
      {showFooter && (
        <div className="shrink-0">
          <SidebarFooter layout={layout} {...footerProps} />
        </div>
      )}

      {/* Resize handle */}
      <div
        onMouseDown={startResizing}
        className="group/handle absolute top-0 right-0 bottom-0 z-50 w-0.75 cursor-col-resize [-webkit-app-region:no-drag]">
        <div className="h-full w-full bg-border opacity-0 transition-opacity group-hover/handle:opacity-100" />
      </div>
    </div>
  )
}
