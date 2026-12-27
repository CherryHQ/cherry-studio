import { AnimatePresence, motion, useAnimationControls, useReducedMotion } from 'motion/react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode, RefObject } from 'react'
import { createContext, use, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { useResizeDrag } from '@renderer/hooks/useResizeDrag'
import { useWindowScopedPersistCache } from '@renderer/hooks/useWindowScopedPersistCache'
import { cn } from '@renderer/utils/style'

import {
  ARTIFACT_RIGHT_PANE_CACHE_KEY,
  ARTIFACT_RIGHT_PANE_CLOSE_DRAG_OVERSHOOT,
  ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH,
  ARTIFACT_RIGHT_PANE_MIN_WIDTH,
  BROWSER_RIGHT_PANE_CACHE_KEY,
  CHAT_SHELL_PANE_WIDTH,
  CHAT_SHELL_TRANSITION,
  getRightPaneWindowCacheKey,
  getRightPaneWidthPolicy,
  type MainRegionSize,
  resolveRightPaneWidth,
  type RightPaneResizeCacheKey,
  type RightPaneWidthPreset
} from './paneLayout'
import { buildDockedPaneWidthExpression, getPaneSpaceCap, resolveDockedPaneWidth } from './paneWidthPolicy'
import {
  getInitialPersistentRightPaneState,
  getRightPanePhaseTransition,
  getSettledRightPaneMode,
  isClosedRightPanePhase,
  isFullWidthRightPanePhase,
  type PersistentRightPaneVisualState,
  planPersistentRightPaneReconnect,
  planPersistentRightPaneTransition,
  RIGHT_PANE_CLIP_COLLAPSED,
  RIGHT_PANE_CLIP_REVEALED,
  RIGHT_PANE_WIDTH_FULL,
  type RightPaneLayoutMode
} from './rightPaneTransition'
import { getVerticalSplitterProps } from './splitterA11y'
import { useElevatedComposerInset } from './useElevatedComposerInset'

export type { MainRegionSize, RightPaneLayoutMode }

export interface RightPaneSizingPolicy {
  readonly resolveMinWidth?: (context: { readonly mainRegionWidth: number | null; readonly minWidth: number }) => number
  readonly resolveDefaultWidth?: (context: {
    readonly mainRegionWidth: number | null
    readonly storedWidth: number | null
    readonly defaultWidth: number
    readonly minWidth: number
    readonly maxWidth: number | undefined
    readonly cacheKey: RightPaneResizeCacheKey
  }) => number | undefined
  readonly resetWidth?: number
  readonly onUserCommitWidth?: (width: number) => void
  readonly onResetWidth?: () => void
}

const RightPaneTransparencyContext = createContext(false)

export function useRightPaneTransparency() {
  return use(RightPaneTransparencyContext)
}

interface RightPaneFrameProps {
  children?: ReactNode
  width?: string | number
  className?: string
  style?: CSSProperties
}

interface ResizableRightPaneProps extends RightPaneFrameProps {
  resizable?: boolean
  minWidth?: number
  defaultWidth?: number
  maxWidth?: number
  cacheKey?: RightPaneResizeCacheKey
  widthPreset?: RightPaneWidthPreset
}

export interface RightPaneHostProps extends RightPaneFrameProps {
  open: boolean
}

export interface PersistentRightPaneHostProps extends ResizableRightPaneProps {
  open: boolean
  maximized?: boolean
  sizingPolicy?: RightPaneSizingPolicy
  dockDragActive?: boolean
  onMainRegionSizeChange?: (size: MainRegionSize | null) => void
  onLayoutAnimationComplete?: (mode: RightPaneLayoutMode) => void
  /** Reports the full-width phase (maximizing/maximized/minimizing/closing-maximized) upward. */
  onFullWidthPhaseChange?: (active: boolean) => void
  onResizingChange?: (active: boolean) => void
  /** Invoked when a resize drag travels past the close threshold (drag-to-close). */
  onDragClose?: () => void
}

const dockedPaneBackground = 'bg-[color:var(--shell-conversation-surface,var(--chat-message-well-solid))]'

function clampRightPaneWidth(width: number, minWidth: number, maxWidth: number | undefined): number {
  return Math.min(maxWidth ?? Number.POSITIVE_INFINITY, Math.max(minWidth, Math.round(width)))
}

/** Size of the pane's containing block (the main region), or null before first measure. */
function useMainRegionSize(
  paneRef: RefObject<HTMLDivElement | null>,
  onSizeChange?: (size: MainRegionSize | null) => void
): MainRegionSize | null {
  const [size, setSize] = useState<MainRegionSize | null>(null)
  const onSizeChangeRef = useRef(onSizeChange)
  useLayoutEffect(() => {
    onSizeChangeRef.current = onSizeChange
  }, [onSizeChange])

  useLayoutEffect(() => {
    const pane = paneRef.current
    if (!pane) return
    const region =
      (pane.offsetParent instanceof HTMLElement ? pane.offsetParent : null) ??
      pane.closest('[data-chat-app-shell-main-region]')
    if (!(region instanceof HTMLElement)) return

    const update = () => {
      const rect = region.getBoundingClientRect()
      const next = rect.width > 0 || rect.height > 0 ? { width: rect.width, height: rect.height } : null
      setSize((current) => (current?.width === next?.width && current?.height === next?.height ? current : next))
      onSizeChangeRef.current?.(next)
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(region)
    return () => observer.disconnect()
  }, [paneRef])

  return size
}

function useRightPaneResize({
  cacheKey,
  defaultWidth,
  sizingPolicy,
  mainRegionWidth = null,
  minWidth,
  maxWidth,
  spaceCapRef,
  onDragClose,
  paneRef
}: {
  paneRef: RefObject<HTMLDivElement | null>
  cacheKey: RightPaneResizeCacheKey
  defaultWidth: number
  sizingPolicy?: RightPaneSizingPolicy
  mainRegionWidth?: number | null
  minWidth: number
  maxWidth: number | undefined
  /** Current space-imposed display cap; null before the main region is measured. */
  spaceCapRef?: RefObject<number | null>
  /** Dragging well past the minimum width closes the pane (mirrors the left list's drag-collapse). */
  onDragClose?: () => void
}) {
  const [storedWidth, setStoredWidth] = useWindowScopedPersistCache(cacheKey, getRightPaneWindowCacheKey(cacheKey))
  const paneRightRef = useRef(0)
  const pendingDragCloseRef = useRef(false)
  const onDragCloseRef = useRef(onDragClose)
  const sizingPolicyRef = useRef(sizingPolicy)
  useLayoutEffect(() => {
    onDragCloseRef.current = onDragClose
    sizingPolicyRef.current = sizingPolicy
  }, [onDragClose, sizingPolicy])

  // Drag-local width shown while actively dragging; null when not dragging,
  // in which case paneWidth falls back to the persisted storedWidth.
  const [liveWidth, setLiveWidth] = useState<number | null>(null)

  // Latest clamped width computed from the most recent mousemove — a plain
  // ref write, so recording it costs nothing per pixel of movement.
  const pendingWidthRef = useRef<number | null>(null)

  const rafScheduledRef = useRef(false)
  const rafIdRef = useRef<number | null>(null)

  const normalizedStoredWidth = typeof storedWidth === 'number' && Number.isFinite(storedWidth) ? storedWidth : null
  const policyBaselineWidth = sizingPolicy?.resolveDefaultWidth?.({
    mainRegionWidth,
    storedWidth: normalizedStoredWidth,
    defaultWidth,
    minWidth,
    maxWidth,
    cacheKey
  })
  const baselineWidth = policyBaselineWidth ?? storedWidth ?? defaultWidth
  const paneWidth = clampRightPaneWidth(liveWidth ?? baselineWidth, minWidth, maxWidth)

  const cancelPendingRaf = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    rafScheduledRef.current = false
  }, [])

  const handleMouseMove = useCallback(
    (moveEvent: MouseEvent, stop: () => void) => {
      const geometricWidth = paneRightRef.current - moveEvent.clientX
      if (geometricWidth < minWidth - ARTIFACT_RIGHT_PANE_CLOSE_DRAG_OVERSHOOT) {
        pendingWidthRef.current = null
        pendingDragCloseRef.current = true
        stop()
        return
      }
      pendingWidthRef.current = clampRightPaneWidth(geometricWidth, minWidth, maxWidth)

      if (rafScheduledRef.current) return
      rafScheduledRef.current = true
      rafIdRef.current = requestAnimationFrame(() => {
        rafScheduledRef.current = false
        rafIdRef.current = null
        setLiveWidth(pendingWidthRef.current)
      })
    },
    [maxWidth, minWidth]
  )

  const commitWidth = useCallback(
    (requested: number) => {
      const cap = spaceCapRef?.current ?? null
      if (cap === null) {
        const committed = clampRightPaneWidth(requested, minWidth, maxWidth)
        setStoredWidth(committed)
        sizingPolicyRef.current?.onUserCommitWidth?.(committed)
        return
      }
      const currentStored = clampRightPaneWidth(baselineWidth, minWidth, maxWidth)
      const currentEffective = clampRightPaneWidth(Math.min(currentStored, cap), minWidth, maxWidth)
      const nextEffective = clampRightPaneWidth(Math.min(requested, cap), minWidth, maxWidth)
      if (nextEffective !== currentEffective) {
        setStoredWidth(nextEffective)
        sizingPolicyRef.current?.onUserCommitWidth?.(nextEffective)
      }
    },
    [baselineWidth, maxWidth, minWidth, setStoredWidth, spaceCapRef]
  )

  const handleResizeEnd = useCallback(() => {
    cancelPendingRaf()
    if (pendingWidthRef.current !== null) {
      commitWidth(pendingWidthRef.current)
      pendingWidthRef.current = null
    }
    setLiveWidth(null)
  }, [cancelPendingRaf, commitWidth])

  const { isResizing, startResizing: startResizeDrag } = useResizeDrag({
    onMove: handleMouseMove,
    onEnd: handleResizeEnd
  })

  useEffect(() => cancelPendingRaf, [cancelPendingRaf])

  useEffect(() => {
    if (isResizing || !pendingDragCloseRef.current) return
    pendingDragCloseRef.current = false
    onDragCloseRef.current?.()
  }, [isResizing])

  const startResizing = useCallback(
    (event: ReactMouseEvent) => {
      paneRightRef.current = paneRef.current?.getBoundingClientRect().right ?? event.clientX + paneWidth
      startResizeDrag(event)
    },
    [paneRef, paneWidth, startResizeDrag]
  )

  const setPaneWidth = useCallback((nextWidth: number) => commitWidth(nextWidth), [commitWidth])
  const resetStoredWidth = useCallback(() => {
    if (sizingPolicyRef.current?.resetWidth === undefined && cacheKey === BROWSER_RIGHT_PANE_CACHE_KEY) {
      setStoredWidth(null)
      sizingPolicyRef.current?.onResetWidth?.()
      return
    }
    const resetTarget = sizingPolicyRef.current?.resetWidth ?? clampRightPaneWidth(defaultWidth, minWidth, maxWidth)
    setStoredWidth(resetTarget)
    sizingPolicyRef.current?.onResetWidth?.()
  }, [cacheKey, defaultWidth, maxWidth, minWidth, setStoredWidth])

  return {
    isResizing,
    paneRef,
    paneWidth,
    startResizing,
    setPaneWidth,
    resetStoredWidth
  }
}

