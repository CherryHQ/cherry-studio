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
// Chromium may omit the compatibility click; disarm after a short window so keyboard clicks aren't swallowed.
const RELEASE_SUPPRESSION_TIMEOUT_MS = 400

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
 * Move/up/cancel, keyboard input, external focus changes, and window blur are
 * also observed on `window` while a hold is pending: drag sensors can capture
 * the pointer on `<body>` (see the Sortable Agent Note), which hides the
 * gesture from the row, and keyboard shortcuts or focus shifts (e.g. Escape
 * cancelling a drag or opening global search) must abort the pending hold so
 * the menu never opens after the gesture was interrupted. When an interrupted
 * hold is released, the trailing compatibility `mousedown` and `click` are
 * also suppressed so the release cannot blur or dismiss newly opened UI.
 */
export function useLongPressToContextMenu(options?: UseLongPressToContextMenuOptions) {
  const delay = options?.delay ?? DEFAULT_DELAY_MS
  const moveTolerancePx = options?.moveTolerancePx ?? DEFAULT_MOVE_TOLERANCE_PX
  const enabled = options?.enabled ?? true

  const timerRef = useRef<number | undefined>(undefined)
  const startRef = useRef<(LongPressPoint & { pointerId: number }) | null>(null)
  const targetRef = useRef<Element | null>(null)
  const firedRef = useRef(false)
  const interruptedRef = useRef(false)
  const windowListenersRef = useRef<(() => void) | null>(null)
  const releaseGuardRef = useRef<(() => void) | null>(null)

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
      releaseGuardRef.current?.()
    },
    [clearTimer, detachWindowListeners]
  )

  const armReleaseSuppression = useCallback(() => {
    if (releaseGuardRef.current) return
    let active = true
    let timerId: number | undefined

    const teardown = () => {
      if (!active) return
      active = false
      window.removeEventListener('mousedown', onMouseDown, { capture: true })
      window.removeEventListener('click', onClick, { capture: true })
      window.removeEventListener('pointerdown', onNextPointerDown, { capture: true })
      if (timerId !== undefined) {
        window.clearTimeout(timerId)
        timerId = undefined
      }
      releaseGuardRef.current = null
    }

    const onMouseDown = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
    }
    const onClick = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      teardown()
    }
    const onNextPointerDown = () => {
      teardown()
    }

    window.addEventListener('mousedown', onMouseDown, { capture: true })
    window.addEventListener('click', onClick, { capture: true })
    window.addEventListener('pointerdown', onNextPointerDown, { capture: true })
    timerId = window.setTimeout(teardown, RELEASE_SUPPRESSION_TIMEOUT_MS)
    releaseGuardRef.current = teardown
  }, [])

  const interrupt = useCallback(() => {
    if (!startRef.current) return
    clearTimer()
    targetRef.current = null
    interruptedRef.current = true
  }, [clearTimer])

  const cancel = useCallback(() => {
    clearTimer()
    detachWindowListeners()
    startRef.current = null
    targetRef.current = null
    interruptedRef.current = false
  }, [clearTimer, detachWindowListeners])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      if (!enabled) return
      // Touch-only: mouse keeps right-click, pen keeps barrel button, and drag
      // reorder relies on uninterrupted pointer streams.
      if (event.pointerType !== 'touch') return
      if (event.isPrimary === false) return

      const host = event.currentTarget instanceof Element ? event.currentTarget : null
      firedRef.current = false
      interruptedRef.current = false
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
        if (interruptedRef.current) {
          interruptedRef.current = false
          armReleaseSuppression()
        }
      }
      const onWindowKeyDown = () => {
        interrupt()
      }
      const onWindowFocusIn = (focusEvent: FocusEvent) => {
        if (host && focusEvent.target instanceof Node && host.contains(focusEvent.target)) return
        interrupt()
      }
      const onWindowBlur = () => {
        interrupt()
      }
      window.addEventListener('pointermove', onWindowPointerMove, { capture: true })
      window.addEventListener('pointerup', onWindowPointerDone, { capture: true })
      window.addEventListener('pointercancel', onWindowPointerDone, { capture: true })
      window.addEventListener('keydown', onWindowKeyDown, { capture: true })
      window.addEventListener('focusin', onWindowFocusIn, { capture: true })
      window.addEventListener('blur', onWindowBlur)
      windowListenersRef.current = () => {
        window.removeEventListener('pointermove', onWindowPointerMove, { capture: true })
        window.removeEventListener('pointerup', onWindowPointerDone, { capture: true })
        window.removeEventListener('pointercancel', onWindowPointerDone, { capture: true })
        window.removeEventListener('keydown', onWindowKeyDown, { capture: true })
        window.removeEventListener('focusin', onWindowFocusIn, { capture: true })
        window.removeEventListener('blur', onWindowBlur)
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
    [armReleaseSuppression, cancel, clearTimer, delay, detachWindowListeners, enabled, interrupt, moveTolerancePx]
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
