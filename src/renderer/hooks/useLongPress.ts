import { useEffect, useLayoutEffect, useState } from 'react'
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

interface LongPressDeps {
  delay: number
  moveTolerancePx: number
  enabled: boolean
}

const DEFAULT_DELAY_MS = 500
const DEFAULT_MOVE_TOLERANCE_PX = 10

function createLongPressController(depsRef: { current: LongPressDeps }) {
  let timer: number | undefined
  let start: (LongPressPoint & { pointerId: number }) | null = null
  let target: Element | null = null
  let fired = false
  let windowListeners: (() => void) | null = null

  const detachWindowListeners = () => {
    windowListeners?.()
    windowListeners = null
  }

  const clearTimer = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timer = undefined
    }
  }

  const cancel = () => {
    clearTimer()
    detachWindowListeners()
    start = null
    target = null
  }

  const dispose = () => {
    clearTimer()
    detachWindowListeners()
  }

  const onPointerDown = (event: ReactPointerEvent) => {
    const { delay, enabled, moveTolerancePx } = depsRef.current
    if (!enabled) return
    // Touch-only: mouse keeps right-click, pen keeps barrel button, and drag
    // reorder relies on uninterrupted pointer streams.
    if (event.pointerType !== 'touch') return
    if (event.isPrimary === false) return

    fired = false
    start = { x: event.clientX, y: event.clientY, pointerId: event.pointerId }
    // Dispatch on the deepest target so command-origin scope resolution sees
    // the same element a real right-click would carry.
    target =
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
      if (!start || move.pointerId !== start.pointerId) return
      if (Math.hypot(move.clientX - start.x, move.clientY - start.y) > moveTolerancePx) {
        cancel()
      }
    }
    const onWindowPointerDone = (done: PointerEvent) => {
      if (start && done.pointerId !== start.pointerId) return
      if (done.type === 'pointercancel') {
        cancel()
        fired = false
        return
      }
      clearTimer()
      detachWindowListeners()
      start = null
      target = null
    }
    window.addEventListener('pointermove', onWindowPointerMove, { capture: true })
    window.addEventListener('pointerup', onWindowPointerDone, { capture: true })
    window.addEventListener('pointercancel', onWindowPointerDone, { capture: true })
    windowListeners = () => {
      window.removeEventListener('pointermove', onWindowPointerMove, { capture: true })
      window.removeEventListener('pointerup', onWindowPointerDone, { capture: true })
      window.removeEventListener('pointercancel', onWindowPointerDone, { capture: true })
    }
    timer = window.setTimeout(() => {
      timer = undefined
      start = null
      detachWindowListeners()
      const activeTarget = target
      target = null
      if (!activeTarget || !activeTarget.isConnected) return
      fired = true
      activeTarget.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: startX, clientY: startY })
      )
    }, delay)
  }

  const onPointerMove = (event: ReactPointerEvent) => {
    if (!start || event.pointerId !== start.pointerId) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > depsRef.current.moveTolerancePx) {
      cancel()
    }
  }

  const onPointerUp = (event: ReactPointerEvent) => {
    if (start && event.pointerId !== start.pointerId) return
    clearTimer()
    detachWindowListeners()
    start = null
    target = null
    // Keep fired until click capture consumes it: the suppressed release
    // click arrives after pointerup on touch.
  }

  const onPointerCancel = (event: ReactPointerEvent) => {
    if (start && event.pointerId !== start.pointerId) return
    cancel()
    fired = false
  }

  const onClickCapture = (event: ReactMouseEvent) => {
    if (!fired) return
    fired = false
    event.stopPropagation()
    event.preventDefault()
  }

  return {
    dispose,
    handlers: { onClickCapture, onPointerCancel, onPointerDown, onPointerMove, onPointerUp }
  }
}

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

  const [depsRef] = useState<{ current: LongPressDeps }>(() => ({
    current: { delay, moveTolerancePx, enabled }
  }))
  useLayoutEffect(() => {
    depsRef.current = { delay, moveTolerancePx, enabled }
  }, [delay, depsRef, enabled, moveTolerancePx])
  const [controller] = useState(() => createLongPressController(depsRef))

  useEffect(() => () => controller.dispose(), [controller])

  return controller.handlers
}
