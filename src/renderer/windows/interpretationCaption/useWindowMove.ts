import { type KeyboardEvent, type PointerEvent, useRef } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { CaptionBoxSide } from '@shared/utils/interpretationCaption'

const logger = loggerService.withContext('InterpretationCaption')

const DRAG_THRESHOLD = 4
const STEP = 10
const LARGE_STEP = 40
const DIRECTIONS: Record<string, readonly [x: number, y: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1]
}
/** In percent of the display. */
const LARGE_WIDTH_STEP = 5
const WIDTH_STEPS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowDown: -1,
  ArrowRight: 1,
  ArrowUp: 1,
  Home: -100,
  End: 100
}

/** Marks what the pointer can pull by itself, so that it does not move the captions. */
export const PULLS = { 'data-pulls': true }

type DragStep = 'start' | 'move' | 'end' | 'cancel'

/**
 * Moves the window with the pointer and the arrow keys. A system drag region would swallow the pointer events
 * that show the toolbar.
 */
export function useWindowMove() {
  const { onPointerDown, ...pointer } = useWindowDrag(
    (step) => void ipcApi.request('ai.interpretation.caption_window.drag', step)
  )
  return {
    ...pointer,
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (!(event.target as Element).closest('button, [data-pulls]')) onPointerDown(event)
    },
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

/** Changes the width of the captions by pulling one side of them, and with the keys of a slider. */
export function useWindowWiden(side: CaptionBoxSide) {
  const complain = (error: unknown) => logger.error('Failed to change the width of the captions', error as Error)
  return {
    ...useWindowDrag(
      (step) => void ipcApi.request('ai.interpretation.caption_window.drag_side', { side, step }).catch(complain),
      'horizontal'
    ),
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      const step = WIDTH_STEPS[event.key]
      if (!step) return
      event.preventDefault()
      const large = event.shiftKey && Math.abs(step) === 1
      void ipcApi
        .request('ai.interpretation.caption_window.widen_by', large ? step * LARGE_WIDTH_STEP : step)
        .catch(complain)
    }
  }
}

/** Tells the main process when a drag starts, goes on and ends. It reads the pointer's position itself. */
function useWindowDrag(tell: (step: DragStep) => void, axis: 'both' | 'horizontal' = 'both') {
  const press = useRef<{ x: number; y: number; dragging: boolean; frame?: number }>(undefined)

  const release = () => {
    const { current } = press
    press.current = undefined
    if (!current) return
    if (current.frame !== undefined) cancelAnimationFrame(current.frame)
    tell(current.dragging ? 'end' : 'cancel')
  }

  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return
      event.currentTarget.setPointerCapture(event.pointerId)
      press.current = { x: event.screenX, y: event.screenY, dragging: false }
      // Already now, so that the way to the threshold is not lost.
      tell('start')
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const { current } = press
      if (!current) return
      if (!current.dragging) {
        const dx = event.screenX - current.x
        const distance = axis === 'horizontal' ? Math.abs(dx) : Math.hypot(dx, event.screenY - current.y)
        if (distance < DRAG_THRESHOLD) return
        current.dragging = true
      }
      // At most one move per frame: the main process reads the latest position anyway.
      current.frame ??= requestAnimationFrame(() => {
        current.frame = undefined
        tell('move')
      })
    },
    onPointerUp: release,
    onPointerCancel: release
  }
}
