import { type KeyboardEvent, type PointerEvent, useRef } from 'react'

import { ipcApi } from '@renderer/ipc'

const DRAG_THRESHOLD = 4
const STEP = 10
const LARGE_STEP = 40
const DIRECTIONS: Record<string, readonly [x: number, y: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1]
}

const drag = (step: 'start' | 'move' | 'end' | 'cancel') =>
  void ipcApi.request('ai.interpretation.caption_window.drag', step)

/**
 * Moves the window with the pointer and the arrow keys. A system drag region would swallow the pointer events
 * that show the toolbar.
 */
export function useWindowMove() {
  const press = useRef<{ x: number; y: number; dragging: boolean; frame?: number }>(undefined)

  const release = () => {
    const { current } = press
    press.current = undefined
    if (!current) return
    if (current.frame !== undefined) cancelAnimationFrame(current.frame)
    drag(current.dragging ? 'end' : 'cancel')
  }

  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || (event.target as Element).closest('button')) return
      event.currentTarget.setPointerCapture(event.pointerId)
      press.current = { x: event.screenX, y: event.screenY, dragging: false }
      // Already now, so that the way to the threshold is not lost.
      drag('start')
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const { current } = press
      if (!current) return
      if (!current.dragging) {
        if (Math.hypot(event.screenX - current.x, event.screenY - current.y) < DRAG_THRESHOLD) return
        current.dragging = true
      }
      // At most one move per frame: the main process reads the latest position anyway.
      current.frame ??= requestAnimationFrame(() => {
        current.frame = undefined
        drag('move')
      })
    },
    onPointerUp: release,
    onPointerCancel: release,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      const direction = DIRECTIONS[event.key]
      if (!direction || event.target !== event.currentTarget) return
      event.preventDefault()
      const step = event.shiftKey ? LARGE_STEP : STEP
      void ipcApi.request('ai.interpretation.caption_window.move_by', {
        x: direction[0] * step,
        y: direction[1] * step
      })
    }
  }
}
