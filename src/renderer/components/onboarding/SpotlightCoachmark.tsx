import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { Button, Popover, PopoverAnchor, PopoverContent } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { measureVisibleRect, ONBOARDING_GUIDE_POPOVER_ATTR, sameRect } from './dom'
import type { SpotlightGuidePlacementResolver } from './types'

const DEFAULT_SIDE = 'bottom'
const DEFAULT_ALIGN = 'start'
const DEFAULT_SIDE_OFFSET = 12
const DEFAULT_CUTOUT_PADDING = 4
const DEFAULT_CUTOUT_RADIUS_CLASS = 'rounded-[10px]'

const EMPTY_RECT = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  toJSON: () => ({})
} as DOMRect

export interface SpotlightCoachmarkProps {
  guideId: string
  target: HTMLElement
  title: string
  description: string
  actionLabel: string
  onDismiss: () => void
  onAction?: () => void
  placement?: SpotlightGuidePlacementResolver
  cutoutTestId?: string
}

/**
 * Reusable one-time Spotlight coachmark overlay anchored to a visible DOM element.
 */
export function SpotlightCoachmark({
  guideId,
  target,
  title,
  description,
  actionLabel,
  onDismiss,
  onAction,
  placement,
  cutoutTestId
}: SpotlightCoachmarkProps) {
  const resolvedPlacement = typeof placement === 'function' ? placement(target) : placement
  const side = resolvedPlacement?.side ?? DEFAULT_SIDE
  const align = resolvedPlacement?.align ?? DEFAULT_ALIGN
  const sideOffset = resolvedPlacement?.sideOffset ?? DEFAULT_SIDE_OFFSET
  const cutoutPadding = resolvedPlacement?.cutoutPadding ?? DEFAULT_CUTOUT_PADDING
  const cutoutRadiusClassName = resolvedPlacement?.cutoutRadiusClassName ?? DEFAULT_CUTOUT_RADIUS_CLASS
  // Floating UI negates alignmentAxis for `end`, so `-cutoutPadding` aligns the card with the cutout edge for both `start` and `end`.
  const alignOffset = align === 'start' || align === 'end' ? -cutoutPadding : 0

  const [rect, setRect] = useState<DOMRect | null>(() => measureVisibleRect(target))

  const onDismissRef = useRef(onDismiss)
  useEffect(() => {
    onDismissRef.current = onDismiss
  }, [onDismiss])

  const onActionRef = useRef(onAction)
  useEffect(() => {
    onActionRef.current = onAction
  }, [onAction])

  const handleDismiss = useCallback(() => {
    onDismissRef.current()
  }, [])

  const triggeredActionGuideIdRef = useRef<string | null>(null)
  const handleAction = useCallback(() => {
    if (triggeredActionGuideIdRef.current === guideId) return
    triggeredActionGuideIdRef.current = guideId
    handleDismiss()
    onActionRef.current?.()
  }, [guideId, handleDismiss])

  // Keep cutout and popover bounds aligned with target layout and scroll changes.
  useLayoutEffect(() => {
    const updateRect = () => {
      const next = measureVisibleRect(target)
      setRect((prev) => (sameRect(prev, next) ? prev : next))
    }

    updateRect()

    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateRect) : null
    resizeObserver?.observe(target)
    window.addEventListener('resize', updateRect)
    window.addEventListener('scroll', updateRect, true)

    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', updateRect)
      window.removeEventListener('scroll', updateRect, true)
    }
  }, [target])

  // Allow clicking or keyboard-activating the spotlighted element to run its action and dismiss.
  const hasVisibleRect = rect !== null
  useEffect(() => {
    if (!hasVisibleRect) return
    target.addEventListener('click', handleDismiss)
    return () => {
      target.removeEventListener('click', handleDismiss)
    }
  }, [handleDismiss, hasVisibleRect, target])

  const virtualRef = useMemo(
    () => ({
      current: {
        getBoundingClientRect: () => rect ?? EMPTY_RECT
      }
    }),
    [rect]
  )

  if (!rect) return null

  return (
    <>
      {createPortal(
        <div
          aria-hidden="true"
          data-testid={cutoutTestId ?? `onboarding-guide-cutout-${guideId}`}
          className={cn(
            'pointer-events-none fixed z-[79] shadow-[0_0_0_9999px_rgb(0_0_0/0.5)] fade-in-0 animate-in duration-300 motion-reduce:animate-none',
            cutoutRadiusClassName
          )}
          style={{
            left: rect.left - cutoutPadding,
            top: rect.top - cutoutPadding,
            width: rect.width + cutoutPadding * 2,
            height: rect.height + cutoutPadding * 2
          }}
        />,
        document.body
      )}
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) handleDismiss()
        }}>
        <PopoverAnchor virtualRef={virtualRef} />
        <PopoverContent
          {...{ [ONBOARDING_GUIDE_POPOVER_ATTR]: guideId }}
          side={side}
          align={align}
          alignOffset={alignOffset}
          sideOffset={sideOffset}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          // Ignore programmatic focus shifts (e.g. composer autofocus on mount); outside clicks still dismiss via pointerdown.
          onFocusOutside={(event) => event.preventDefault()}
          className="w-76 overflow-hidden p-0">
          <div className="px-3.5 pt-2.5 pb-3">
            <div className="text-sm leading-5 font-semibold">{title}</div>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{description}</p>
            <div className="mt-1.5 flex items-center justify-end">
              <Button type="button" variant="emphasis" size="sm" onClick={handleAction}>
                {actionLabel}
              </Button>
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </>
  )
}
