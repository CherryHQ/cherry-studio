import { motion } from 'motion/react'
import type { ReactNode, Ref, RefObject } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import { useWindowScopedPersistCache } from '@renderer/hooks/useWindowScopedPersistCache'
import type { PaneManualToggleSignal } from '@renderer/types/conversationLayout'
import { isMac, isWin } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'

import { useOptionalRightPanelState, useRightPanelComposerElevated } from '../panes/Shell'
import { OverlayHost } from './OverlayHost'
import { PageSidebar } from './PageSidebar'
import {
  CHAT_SHELL_TRANSITION,
  type ChatPanePosition,
  getRightPaneWidthPolicy,
  MINIMAL_MAC_RESOURCE_LIST_PANE_MIN_WIDTH,
  RESOURCE_LIST_PANE_CACHE_KEY,
  RESOURCE_LIST_PANE_MIN_WIDTH,
  RESOURCE_LIST_PANE_WINDOW_CACHE_KEY,
  type RightPaneWidthPolicy
} from './paneLayout'
import { evaluateAutoCollapse, predictCenterWidth } from './paneWidthPolicy'
import { RightPaneHost } from './RightPaneHost'
import { clampResourceListPaneWidth } from './useResourceListPaneResize'

interface ChatAppShellBaseProps {
  mainRegionClassName?: string
  mainHeader?: ReactNode
  topBar?: ReactNode
  pane?: ReactNode
  paneOpen?: boolean
  panePosition?: ChatPanePosition
  hideLeftPane?: boolean
  sidePanel?: ReactNode
  centerOverlay?: ReactNode
  /** Overlay scoped to the center area but rendered above the center's transform/stacking layer. */
  centerTopOverlay?: ReactNode
  rightPane?: ReactNode
  bottomPane?: ReactNode
  bottomPaneMaximized?: boolean
  overlay?: ReactNode
  rootId?: string
  rootClassName?: string
  contentId?: string
  centerId?: string
  centerRef?: Ref<HTMLDivElement>
  centerClassName?: string
  onPaneCollapse?: () => void
  onPaneAutoCollapseChange?: (collapsed: boolean) => void
  paneManualToggle?: PaneManualToggleSignal
}

type ChatAppShellMainProps = ChatAppShellBaseProps & {
  main: ReactNode
  bottomComposer?: ReactNode
  centerContent?: never
}

type ChatAppShellCenterContentProps = ChatAppShellBaseProps & {
  centerContent: ReactNode
  main?: never
  bottomComposer?: never
}

export type ChatAppShellProps = ChatAppShellMainProps | ChatAppShellCenterContentProps

const MANUAL_EXPAND_RELEASE_NARROWING = 8

function clampPaneStoredWidth(width: number, { minWidth, maxWidth }: RightPaneWidthPolicy): number {
  return Math.min(maxWidth ?? Number.POSITIVE_INFINITY, Math.max(minWidth, Math.round(width)))
}

/**
 * Predicted-center auto-collapse for the left resource list (single source,
 * replacing the former center/shell crossing-edge observers):
 *
 * - Level + hysteresis: collapse while the center the list-expanded layout
 *   would yield is below the comfort threshold; restore with a small margin.
 *   The prediction depends only on shell width + persisted widths + pane open
 *   state — never on whether the list is currently expanded — so there is no
 *   feedback loop.
 * - Manual-expand suppression (hard block): a user who explicitly expanded the
 *   list keeps it until the shell net-narrows past a threshold, a user
 *   explicitly opens the panel, or the user collapses the list again.
 * - Drag exemption and full-width freeze delay evaluation; unfreezing
 *   re-evaluates once (still hard-blocked by suppression).
 */
