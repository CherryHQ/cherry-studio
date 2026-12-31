import type { CSSProperties, ReactNode } from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import {
  ChatBottomOverlayInsetProvider,
  type ChatBottomOverlayInsets
} from '@renderer/components/chat/layout/ChatViewportInsetContext'
import {
  getComposerDockMotionAttributes,
  useComposerDockMotionTransition
} from '@renderer/components/chat/motion/composerDockMotion'
import { useOptionalQuickPanelSession } from '@renderer/components/QuickPanel'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

const COMPOSER_MESSAGE_GAP_PX = 16

export type ComposerDockPlacement = 'home' | 'docked'

interface ComposerDockTransitionFrameProps {
  placement: ComposerDockPlacement
  main: ReactNode
  composer: ReactNode
  mainVisible?: boolean
  /** Lift the composer above a full-area overlay (e.g. a maximized side pane). */
  composerElevated?: boolean
  overlay?: ReactNode
}

interface ComposerInlineInsets {
  left: number
  right: number
}

interface ComposerBottomInsets extends ChatBottomOverlayInsets {
  reservedHeight: number
}

const ZERO_COMPOSER_INLINE_INSETS: ComposerInlineInsets = { left: 0, right: 0 }

function findComposerViewportInsetTarget(node: HTMLElement): HTMLElement | null {
  const activeLayer = node.querySelector<HTMLElement>('[data-composer-active-layer]')
  const targetRoot = activeLayer ?? node

  return (
    targetRoot.querySelector<HTMLElement>('[data-composer-viewport-inset-target]') ??
    targetRoot.querySelector<HTMLElement>('[data-composer-inputbar]')
  )
}

