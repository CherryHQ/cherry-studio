import { motion, useReducedMotion } from 'motion/react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useResizeDrag } from '@renderer/hooks/useResizeDrag'
import { cn } from '@renderer/utils/style'

import { CHAT_SHELL_TRANSITION } from './paneLayout'
import { BOTTOM_PANE_CLIP_COLLAPSED, PANE_MAXIMIZE_TRANSITION, RIGHT_PANE_CLIP_REVEALED } from './rightPaneTransition'
import { getHorizontalSplitterProps } from './splitterA11y'
import { useElevatedComposerInset } from './useElevatedComposerInset'

const DEFAULT_BOTTOM_MIN_HEIGHT = 180
const DEFAULT_BOTTOM_MAIN_MIN_HEIGHT = 280
const DEFAULT_BOTTOM_HEIGHT = 240
const DEFAULT_BOTTOM_HEIGHT_RATIO = 0.32
const DEFAULT_BOTTOM_CLOSE_DRAG_OVERSHOOT = 80
const DEFAULT_BOTTOM_FALLBACK_CONTENT_MIN_HEIGHT = 200

function getBottomSpaceCap(availableHeight: number, minHeight: number, minMainContentHeight: number): number {
  if (availableHeight <= 0) return minHeight
  return Math.max(minHeight, Math.floor(availableHeight - minMainContentHeight))
}

function resolveBottomHeight(
  availableHeight: number,
  savedHeight: number | null,
  {
    minHeight,
    minMainContentHeight,
    defaultHeightRatio,
    minFallbackContentHeight
  }: {
    minHeight: number
    minMainContentHeight: number
    defaultHeightRatio: number
    minFallbackContentHeight: number
  }
): number {
  if (availableHeight <= 0) return 0
  const target = savedHeight === null ? Math.round(availableHeight * defaultHeightRatio) : Math.round(savedHeight)
  const cap = getBottomSpaceCap(availableHeight, minHeight, minMainContentHeight)

  if (availableHeight < minHeight + minMainContentHeight) {
    const fallbackCap = Math.max(0, Math.floor(availableHeight - minFallbackContentHeight))
    return Math.max(0, Math.min(target, Math.min(minHeight, fallbackCap)))
  }

  return Math.min(cap, Math.max(minHeight, target))
}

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
  /** Persisted custom height in pixels, or null to use the default height ratio. */
  height?: number | null
  /** Called when resize commits a new height or splitter double-click resets to null. */
  onHeightChange?: (height: number | null) => void
  minHeight?: number
  minMainContentHeight?: number
  defaultHeight?: number
  defaultHeightRatio?: number
  closeDragOvershoot?: number
  minFallbackContentHeight?: number
  dataUi?: string
  onDragClose?: () => void
  onResizingChange?: (active: boolean) => void
  className?: string
}

/**
 * Bottom dock host inside the conversation column. Owns horizontal splitter sizing
 * and independent maximize/restore while delegating persistence policy to callers.
 */
