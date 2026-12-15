import { motion, useReducedMotion } from 'motion/react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useResizeDrag } from '@renderer/hooks/useResizeDrag'
import { useWindowScopedPersistCache } from '@renderer/hooks/useWindowScopedPersistCache'
import { cn } from '@renderer/utils/style'

import { CHAT_SHELL_TRANSITION } from './paneLayout'
import { BOTTOM_PANE_CLIP_COLLAPSED, RIGHT_PANE_CLIP_REVEALED } from './rightPaneTransition'
import { getHorizontalSplitterProps } from './splitterA11y'
import { useElevatedComposerInset } from './useElevatedComposerInset'
import {
  getBottomPaneSpaceCap,
  resolveDockedBottomHeight,
  WORKBENCH_BOTTOM_CLOSE_DRAG_OVERSHOOT,
  WORKBENCH_BOTTOM_MIN_HEIGHT
} from './workbenchDockLayout'

const dockedPaneBackground = 'bg-[color:var(--shell-conversation-surface,var(--chat-message-well-solid))]'

const resolveMainRegion = (pane: HTMLElement) => {
  const region = pane.closest('[data-chat-app-shell-main-region]')
  return region instanceof HTMLElement ? region : null
}

function useBottomMainRegionHeight(paneRef: RefObject<HTMLDivElement | null>): number | null {
  const [height, setHeight] = useState<number | null>(null)

  useLayoutEffect(() => {
    const pane = paneRef.current
    if (!pane) return
    const region = resolveMainRegion(pane)
    if (!region) return

    const update = () => {
      const h = region.getBoundingClientRect().height
      const next = h > 0 ? h : null
      setHeight((current) => (current === next ? current : next))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(region)
    return () => observer.disconnect()
  }, [paneRef])

  return height
}

export interface BottomPaneHostProps {
  open: boolean
  maximized?: boolean
  dockDragActive?: boolean
  children?: ReactNode
  onDragClose?: () => void
  onResizingChange?: (active: boolean) => void
  className?: string
}

/**
 * Bottom dock host inside the conversation column. Owns independent horizontal
 * splitter sizing (remembered separately from right-pane width) and independent maximize/restore.
 */
export function BottomPaneHost({
  open,
  maximized = false,
  dockDragActive = false,
  children,
  onDragClose,
  onResizingChange,
  className
}: BottomPaneHostProps) {
  const { t } = useTranslation()
  const reduceMotion = useReducedMotion()
  const paneRef = useRef<HTMLDivElement>(null)
  const mainRegionHeight = useBottomMainRegionHeight(paneRef)

  const [rawStoredHeight, setStoredHeight] = useWindowScopedPersistCache(
    'ui.agent.workbench.bottom_height',
    'ui.window.agent.workbench.bottom_height'
  )
  const storedHeight = typeof rawStoredHeight === 'number' && Number.isFinite(rawStoredHeight) ? rawStoredHeight : null
  const [liveHeight, setLiveHeight] = useState<number | null>(null)
  const pendingHeightRef = useRef<number | null>(null)
  const paneBottomRef = useRef(0)
  const pendingDragCloseRef = useRef(false)
  const rafIdRef = useRef<number | null>(null)
  const onDragCloseRef = useRef(onDragClose)
  const onResizingChangeRef = useRef(onResizingChange)
  useLayoutEffect(() => {
    onDragCloseRef.current = onDragClose
    onResizingChangeRef.current = onResizingChange
  }, [onDragClose, onResizingChange])

  const effectiveHeight =
    mainRegionHeight === null
      ? Math.max(WORKBENCH_BOTTOM_MIN_HEIGHT, liveHeight ?? storedHeight ?? 240)
      : resolveDockedBottomHeight(mainRegionHeight, liveHeight ?? storedHeight)
  const spaceCap = mainRegionHeight === null ? null : getBottomPaneSpaceCap(mainRegionHeight)
  const splitterMinHeight =
    mainRegionHeight === null
      ? WORKBENCH_BOTTOM_MIN_HEIGHT
      : Math.min(WORKBENCH_BOTTOM_MIN_HEIGHT, getBottomPaneSpaceCap(mainRegionHeight))
  const splitterMaxHeight = spaceCap ?? Math.max(WORKBENCH_BOTTOM_MIN_HEIGHT, effectiveHeight)

  const cancelPendingRaf = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
  }, [])

  const handleMouseMove = useCallback(
    (moveEvent: MouseEvent, stop: () => void) => {
      const geometricHeight = paneBottomRef.current - moveEvent.clientY
      if (geometricHeight < WORKBENCH_BOTTOM_MIN_HEIGHT - WORKBENCH_BOTTOM_CLOSE_DRAG_OVERSHOOT) {
        pendingHeightRef.current = null
        pendingDragCloseRef.current = true
        stop()
        return
      }
      const maxCap = spaceCap ?? Math.max(WORKBENCH_BOTTOM_MIN_HEIGHT, geometricHeight)
      pendingHeightRef.current = Math.min(maxCap, Math.max(WORKBENCH_BOTTOM_MIN_HEIGHT, Math.round(geometricHeight)))

      if (rafIdRef.current !== null) return
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null
        setLiveHeight(pendingHeightRef.current)
      })
    },
    [spaceCap]
  )

  const commitHeight = useCallback(
    (requested: number) => {
      if (mainRegionHeight === null) {
        setStoredHeight(Math.max(WORKBENCH_BOTTOM_MIN_HEIGHT, Math.round(requested)))
        return
      }
      const cap = getBottomPaneSpaceCap(mainRegionHeight)
      const currentEffective = resolveDockedBottomHeight(mainRegionHeight, storedHeight)
      const nextEffective = resolveDockedBottomHeight(mainRegionHeight, Math.min(requested, cap))
      if (nextEffective !== currentEffective) {
        setStoredHeight(nextEffective)
      }
    },
    [mainRegionHeight, setStoredHeight, storedHeight]
  )

  const handleResizeEnd = useCallback(() => {
    cancelPendingRaf()
    if (pendingHeightRef.current !== null) {
      commitHeight(pendingHeightRef.current)
      pendingHeightRef.current = null
    }
    setLiveHeight(null)
  }, [cancelPendingRaf, commitHeight])

  const { isResizing, startResizing: startResizeDrag } = useResizeDrag({
    onMove: handleMouseMove,
    onEnd: handleResizeEnd,
    cursor: 'row-resize'
  })

  useEffect(() => cancelPendingRaf, [cancelPendingRaf])

  useEffect(() => {
    if (isResizing || !pendingDragCloseRef.current) return
    pendingDragCloseRef.current = false
    onDragCloseRef.current?.()
  }, [isResizing])

  const startResizing = useCallback(
    (event: ReactMouseEvent) => {
      paneBottomRef.current = paneRef.current?.getBoundingClientRect().bottom ?? event.clientY + effectiveHeight
      startResizeDrag(event)
    },
    [effectiveHeight, startResizeDrag]
  )

  const hasContent = open && children !== null && children !== undefined
  const isMaximized = hasContent && maximized
  const pointerBlockedForResizing = isResizing || dockDragActive
  useLayoutEffect(() => {
    onResizingChangeRef.current?.(pointerBlockedForResizing)
  }, [pointerBlockedForResizing])

  const composerInset = useElevatedComposerInset(paneRef, isMaximized, resolveMainRegion)
  const transition = isResizing || reduceMotion ? { duration: 0 } : CHAT_SHELL_TRANSITION

  return (
    <motion.div
      ref={paneRef}
      initial={false}
      animate={
        !hasContent
          ? { height: 0, opacity: 0, clipPath: BOTTOM_PANE_CLIP_COLLAPSED }
          : isMaximized
            ? { height: '100%', opacity: 1, clipPath: RIGHT_PANE_CLIP_REVEALED }
            : { height: effectiveHeight, opacity: 1, clipPath: RIGHT_PANE_CLIP_REVEALED }
      }
      transition={transition}
      inert={!hasContent}
      aria-hidden={!hasContent || undefined}
      data-ui="part:conversation-bottom-workbench"
      data-bottom-pane
      data-open={hasContent ? 'true' : 'false'}
      data-maximized={isMaximized ? 'true' : 'false'}
      data-resizing={pointerBlockedForResizing || undefined}
      data-shell-maximized-overlay={isMaximized ? '' : undefined}
      className={cn(
        'group/bottom-pane relative shrink-0 overflow-hidden',
        // Paint above docked RightPaneHost (z-40) when bottom pane is maximized without modifying right tabs.
        isMaximized ? 'absolute inset-0 z-[42] w-full bg-chat-message-well-solid' : 'w-full min-w-0',
        !hasContent && 'pointer-events-none',
        className
      )}
      style={{ visibility: hasContent ? undefined : 'hidden' }}>
      {hasContent && !isMaximized && (
        <div
          data-bottom-pane-resize-handle
          data-resizing={isResizing || undefined}
          onMouseDown={startResizing}
          onDoubleClick={() => setStoredHeight(null)}
          {...getHorizontalSplitterProps({
            height: effectiveHeight,
            min: splitterMinHeight,
            max: splitterMaxHeight,
            label: t('common.resize_panel'),
            onResize: commitHeight,
            invert: true
          })}
          className="group/bottom-pane-resize-handle absolute inset-x-0 top-0 z-30 h-2 cursor-row-resize focus-visible:outline-none">
          <div className="absolute top-0 left-0 h-0.5 w-full bg-border opacity-0 transition-opacity group-hover/bottom-pane-resize-handle:opacity-100 group-focus-visible/bottom-pane-resize-handle:border-b-2 group-focus-visible/bottom-pane-resize-handle:border-ring group-focus-visible/bottom-pane-resize-handle:opacity-100 group-data-[resizing=true]/bottom-pane-resize-handle:bg-border-strong group-data-[resizing=true]/bottom-pane-resize-handle:opacity-100" />
        </div>
      )}
      <div
        data-shell-maximized-overlay-content={isMaximized ? '' : undefined}
        style={
          composerInset === null ? undefined : ({ '--chat-composer-inset': `${composerInset}px` } as CSSProperties)
        }
        className={cn(
          'relative h-full min-h-0 overflow-hidden bg-[image:var(--shell-conversation-top-background,none)]',
          !isMaximized ? dockedPaneBackground : 'bg-chat-message-well-solid',
          !isMaximized && hasContent && '[border-top:0.5px_solid_var(--border)]'
        )}>
        <div className="h-full min-h-0 group-data-[resizing=true]/bottom-pane:pointer-events-none">
          <ErrorBoundary>{children}</ErrorBoundary>
        </div>
      </div>
    </motion.div>
  )
}