export function RightPaneHost({ children, open, width = CHAT_SHELL_PANE_WIDTH, className, style }: RightPaneHostProps) {
  const hasVisiblePane = Boolean(open && children !== null && children !== undefined)

  return (
    <AnimatePresence initial={false}>
      {hasVisiblePane && (
        <motion.div
          key="right-pane"
          initial={{ width: 0, opacity: 0 }}
          animate={{ width, opacity: 1 }}
          exit={{ width: 0, opacity: 0 }}
          transition={CHAT_SHELL_TRANSITION}
          data-ui="part:conversation-navigation"
          data-right-pane
          className={cn(
            'h-full min-h-0 shrink-0 overflow-hidden bg-[image:var(--shell-conversation-top-background,none)]',
            dockedPaneBackground,
            className
          )}
          style={style}>
          <ErrorBoundary>{children}</ErrorBoundary>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export function PersistentRightPaneHost({
  children,
  open,
  maximized = false,
  sizingPolicy,
  dockDragActive = false,
  onMainRegionSizeChange,
  width = CHAT_SHELL_PANE_WIDTH,
  className,
  style,
  resizable = false,
  minWidth = ARTIFACT_RIGHT_PANE_MIN_WIDTH,
  defaultWidth,
  maxWidth,
  cacheKey = ARTIFACT_RIGHT_PANE_CACHE_KEY,
  widthPreset,
  onLayoutAnimationComplete,
  onFullWidthPhaseChange,
  onResizingChange,
  onDragClose
}: PersistentRightPaneHostProps) {
  const { t } = useTranslation()
  const minimalHome = useIsMinimalHome()
  const isMacTransparentWindow = useMacTransparentWindow()
  const reduceMotion = useReducedMotion()
  const animationControls = useAnimationControls()
  const paneRef = useRef<HTMLDivElement>(null)
  const [shellWidth, setShellWidth] = useState<number | null>(null)
  useLayoutEffect(() => {
    const shell = paneRef.current?.closest('[data-chat-app-shell-root]')
    if (!shell || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const measured = shell.getBoundingClientRect().width
      setShellWidth(measured > 0 ? measured : null)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(shell)
    return () => observer.disconnect()
  }, [])
  const resolvedDefaultWidth =
    widthPreset === 'browser'
      ? resolveRightPaneWidth(getRightPaneWidthPolicy(widthPreset), null, shellWidth)
      : (defaultWidth ?? (typeof width === 'number' ? width : ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH))
  const spaceCapRef = useRef<number | null>(null)
  const [mainRegionSizeState, setMainRegionSizeState] = useState<MainRegionSize | null>(null)
  const mainRegionWidth = mainRegionSizeState && mainRegionSizeState.width > 0 ? mainRegionSizeState.width : null
  const effectiveRightMinWidth = sizingPolicy?.resolveMinWidth
    ? sizingPolicy.resolveMinWidth({ mainRegionWidth, minWidth })
    : minWidth

  const { isResizing, paneWidth, startResizing, setPaneWidth, resetStoredWidth } = useRightPaneResize({
    paneRef,
    cacheKey,
    defaultWidth: resolvedDefaultWidth,
    sizingPolicy,
    mainRegionWidth,
    minWidth: effectiveRightMinWidth,
    maxWidth,
    spaceCapRef,
    onDragClose
  })
  const measuredMainRegionSize = useMainRegionSize(paneRef, onMainRegionSizeChange)
  useLayoutEffect(() => {
    setMainRegionSizeState((current) =>
      current?.width === measuredMainRegionSize?.width && current?.height === measuredMainRegionSize?.height
        ? current
        : measuredMainRegionSize
    )
  }, [measuredMainRegionSize])
  useLayoutEffect(() => {
    spaceCapRef.current = mainRegionWidth === null ? null : getPaneSpaceCap(mainRegionWidth, effectiveRightMinWidth)
  }, [effectiveRightMinWidth, mainRegionWidth])

  const spacerRef = useRef<HTMLDivElement>(null)
  const resolvedWidth = resizable ? paneWidth : width
  // One expression drives both the pane and its spacer; diverging them would let the
  // pane paint wider than the reserved space and overlap the center.
  const dockedWidthExpression = buildDockedPaneWidthExpression(resolvedWidth, effectiveRightMinWidth)
  const effectiveWidth =
    mainRegionWidth === null || typeof resolvedWidth !== 'number'
      ? paneWidth
      : Math.round(resolveDockedPaneWidth(mainRegionWidth, resolvedWidth, effectiveRightMinWidth))
  const splitterMinWidth =
    mainRegionWidth === null
      ? effectiveRightMinWidth
      : Math.round(resolveDockedPaneWidth(mainRegionWidth, effectiveRightMinWidth, effectiveRightMinWidth))
  const splitterMaxWidth =
    mainRegionWidth === null
      ? (maxWidth ?? paneWidth)
      : Math.round(resolveDockedPaneWidth(mainRegionWidth, maxWidth ?? mainRegionWidth, effectiveRightMinWidth))
  const hasChildren = children !== null && children !== undefined
  const targetMode: RightPaneLayoutMode = !open || !hasChildren ? 'closed' : maximized ? 'maximized' : 'docked'
  const [visualState, setVisualStateState] = useState<PersistentRightPaneVisualState>(() =>
    getInitialPersistentRightPaneState(targetMode)
  )
  const visualStateRef = useRef(visualState)
  const { phase, reservesDockedSpace } = visualState
  const previousTargetModeRef = useRef(targetMode)
  const transitionTokenRef = useRef(0)
  const scheduledAnimationFrameRef = useRef<number | null>(null)
  const effectsConnectedRef = useRef(false)
  const [initialAnimationState] = useState(() => ({
    clipPath: targetMode === 'closed' ? RIGHT_PANE_CLIP_COLLAPSED : RIGHT_PANE_CLIP_REVEALED,
    opacity: targetMode === 'closed' ? 0 : 1,
    width: targetMode === 'maximized' ? RIGHT_PANE_WIDTH_FULL : dockedWidthExpression
  }))
  const onLayoutAnimationCompleteRef = useRef(onLayoutAnimationComplete)
  // Switching to a pane of another width preset travels to its width instead of snapping.
  const [settledCacheKey, setSettledCacheKey] = useState(cacheKey)
  const presetTravelActive = settledCacheKey !== cacheKey && phase === 'docked' && !reduceMotion
  if (settledCacheKey !== cacheKey && !presetTravelActive) setSettledCacheKey(cacheKey)
  const settledDockedWidthRef = useRef<number | null>(null)
  const presetTravelStartedRef = useRef(false)

  const setVisualState = useCallback((nextState: PersistentRightPaneVisualState) => {
    visualStateRef.current = nextState
    setVisualStateState(nextState)
  }, [])

  const invalidateActiveTransition = useCallback(() => {
    transitionTokenRef.current += 1
    if (scheduledAnimationFrameRef.current !== null) {
      cancelAnimationFrame(scheduledAnimationFrameRef.current)
      scheduledAnimationFrameRef.current = null
    }
    animationControls.stop()
  }, [animationControls])

  useLayoutEffect(() => {
    onLayoutAnimationCompleteRef.current = onLayoutAnimationComplete
  }, [onLayoutAnimationComplete])

  const reconcileAfterEffectsReconnect = useEffectEvent(() => {
    const plan = planPersistentRightPaneReconnect(visualStateRef.current.phase, targetMode, dockedWidthExpression)
    previousTargetModeRef.current = targetMode
    if (!plan.completedMode) return

    setVisualState(plan.settledState)
    onLayoutAnimationCompleteRef.current?.(plan.completedMode)
  })

  // Activity preserves state while disconnecting effects. Invalidate any running
  // transition on disconnect; when effects reconnect, converge an interrupted or
  // hidden-time target change to the latest target without replaying the animation.
  useLayoutEffect(() => {
    if (effectsConnectedRef.current) {
      reconcileAfterEffectsReconnect()
    } else {
      effectsConnectedRef.current = true
    }

    return invalidateActiveTransition
  }, [invalidateActiveTransition])

  useLayoutEffect(() => {
    if (previousTargetModeRef.current === targetMode) return
    previousTargetModeRef.current = targetMode

    invalidateActiveTransition()
    const token = transitionTokenRef.current

    const plan = planPersistentRightPaneTransition(visualStateRef.current.phase, targetMode, {
      dockedWidth: dockedWidthExpression,
      reduceMotion: Boolean(reduceMotion)
    })
    if (!plan) return

    const complete = () => {
      if (transitionTokenRef.current !== token) return
      setVisualState(plan.settledState)
      onLayoutAnimationCompleteRef.current?.(plan.completedMode)
    }
    const start = (
      definition: Parameters<typeof animationControls.start>[0],
      onComplete: () => void,
      deferUntilNextFrame = false
    ) => {
      const run = () => {
        scheduledAnimationFrameRef.current = null
        if (transitionTokenRef.current !== token) return
        void animationControls.start(definition).then(onComplete)
      }

      if (deferUntilNextFrame && !reduceMotion && typeof requestAnimationFrame !== 'undefined') {
        scheduledAnimationFrameRef.current = requestAnimationFrame(run)
      } else {
        run()
      }
    }

    if (targetMode === 'closed') {
      const activeElement = typeof document === 'undefined' ? null : document.activeElement
      if (
        activeElement &&
        typeof HTMLElement !== 'undefined' &&
        activeElement instanceof HTMLElement &&
        paneRef.current?.contains(activeElement)
      ) {
        activeElement.blur()
      }
    }

    if (plan.setBeforeStart) animationControls.set(plan.setBeforeStart)
    setVisualState(plan.runningState)
    start(plan.animateTo, complete, plan.deferUntilNextFrame)
  }, [
    animationControls,
    dockedWidthExpression,
    invalidateActiveTransition,
    paneRef,
    reduceMotion,
    setVisualState,
    targetMode
  ])

  const isDocked = phase === 'docked' && targetMode === 'docked'
  const fullWidthLayout = isFullWidthRightPanePhase(phase)

  // Every settled mode re-declares its canonical pre-paint Motion state, restoring
  // external visual state whenever Activity reconnects effects.
  useLayoutEffect(() => {
    const plan = planPersistentRightPaneReconnect(phase, targetMode, dockedWidthExpression)
    if (plan.completedMode) return

    const from = settledDockedWidthRef.current
    if (presetTravelActive && from !== null) {
      // Motion cannot interpolate the docked width expression, so the box travels between the
      // resolved pixel widths and takes the new preset's expression once it arrives.
      if (!presetTravelStartedRef.current) animationControls.set({ width: from })
      presetTravelStartedRef.current = true
      void animationControls
        .start({ width: effectiveWidth, transition: CHAT_SHELL_TRANSITION })
        .then(() => setSettledCacheKey(cacheKey))
      return
    }
    presetTravelStartedRef.current = false
    settledDockedWidthRef.current = effectiveWidth
    animationControls.set(plan.motionState)
  }, [animationControls, cacheKey, dockedWidthExpression, effectiveWidth, phase, presetTravelActive, targetMode])

  const transparent = minimalHome && isMacTransparentWindow
  const composerInset = useElevatedComposerInset(paneRef, fullWidthLayout)
  const closed = isClosedRightPanePhase(phase)
  const interactionHidden = targetMode === 'closed'
  const pointerBlockedForResizing = isResizing || dockDragActive
  // Motion interpolates the width it is given, while `maxWidth` clamps the width that is used:
  // animating a raw width the clamp then caps leaves the spacer parked until the two cross.
  const spacerWidth = mainRegionWidth === null || typeof resolvedWidth !== 'number' ? resolvedWidth : effectiveWidth
  // Settled phases track the region through re-measurement, which must land instantly; only a
  // phase change travels, and then on the same transition as the box it reserves space for.
  const spacerTravels = !isResizing && !reduceMotion && (getSettledRightPaneMode(phase) === null || presetTravelActive)
  const spacerTransition = spacerTravels ? getRightPanePhaseTransition(phase) : { duration: 0 }

  const onFullWidthPhaseChangeRef = useRef(onFullWidthPhaseChange)
  const onResizingChangeRef = useRef(onResizingChange)
  useLayoutEffect(() => {
    onFullWidthPhaseChangeRef.current = onFullWidthPhaseChange
    onResizingChangeRef.current = onResizingChange
  }, [onFullWidthPhaseChange, onResizingChange])
  useLayoutEffect(() => {
    onFullWidthPhaseChangeRef.current?.(fullWidthLayout)
  }, [fullWidthLayout])
  useLayoutEffect(() => {
    onResizingChangeRef.current?.(pointerBlockedForResizing)
  }, [pointerBlockedForResizing])

  const handleRightSplitterDoubleClick = useCallback(() => {
    resetStoredWidth()
  }, [resetStoredWidth])

  return (
    <>
      <motion.div
        ref={spacerRef}
        data-right-pane-spacer
        animate={{ width: reservesDockedSpace ? spacerWidth : 0 }}
        transition={spacerTransition}
        className="relative h-full min-h-0 shrink-0"
        // The new preset's cap would cut a shrinking spacer short of its travel.
        style={{ maxWidth: presetTravelActive ? undefined : dockedWidthExpression }}>
        {/* Keep the splitter on the conversation side so portaled browser guests leave it reachable. */}
        {resizable && isDocked && (
          <div
            data-right-pane-resize-handle
            data-resizing={isResizing || undefined}
            onMouseDown={startResizing}
            onDoubleClick={handleRightSplitterDoubleClick}
            {...getVerticalSplitterProps({
              width: effectiveWidth,
              min: splitterMinWidth,
              max: splitterMaxWidth,
              label: t('common.resize_panel'),
              onResize: setPaneWidth,
              invert: true
            })}
            className="group/right-pane-resize-handle absolute inset-y-0 right-full z-30 w-2 cursor-col-resize [-webkit-app-region:no-drag] focus-visible:outline-none">
            <div className="absolute top-0 right-0 h-full w-0.5 bg-border opacity-0 transition-opacity group-hover/right-pane-resize-handle:opacity-100 group-focus-visible/right-pane-resize-handle:border-r-2 group-focus-visible/right-pane-resize-handle:border-ring group-focus-visible/right-pane-resize-handle:opacity-100 group-data-[resizing=true]/right-pane-resize-handle:bg-border-strong group-data-[resizing=true]/right-pane-resize-handle:opacity-100" />
          </div>
        )}
      </motion.div>
      <motion.div
        ref={paneRef}
        initial={initialAnimationState}
        animate={animationControls}
        inert={interactionHidden}
        aria-hidden={interactionHidden || undefined}
        data-ui="part:conversation-inspector"
        data-right-pane
        data-right-pane-mode={targetMode}
        data-right-pane-phase={phase}
        data-transparent={transparent || undefined}
        data-resizing={pointerBlockedForResizing || undefined}
        data-shell-maximized-overlay={fullWidthLayout ? '' : undefined}
        className={cn(
          'group/right-pane pointer-events-none absolute top-0 right-0 bottom-0 z-40 h-full min-h-0 overflow-hidden',
          className
        )}
        style={{ ...style, visibility: closed ? 'hidden' : undefined }}>
        <div
          data-shell-maximized-overlay-content={fullWidthLayout ? '' : undefined}
          style={
            composerInset === null ? undefined : ({ '--chat-composer-inset': `${composerInset}px` } as CSSProperties)
          }
          className={cn(
            'relative h-full min-h-0 overflow-hidden pt-[var(--chat-right-pane-top-inset,0px)]',
            !transparent && 'bg-[image:var(--shell-conversation-top-background,none)]',
            transparent
              ? 'bg-transparent [&_[data-right-pane-header]]:bg-transparent'
              : reservesDockedSpace && !fullWidthLayout
                ? dockedPaneBackground
                : 'bg-chat-message-well-solid',
            !interactionHidden && 'pointer-events-auto',
            resizable && !fullWidthLayout && '[border-left:0.5px_solid_var(--border)]'
          )}>
          {/* Let document-level drag listeners keep receiving events over iframes. */}
          <div
            className={cn(
              'h-full min-h-0 group-data-[resizing=true]/right-pane:pointer-events-none',
              minimalHome &&
                '[&_[data-right-pane-header]]:[-webkit-app-region:drag] [&_[data-right-pane-header]_button]:[-webkit-app-region:no-drag]'
            )}>
            <RightPaneTransparencyContext value={transparent}>
              <ErrorBoundary>{children}</ErrorBoundary>
            </RightPaneTransparencyContext>
          </div>
        </div>
      </motion.div>
    </>
  )
}
