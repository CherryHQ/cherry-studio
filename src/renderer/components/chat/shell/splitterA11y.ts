import type { KeyboardEvent } from 'react'

const SPLITTER_KEYBOARD_STEP = 16

interface VerticalSplitterOptions {
  width: number
  min: number
  max: number
  label: string
  /** Clamp + apply the next width (same clamp the pointer drag uses). */
  onResize: (nextWidth: number) => void
  /**
   * Left-edge handles grow the pane when dragged left, so invert the arrow keys
   * (ArrowLeft grows, ArrowRight shrinks). Right-edge handles use the default.
   */
  invert?: boolean
}

/**
 * Turns a bare drag handle into a focusable, keyboard-operable vertical splitter
 * (WAI-ARIA `separator`): Arrow keys nudge the width, Home/End jump to min/max.
 * Keyboard and screen-reader users can now discover and adjust pane widths.
 */
export function getVerticalSplitterProps({
  width,
  min,
  max,
  label,
  onResize,
  invert = false
}: VerticalSplitterOptions) {
  const grow = invert ? 'ArrowLeft' : 'ArrowRight'
  const shrink = invert ? 'ArrowRight' : 'ArrowLeft'

  return {
    role: 'separator' as const,
    'aria-orientation': 'vertical' as const,
    'aria-valuemin': min,
    'aria-valuemax': max,
    'aria-valuenow': width,
    'aria-label': label,
    tabIndex: 0,
    onKeyDown: (event: KeyboardEvent) => {
      switch (event.key) {
        case grow:
          event.preventDefault()
          onResize(width + SPLITTER_KEYBOARD_STEP)
          break
        case shrink:
          event.preventDefault()
          onResize(width - SPLITTER_KEYBOARD_STEP)
          break
        case 'Home':
          event.preventDefault()
          onResize(min)
          break
        case 'End':
          event.preventDefault()
          onResize(max)
          break
      }
    }
  }
}

interface HorizontalSplitterOptions {
  height: number
  min: number
  max: number
  label: string
  /** Clamp + apply the next height (same clamp the pointer drag uses). */
  onResize: (nextHeight: number) => void
  /**
   * Top-edge handles grow the bottom pane when dragged upward, so invert the arrow
   * keys (ArrowUp grows, ArrowDown shrinks).
   */
  invert?: boolean
}

/**
 * Turns a bare horizontal drag handle into a focusable, keyboard-operable horizontal splitter
 * (WAI-ARIA `separator`): ArrowUp/ArrowDown nudge the height, Home/End jump to min/max.
 */
export function getHorizontalSplitterProps({
  height,
  min,
  max,
  label,
  onResize,
  invert = false
}: HorizontalSplitterOptions) {
  const grow = invert ? 'ArrowUp' : 'ArrowDown'
  const shrink = invert ? 'ArrowDown' : 'ArrowUp'

  return {
    role: 'separator' as const,
    'aria-orientation': 'horizontal' as const,
    'aria-valuemin': min,
    'aria-valuemax': max,
    'aria-valuenow': height,
    'aria-label': label,
    tabIndex: 0,
    onKeyDown: (event: KeyboardEvent) => {
      switch (event.key) {
        case grow:
          event.preventDefault()
          onResize(height + SPLITTER_KEYBOARD_STEP)
          break
        case shrink:
          event.preventDefault()
          onResize(height - SPLITTER_KEYBOARD_STEP)
          break
        case 'Home':
          event.preventDefault()
          onResize(min)
          break
        case 'End':
          event.preventDefault()
          onResize(max)
          break
      }
    }
  }
}