export function BottomPaneHost({
  open,
  maximized = false,
  dockDragActive = false,
  children,
  height: heightProp,
  onHeightChange,
  minHeight = DEFAULT_BOTTOM_MIN_HEIGHT,
  minMainContentHeight = DEFAULT_BOTTOM_MAIN_MIN_HEIGHT,
  defaultHeight = DEFAULT_BOTTOM_HEIGHT,
  defaultHeightRatio = DEFAULT_BOTTOM_HEIGHT_RATIO,
  closeDragOvershoot = DEFAULT_BOTTOM_CLOSE_DRAG_OVERSHOOT,
  minFallbackContentHeight = DEFAULT_BOTTOM_FALLBACK_CONTENT_MIN_HEIGHT,
  dataUi = 'part:conversation-bottom-pane',
  onDragClose,
  onResizingChange,
  className
}: BottomPaneHostProps) {
  const { t } = useTranslation()
  const reduceMotion = useReducedMotion()
  const paneRef = useRef<HTMLDivElement>(null)
  const mainRegionHeight = useBottomMainRegionHeight(paneRef)

  const [uncontrolledHeight, setUncontrolledHeight] = useState<number | null>(null)
  const storedHeight =
    heightProp !== undefined
      ? typeof heightProp === 'number' && Number.isFinite(heightProp)
        ? heightProp
        : null
      : uncontrolledHeight
  const setStoredHeight = useCallback(
    (nextHeight: number | null) => {
      if (onHeightChange) {
        onHeightChange(nextHeight)
      } else {
        setUncontrolledHeight(nextHeight)
      }
    },
    [onHeightChange]
  )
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

  const heightPolicy = {
    minHeight,
    minMainContentHeight,
    defaultHeightRatio,
    minFallbackContentHeight
  }
  const effectiveHeight =
    mainRegionHeight === null
      ? Math.max(minHeight, liveHeight ?? storedHeight ?? defaultHeight)
      : resolveBottomHeight(mainRegionHeight, liveHeight ?? storedHeight, heightPolicy)
  const spaceCap =
    mainRegionHeight === null ? null : getBottomSpaceCap(mainRegionHeight, minHeight, minMainContentHeight)
  const splitterMinHeight =
    mainRegionHeight === null
      ? minHeight
      : Math.min(minHeight, getBottomSpaceCap(mainRegionHeight, minHeight, minMainContentHeight))
  const splitterMaxHeight = spaceCap ?? Math.max(minHeight, effectiveHeight)

  const cancelPendingRaf = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
  }, [])

  const handleMouseMove = useCallback(
    (moveEvent: MouseEvent, stop: () => void) => {
      const geometricHeight = paneBottomRef.current - moveEvent.clientY
      if (geometricHeight < minHeight - closeDragOvershoot) {
        pendingHeightRef.current = null
        pendingDragCloseRef.current = true
        stop()
        return
      }
      const maxCap = spaceCap ?? Math.max(minHeight, geometricHeight)
      pendingHeightRef.current = Math.min(maxCap, Math.max(minHeight, Math.round(geometricHeight)))

      if (rafIdRef.current !== null) return
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null
        setLiveHeight(pendingHeightRef.current)
      })
    },
    [closeDragOvershoot, minHeight, spaceCap]
  )

  const commitHeight = useCallback(
    (requested: number) => {
      if (mainRegionHeight === null) {
        setStoredHeight(Math.max(minHeight, Math.round(requested)))
        return
      }
      const cap = getBottomSpaceCap(mainRegionHeight, minHeight, minMainContentHeight)
      const currentEffective = resolveBottomHeight(mainRegionHeight, storedHeight, {
        minHeight,
        minMainContentHeight,
        defaultHeightRatio,
        minFallbackContentHeight
      })
      const nextEffective = resolveBottomHeight(mainRegionHeight, Math.min(requested, cap), {
        minHeight,
        minMainContentHeight,
        defaultHeightRatio,
        minFallbackContentHeight
      })
      if (nextEffective !== currentEffective) {
        setStoredHeight(nextEffective)
      }
    },
    [
      defaultHeightRatio,
      mainRegionHeight,
      minFallbackContentHeight,
      minHeight,
      minMainContentHeight,
      setStoredHeight,
      storedHeight
    ]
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
  const transition =
    isResizing || reduceMotion ? { duration: 0 } : isMaximized ? PANE_MAXIMIZE_TRANSITION : CHAT_SHELL_TRANSITION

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
      data-ui={dataUi}
      data-bottom-pane
      data-open={hasContent ? 'true' : 'false'}
      data-maximized={isMaximized ? 'true' : 'false'}
      data-resizing={pointerBlockedForResizing || undefined}
      data-shell-maximized-overlay={isMaximized ? '' : undefined}
      className={cn(
        'group/bottom-pane relative shrink-0 overflow-hidden',
        // Paint above docked RightPaneHost (z-40) when bottom pane is maximized without modifying right tabs.
        isMaximized ? 'absolute inset-x-0 bottom-0 z-[42] w-full bg-chat-message-well-solid' : 'w-full min-w-0',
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