function useResourceListAutoCollapse({
  leftPaneOpen,
  listMinWidth,
  listResizing,
  onPaneAutoCollapseChange,
  paneManualToggle,
  rootRef
}: {
  leftPaneOpen: boolean
  listMinWidth: number
  listResizing: boolean
  onPaneAutoCollapseChange?: (collapsed: boolean) => void
  paneManualToggle?: PaneManualToggleSignal
  rootRef: RefObject<HTMLDivElement | null>
}) {
  const rightPanelState = useOptionalRightPanelState()
  const [storedListWidth] = useWindowScopedPersistCache(
    RESOURCE_LIST_PANE_CACHE_KEY,
    RESOURCE_LIST_PANE_WINDOW_CACHE_KEY
  )
  // The prediction must size the pane that is actually presented; a list and an artifact
  // have different widths, and reading the wrong one strands the list collapsed.
  const paneProfile = rightPanelState?.activePaneWidth ?? getRightPaneWidthPolicy()
  const [storedPaneWidth] = useWindowScopedPersistCache(paneProfile.cacheKey, paneProfile.windowCacheKey)

  const dockedPaneOpen = Boolean(rightPanelState?.presentationOpen && !rightPanelState.presentationMaximized)
  // `fullWidthActive` is host-reported one commit late; `presentationMaximized` and
  // `layoutAnimationPending` flip synchronously in the provider, so together they
  // close the race where a maximize-click evaluation would run before the freeze
  // lands (the list must not open/close along with full-width phases).
  const frozen = Boolean(
    rightPanelState?.fullWidthActive ||
    rightPanelState?.presentationMaximized ||
    rightPanelState?.layoutAnimationPending ||
    rightPanelState?.paneResizing ||
    listResizing
  )
  const userOpenSeq = rightPanelState?.userOpenSeq ?? 0

  const shellWidthRef = useRef(0)
  const collapsedRef = useRef(false)
  const notifiedRef = useRef(false)
  const suppressedRef = useRef(false)
  const suppressStartShellRef = useRef(0)
  const pendingEvaluateRef = useRef(false)
  const consumedManualSeqRef = useRef(paneManualToggle?.seq ?? 0)
  const lastUserOpenSeqRef = useRef(userOpenSeq)
  const previousLeftPaneOpenRef = useRef(leftPaneOpen)

  const leftPaneOpenRef = useRef(leftPaneOpen)
  const frozenRef = useRef(frozen)
  const dockedPaneOpenRef = useRef(dockedPaneOpen)
  const widthsRef = useRef({ listWidth: 0, paneWidth: 0, paneMin: 0 })
  const onChangeRef = useRef(onPaneAutoCollapseChange)
  leftPaneOpenRef.current = leftPaneOpen
  frozenRef.current = frozen
  dockedPaneOpenRef.current = dockedPaneOpen
  widthsRef.current = {
    listWidth: clampResourceListPaneWidth(storedListWidth ?? 0, listMinWidth),
    paneWidth: clampPaneStoredWidth(storedPaneWidth ?? 0, paneProfile),
    paneMin: paneProfile.minWidth
  }
  useEffect(() => {
    onChangeRef.current = onPaneAutoCollapseChange
  }, [onPaneAutoCollapseChange])

  const notify = useCallback((collapsed: boolean, force = false) => {
    if (!force && notifiedRef.current === collapsed) return
    notifiedRef.current = collapsed
    onChangeRef.current?.(collapsed)
  }, [])

  const evaluate = useCallback(
    (forceNotify = false) => {
      if (suppressedRef.current) return
      if (frozenRef.current) {
        pendingEvaluateRef.current = true
        return
      }
      const shellWidth = shellWidthRef.current
      if (shellWidth <= 0) return

      const predictedCenter = predictCenterWidth({
        shellWidth,
        listWidth: widthsRef.current.listWidth,
        paneOpen: dockedPaneOpenRef.current,
        paneWidth: widthsRef.current.paneWidth,
        paneMin: widthsRef.current.paneMin
      })
      let next = evaluateAutoCollapse(predictedCenter, collapsedRef.current)
      // Never newly collapse a list the user is not showing; releasing stays allowed.
      if (next && !collapsedRef.current && !leftPaneOpenRef.current) next = collapsedRef.current
      if (next !== collapsedRef.current || forceNotify) {
        collapsedRef.current = next
        notify(next, forceNotify)
      }
    },
    [notify]
  )

  // Manual toggle signal — must be consumed before the paneOpen effect below so a
  // manual expand is never misread as a programmatic one (trigger 4).
  useLayoutEffect(() => {
    const signal = paneManualToggle
    if (!signal || signal.seq === consumedManualSeqRef.current) return
    consumedManualSeqRef.current = signal.seq
    if (signal.open) {
      suppressedRef.current = true
      suppressStartShellRef.current = shellWidthRef.current
      if (collapsedRef.current) {
        collapsedRef.current = false
        notify(false)
      }
    } else {
      suppressedRef.current = false
      evaluate()
    }
  }, [evaluate, notify, paneManualToggle])

  // Trigger 4: the list opened without a manual signal (history locate, layout
  // resets). Evaluate once and re-declare the output so the page-side flag and
  // this source cannot desync.
  useLayoutEffect(() => {
    const wasOpen = previousLeftPaneOpenRef.current
    previousLeftPaneOpenRef.current = leftPaneOpen
    if (!wasOpen && leftPaneOpen) evaluate(true)
  }, [evaluate, leftPaneOpen])

  // Docked open/close (including present-derived flips) re-evaluates; suppression
  // release via user open is keyed off userOpenSeq alone.
  useLayoutEffect(() => {
    evaluate()
  }, [dockedPaneOpen, evaluate])

  useLayoutEffect(() => {
    if (userOpenSeq === lastUserOpenSeqRef.current) return
    lastUserOpenSeqRef.current = userOpenSeq
    suppressedRef.current = false
    evaluate()
  }, [evaluate, userOpenSeq])

  // Persisted widths are live inputs (either side can be dragged); drag exemption
  // rides on `frozen`, so mid-drag updates defer to the release evaluation. The pane's floor
  // is an input too: presets can hold equal widths, and then only the floor moves the verdict.
  useLayoutEffect(() => {
    evaluate()
  }, [evaluate, listMinWidth, storedListWidth, storedPaneWidth, paneProfile.minWidth])

  // Unfreeze → evaluate once (hard-blocked by suppression like every deferred pass).
  useLayoutEffect(() => {
    if (frozen || !pendingEvaluateRef.current) return
    pendingEvaluateRef.current = false
    evaluate()
  }, [evaluate, frozen])

  useEffect(() => {
    const root = rootRef.current
    if (!root || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(([entry]) => {
      const nextShellWidth = entry.contentRect.width
      if (nextShellWidth <= 0) return
      shellWidthRef.current = nextShellWidth

      if (suppressedRef.current) {
        if (suppressStartShellRef.current - nextShellWidth > MANUAL_EXPAND_RELEASE_NARROWING) {
          suppressedRef.current = false
          evaluate()
        }
        return
      }
      evaluate()
    })

    observer.observe(root)
    return () => observer.disconnect()
  }, [evaluate, rootRef])

  // Activity keep-alive resync: effects unmount while the tab is hidden, so drop
  // every retained input/output on teardown (and release the page-side flag);
  // remount re-measures and re-declares from scratch.
  useEffect(() => {
    return () => {
      if (collapsedRef.current) onChangeRef.current?.(false)
      collapsedRef.current = false
      notifiedRef.current = false
      suppressedRef.current = false
      pendingEvaluateRef.current = false
      shellWidthRef.current = 0
    }
  }, [])
}

export function ChatAppShell({
  mainRegionClassName,
  mainHeader,
  topBar,
  pane,
  paneOpen,
  panePosition = 'left',
  hideLeftPane,
  main,
  centerContent,
  bottomComposer,
  sidePanel,
  centerOverlay,
  centerTopOverlay,
  rightPane,
  bottomPane,
  bottomPaneMaximized = false,
  overlay,
  rootId,
  rootClassName,
  contentId,
  centerId,
  centerRef,
  centerClassName,
  onPaneCollapse,
  onPaneAutoCollapseChange,
  paneManualToggle
}: ChatAppShellProps) {
  const minimal = useMinimalMode()
  const minimalMode = minimal?.enabled && minimal.isHome
  const isMacTransparentWindow = useMacTransparentWindow()
  const listMinWidth = minimalMode && isMac ? MINIMAL_MAC_RESOURCE_LIST_PANE_MIN_WIDTH : RESOURCE_LIST_PANE_MIN_WIDTH
  // Windows needs a shared title bar above the right pane for its trailing window controls.
  const fullHeightRightPane = Boolean(!isWin && minimalMode && mainHeader && rightPane)
  const hasCenterContent = centerContent !== undefined
  const leftPaneOpen = Boolean(paneOpen && panePosition === 'left')
  const rightPaneOpen = Boolean(paneOpen && panePosition === 'right')
  const rightPanelState = useOptionalRightPanelState()
  const reserveLeadingToolbar =
    fullHeightRightPane &&
    !leftPaneOpen &&
    Boolean(rightPanelState?.presentationMaximized || rightPanelState?.fullWidthActive)
  const composerElevated = useRightPanelComposerElevated() || bottomPaneMaximized
  const transparentOverlay = fullHeightRightPane && composerElevated && isMacTransparentWindow
  // While the right pane maximizes/minimizes, its docked spacer snaps under the
  // covering surface; a FLIP layout animation would smear that snap across the
  // wipe as visible scale distortion, so the center reflows instantly instead.
  const centerTransition = rightPanelState?.layoutAnimationPending ? { duration: 0 } : CHAT_SHELL_TRANSITION
  const rootRef = useRef<HTMLDivElement>(null)
  const mainRegionRef = useRef<HTMLDivElement>(null)
  const mainHeaderRef = useRef<HTMLDivElement>(null)
  const [listResizing, setListResizing] = useState(false)
  const centerLayoutDependency = [
    leftPaneOpen,
    rightPaneOpen,
    listResizing,
    bottomPaneMaximized,
    rightPanelState?.presentationOpen,
    rightPanelState?.presentationMaximized,
    rightPanelState?.layoutAnimationPending,
    rightPanelState?.fullWidthActive,
    rightPanelState?.activePaneWidth?.cacheKey
  ].join(':')

  useLayoutEffect(() => {
    if (!reserveLeadingToolbar) return
    const header = mainHeaderRef.current
    const region = mainRegionRef.current
    if (!header || !region) return

    const update = () => region.style.setProperty('--chat-right-pane-top-inset', `${header.offsetHeight}px`)
    update()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update)
    observer?.observe(header)
    return () => {
      observer?.disconnect()
      region.style.removeProperty('--chat-right-pane-top-inset')
    }
  }, [reserveLeadingToolbar])

  const header = mainHeader && (
    <div
      ref={mainHeaderRef}
      className={cn('shrink-0', reserveLeadingToolbar ? 'relative z-50' : transparentOverlay && 'invisible')}>
      <ErrorBoundary>{mainHeader}</ErrorBoundary>
    </div>
  )

  useResourceListAutoCollapse({
    leftPaneOpen,
    listMinWidth,
    listResizing,
    onPaneAutoCollapseChange,
    paneManualToggle,
    rootRef
  })

  return (
    <div
      ref={rootRef}
      data-chat-app-shell-root
      id={rootId}
      className={cn('relative flex min-w-0 flex-1 flex-col overflow-hidden', rootClassName)}>
      <div id={contentId} className="flex min-w-0 flex-1 shrink flex-row overflow-hidden">
        <PageSidebar
          open={leftPaneOpen}
          minWidth={listMinWidth}
          hidden={hideLeftPane}
          onPaneCollapse={onPaneCollapse}
          onResizingChange={setListResizing}>
          {panePosition === 'left' ? pane : undefined}
        </PageSidebar>

        <div
          ref={mainRegionRef}
          data-chat-app-shell-main-region
          className={cn(
            'relative flex min-h-0 min-w-0 flex-1 overflow-hidden',
            mainHeader && !fullHeightRightPane ? 'flex-col' : 'flex-row',
            fullHeightRightPane && !isMac && '[--chat-right-pane-top-inset:env(titlebar-area-height,0px)]',
            mainRegionClassName
          )}>
          {!fullHeightRightPane && header}
          <div className={cn('flex min-h-0 min-w-0 flex-1', !fullHeightRightPane && 'relative overflow-hidden')}>
            <div className={cn(!bottomPaneMaximized && 'relative', 'flex min-h-0 min-w-0 flex-1 flex-col')}>
              {fullHeightRightPane && header}
              <motion.div
                ref={centerRef}
                data-ui="part:conversation-main"
                data-chat-app-shell-center
                id={centerId}
                layout={!listResizing && !hideLeftPane && !bottomPaneMaximized}
                layoutDependency={centerLayoutDependency}
                transition={centerTransition}
                className={cn(
                  'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-chat-message-well',
                  centerClassName,
                  minimalMode && 'bg-transparent',
                  transparentOverlay && '[&_[data-composer-stage-main]]:invisible',
                  // Let the elevated composer escape the center stacking context and paint
                  // above the full-height maximized panel without replacing its editor DOM.
                  composerElevated && '!transform-none !will-change-auto'
                )}>
                {topBar && (
                  <div className="relative z-10 shrink-0">
                    <ErrorBoundary>{topBar}</ErrorBoundary>
                  </div>
                )}
                {hasCenterContent ? (
                  <ErrorBoundary>{centerContent}</ErrorBoundary>
                ) : (
                  <>
                    <ErrorBoundary>
                      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{main}</div>
                    </ErrorBoundary>
                    {bottomComposer && <ErrorBoundary>{bottomComposer}</ErrorBoundary>}
                  </>
                )}
                {centerOverlay && <ErrorBoundary>{centerOverlay}</ErrorBoundary>}
              </motion.div>
              {centerTopOverlay && <OverlayHost>{centerTopOverlay}</OverlayHost>}
              {bottomPane && <ErrorBoundary>{bottomPane}</ErrorBoundary>}
            </div>

            {rightPane}
          </div>
        </div>

        <RightPaneHost open={rightPaneOpen}>{pane}</RightPaneHost>
      </div>

      {sidePanel && (
        <div data-chat-side-panel-host className="pointer-events-none absolute inset-0 z-80 *:pointer-events-auto">
          <ErrorBoundary>{sidePanel}</ErrorBoundary>
        </div>
      )}

      <OverlayHost>{overlay}</OverlayHost>
    </div>
  )
}
