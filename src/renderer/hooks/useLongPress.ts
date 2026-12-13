import { useCallback, useEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'

export interface LongPressPoint {
  x: number
  y: number
}

interface UseLongPressToContextMenuOptions {
  /** Hold duration before the menu opens. Defaults to 500ms. */
  delay?: number
  /** Pointer travel that cancels the hold. Defaults to 10px. */
  moveTolerancePx?: number
  /** When false, no timers are armed. Defaults to true. */
  enabled?: boolean
}

const DEFAULT_DELAY_MS = 500
const DEFAULT_MOVE_TOLERANCE_PX = 10

/**
 * Long-press equivalent of right-click for resource-list rows.
 *
 * Desktop right-click already reaches `CommandContextMenu` through the native
 * `contextmenu` event. Touch pointers don't reliably fire `contextmenu`, so a
 * sustained touch hold dispatches a synthetic `contextmenu` MouseEvent at the
 * press coordinates. It bubbles through the existing `onContextMenu` wrappers
 * (row identification) into Radix `ContextMenuTrigger` / the native popup
 * path, so cherry vs native presentation modes keep working without forks.
 *
 * Only `touch` pointers arm the timer: mouse right-click and drag-reorder use
 * their own gestures and must not be disturbed. A hold that fires suppresses
 * the release `click` so a long-press never also switches the conversation.
 *
 * Move/up/cancel are also observed on `window` while a hold is pending: drag
 * sensors can capture the pointer on `<body>` (see the Sortable Agent Note),
 * which hides the gesture from the row, so row-level handlers alone would miss
 * the cancel and wrongly open the menu mid-drag.
 */
export function useLongPressToContextMenu(options?: UseLongPressToContextMenuOptions) {
  const delay = options?.delay ?? DEFAULT_DELAY_MS
  const moveTolerancePx = options?.moveTolerancePx ?? DEFAULT_MOVE_TOLERANCE_PX
  const enabled = options?.enabled ?? true

  const timerRef = useRef<number | undefined>(undefined)
  const startRef = useRef<(LongPressPoint & { pointerId: number }) | null>(null)
  const targetRef = useRef<Element | null>(null)
  const firedRef = useRef(false)
  const interruptedReleaseRef = useRef<AbortController | null>(null)
  const windowListenersRef = useRef<(() => void) | null>(null)

  const detachWindowListeners = useCallback(() => {
    windowListenersRef.current?.()
    windowListenersRef.current = null
  }, [])

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
  }, [])

  useEffect(
    () => () => {
      clearTimer()
      detachWindowListeners()
      interruptedReleaseRef.current?.abort()
    },
    [clearTimer, detachWindowListeners]
  )

  const cancel = useCallback(() => {
    clearTimer()
    detachWindowListeners()
    startRef.current = null
    targetRef.current = null
  }, [clearTimer, detachWindowListeners])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      if (!enabled) return
      // Touch-only: mouse keeps right-click, pen keeps barrel button, and drag
      // reorder relies on uninterrupted pointer streams.
      if (event.pointerType !== 'touch') return
      if (event.isPrimary === false) return

      firedRef.current = false
      startRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId }
      // Dispatch on the deepest target so command-origin scope resolution sees
      // the same element a real right-click would carry.
      targetRef.current =
        event.target instanceof Element
          ? event.target
          : event.currentTarget instanceof Element
            ? event.currentTarget
            : null
      clearTimer()
      detachWindowListeners()
      const startX = event.clientX
      const startY = event.clientY
      const onWindowPointerMove = (move: PointerEvent) => {
        const start = startRef.current
        if (!start || move.pointerId !== start.pointerId) return
        if (Math.hypot(move.clientX - start.x, move.clientY - start.y) > moveTolerancePx) {
          cancel()
        }
      }
      const onWindowPointerDone = (done: PointerEvent) => {
        const start = startRef.current
        if (start && done.pointerId !== start.pointerId) return
        if (done.type === 'pointercancel') {
          cancel()
          firedRef.current = false
          return
        }
        clearTimer()
        detachWindowListeners()
        startRef.current = null
        targetRef.current = null
      }
      const row = event.currentTarget
      let touchIdentifier: number | undefined
      const onWindowTouchStart = (touch: TouchEvent) => {
        touchIdentifier ??= Array.from(touch.changedTouches).find(
          (point) => point.target === targetRef.current
        )?.identifier
      }
      const interrupt = () => {
        cancel()
        if (touchIdentifier === undefined) return
        interruptedReleaseRef.current?.abort()
        const release = new AbortController()
        interruptedReleaseRef.current = release
        const hasTouch = (touch: TouchEvent) =>
          Array.from(touch.changedTouches).some((point) => point.identifier === touchIdentifier)
        window.addEventListener(
          'touchend',
          (touch) => {
            if (!hasTouch(touch)) return
            touch.preventDefault()
            release.abort()
          },
          { capture: true, passive: false, signal: release.signal }
        )
        window.addEventListener(
          'touchcancel',
          (touch) => {
            if (hasTouch(touch)) release.abort()
          },
          { capture: true, signal: release.signal }
        )
        window.addEventListener('pointerdown', () => release.abort(), { capture: true, signal: release.signal })
      }
      const onWindowFocusIn = (focus: FocusEvent) => {
        if (!(focus.target instanceof Node) || !row.contains(focus.target)) interrupt()
      }
      window.addEventListener('keydown', interrupt, { capture: true })
      window.addEventListener('touchstart', onWindowTouchStart, { capture: true })
      window.addEventListener('focusin', onWindowFocusIn, { capture: true })
      window.addEventListener('blur', interrupt)
      window.addEventListener('pointermove', onWindowPointerMove, { capture: true })
      window.addEventListener('pointerup', onWindowPointerDone, { capture: true })
      window.addEventListener('pointercancel', onWindowPointerDone, { capture: true })
      windowListenersRef.current = () => {
        window.removeEventListener('keydown', interrupt, { capture: true })
        window.removeEventListener('touchstart', onWindowTouchStart, { capture: true })
        window.removeEventListener('focusin', onWindowFocusIn, { capture: true })
        window.removeEventListener('blur', interrupt)
        window.removeEventListener('pointermove', onWindowPointerMove, { capture: true })
        window.removeEventListener('pointerup', onWindowPointerDone, { capture: true })
        window.removeEventListener('pointercancel', onWindowPointerDone, { capture: true })
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined
        startRef.current = null
        detachWindowListeners()
        const target = targetRef.current
        targetRef.current = null
        if (!target || !target.isConnected) return
        firedRef.current = true
        target.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: startX, clientY: startY })
        )
      }, delay)
    },
    [cancel, clearTimer, delay, detachWindowListeners, enabled, moveTolerancePx]
  )

  const onPointerMove = useCallback(
    (event: ReactPointerEvent) => {
      const start = startRef.current
      if (!start || event.pointerId !== start.pointerId) return
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > moveTolerancePx) {
        cancel()
      }
    },
    [cancel, moveTolerancePx]
  )

  const onPointerUp = useCallback(
    (event: ReactPointerEvent) => {
      const start = startRef.current
      if (start && event.pointerId !== start.pointerId) return
      clearTimer()
      detachWindowListeners()
      startRef.current = null
      targetRef.current = null
      // Keep firedRef until click capture consumes it: the suppressed release
      // click arrives after pointerup on touch.
    },
    [clearTimer, detachWindowListeners]
  )

  const onPointerCancel = useCallback(
    (event: ReactPointerEvent) => {
      const start = startRef.current
      if (start && event.pointerId !== start.pointerId) return
      cancel()
      firedRef.current = false
    },
    [cancel]
  )

  const onClickCapture = useCallback((event: ReactMouseEvent) => {
    if (!firedRef.current) return
    firedRef.current = false
    event.stopPropagation()
    event.preventDefault()
  }, [])

  return { onClickCapture, onPointerCancel, onPointerDown, onPointerMove, onPointerUp }
}