export default function ComposerDockTransitionFrame({
  placement,
  main,
  composer,
  mainVisible = placement === 'docked',
  composerElevated = false,
  overlay
}: ComposerDockTransitionFrameProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const hasMeasuredInsetsRef = useRef(false)
  const [bottomOverlayInsets, setBottomOverlayInsets] = useState<ComposerBottomInsets | null>(null)
  const [composerInlineInsets, setComposerInlineInsets] = useState<ComposerInlineInsets>(ZERO_COMPOSER_INLINE_INSETS)
  const minimalHome = useIsMinimalHome()
  const isDocked = placement === 'docked'
  const hasComposer = Boolean(composer)
  const dockMotionTransition = useComposerDockMotionTransition(placement)
  const dockMotionAttributes = getComposerDockMotionAttributes(dockMotionTransition)
  const quickPanel = useOptionalQuickPanelSession()
  const fadeEnd = minimalHome ? bottomOverlayInsets?.contentBottomPadding : undefined
  const messageMask =
    fadeEnd === undefined
      ? undefined
      : `linear-gradient(to top, transparent ${Math.max(0, fadeEnd - COMPOSER_MESSAGE_GAP_PX)}px, black ${fadeEnd}px)`

  // Home placement asks the quick panel to fill the available height above the input.
  // Pushed explicitly through context (no DOM contract); no-op when there is no provider.
  const setQuickPanelFill = quickPanel?.setFillToAvailableHeight
  useLayoutEffect(() => {
    if (!setQuickPanelFill) return
    setQuickPanelFill(placement === 'home')
    return () => setQuickPanelFill(false)
  }, [placement, setQuickPanelFill])

  useEffect(() => {
    const node = composerRef.current
    if (!node) return
    let observer: ResizeObserver | null = null
    let observedInsetTarget: HTMLElement | null = null
    let observedScroller: HTMLElement | null = null
    let rafId = 0

    const updateInset = () => {
      if (!isDocked || !hasComposer) {
        hasMeasuredInsetsRef.current = false
        setBottomOverlayInsets(null)
        setComposerInlineInsets((current) =>
          current.left === 0 && current.right === 0 ? current : ZERO_COMPOSER_INLINE_INSETS
        )
        return
      }
      const insetTarget = findComposerViewportInsetTarget(node)
      if (observer && insetTarget !== observedInsetTarget) {
        if (observedInsetTarget) observer.unobserve(observedInsetTarget)
        if (insetTarget) observer.observe(insetTarget)
        observedInsetTarget = insetTarget
      }
      const root = rootRef.current
      if (!insetTarget || !root) {
        if (observer && observedScroller) {
          observer.unobserve(observedScroller)
          observedScroller = null
        }
        hasMeasuredInsetsRef.current = false
        setBottomOverlayInsets(null)
        setComposerInlineInsets((current) =>
          current.left === 0 && current.right === 0 ? current : ZERO_COMPOSER_INLINE_INSETS
        )
        return
      }
      const insetTargetRect = insetTarget.getBoundingClientRect()
      // A composer mid-swap (e.g. its lazy chunk still loading behind Suspense)
      // measures as a zero rect. Deriving insets from it would push the message
      // list's bottom margin to the full stage height and collapse the list to
      // zero height, so keep the last good insets until the composer lays out.
      if (insetTargetRect.width === 0 && insetTargetRect.height === 0) return
      hasMeasuredInsetsRef.current = true
      const composerRect = node.getBoundingClientRect()
      const rootRect = root.getBoundingClientRect()
      let scroller: HTMLElement | null = null
      let scrollerClientWidth = 0
      for (const candidate of root.querySelectorAll<HTMLElement>('[data-message-virtual-list-scroller]')) {
        const width = candidate.clientWidth
        if (width > 0) {
          scroller = candidate
          scrollerClientWidth = width
          break
        }
      }
      if (observer && scroller !== observedScroller) {
        if (observedScroller) observer.unobserve(observedScroller)
        if (scroller) observer.observe(scroller)
        observedScroller = scroller
      }
      const scrollerRect = scroller?.getBoundingClientRect()
      // Transparent inputs need real space above the dock so scrolling text can't show through them.
      const reservedHeight = insetTarget.hasAttribute('data-composer-transparent') ? insetTargetRect.height : 0
      const bottomMargin = Math.max(0, rootRect.bottom - insetTargetRect.bottom)
      const nextBottomOverlayInsets = {
        reservedHeight,
        contentBottomPadding: Math.max(
          0,
          insetTargetRect.bottom -
            reservedHeight -
            composerRect.top +
            COMPOSER_MESSAGE_GAP_PX +
            (minimalHome ? bottomMargin : 0)
        ),
        scrollerBottomMargin: minimalHome ? 0 : bottomMargin
      }
      const nextComposerInlineInsets = scrollerRect
        ? {
            left: Math.max(0, scrollerRect.left - rootRect.left),
            right: Math.max(0, rootRect.right - scrollerRect.left - scrollerClientWidth)
          }
        : ZERO_COMPOSER_INLINE_INSETS
      setBottomOverlayInsets((current) =>
        current?.reservedHeight === reservedHeight &&
        current.contentBottomPadding === nextBottomOverlayInsets.contentBottomPadding &&
        current.scrollerBottomMargin === nextBottomOverlayInsets.scrollerBottomMargin
          ? current
          : nextBottomOverlayInsets
      )
      setComposerInlineInsets((current) =>
        current.left === nextComposerInlineInsets.left && current.right === nextComposerInlineInsets.right
          ? current
          : nextComposerInlineInsets
      )
    }

    const scheduleUpdateInset = () => {
      if (rafId !== 0) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        updateInset()
      })
    }

    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleUpdateInset)
      if (rootRef.current) observer.observe(rootRef.current)
      observer.observe(node)
      const initialInsetTarget = isDocked && hasComposer ? findComposerViewportInsetTarget(node) : null
      if (initialInsetTarget) {
        observer.observe(initialInsetTarget)
        observedInsetTarget = initialInsetTarget
      }
    }

    // Reuse prior inset measurements on Activity reappear and refresh in rAF instead of blocking commit.
    if (!isDocked || !hasComposer || !hasMeasuredInsetsRef.current) {
      updateInset()
    } else {
      scheduleUpdateInset()
    }

    const mutationObserver = typeof MutationObserver === 'undefined' ? null : new MutationObserver(scheduleUpdateInset)
    mutationObserver?.observe(node, {
      attributes: true,
      attributeFilter: ['data-composer-active-layer', 'data-composer-active-override', 'data-composer-transparent'],
      subtree: true
    })

    return () => {
      if (rafId !== 0) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      mutationObserver?.disconnect()
      observer?.disconnect()
    }
  }, [hasComposer, isDocked, minimalHome])

  return (
    <div ref={rootRef} data-composer-stage="" className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <ChatBottomOverlayInsetProvider value={bottomOverlayInsets}>
        <div
          data-composer-stage-main=""
          className={cn(
            'flex h-full min-h-0 flex-1 flex-col overflow-hidden',
            !mainVisible && 'pointer-events-none',
            messageMask && '[&_[data-message-virtual-list-scroller]]:[mask-image:var(--chat-message-mask)]'
          )}
          style={
            {
              opacity: mainVisible ? 1 : 0,
              marginBottom: bottomOverlayInsets?.reservedHeight,
              '--chat-message-mask': messageMask
            } as CSSProperties
          }>
          {main}
        </div>
      </ChatBottomOverlayInsetProvider>

      <div
        data-composer-dock-layer=""
        style={
          isDocked
            ? {
                paddingInlineStart: composerInlineInsets.left,
                paddingInlineEnd: composerInlineInsets.right
              }
            : undefined
        }
        className={cn(
          // The whole dock stack stays click-through: the layer, the wrapper, and
          // any width-capped centering inside the composer all span or flank the
          // pane, so pointer events are re-enabled only by the composer content
          // roots inside the width-capped layouts and in the override composers.
          'pointer-events-none absolute inset-x-0 w-full',
          composerElevated ? 'z-50' : 'z-10',
          isDocked
            ? minimalHome
              ? 'bottom-2'
              : 'bottom-0'
            : "top-0 bottom-0 flex flex-col before:min-h-0 before:flex-1 before:content-[''] after:min-h-0 after:flex-1 after:basis-[12vh] after:content-['']"
        )}>
        <div className="w-full shrink-0">
          <div
            ref={composerRef}
            data-composer-dock-surface=""
            data-composer-dock-motion={dockMotionAttributes?.motion}
            className={cn('w-full', dockMotionAttributes?.className)}>
            {composer}
          </div>
        </div>
      </div>

      {overlay}
    </div>
  )
}
