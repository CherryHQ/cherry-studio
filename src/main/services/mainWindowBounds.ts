import type { Rectangle } from 'electron'
import { screen } from 'electron'

import type { WindowOptions } from '@main/core/window/types'
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH } from '@shared/utils/window'

export function fitMainWindowBounds(
  bounds: Rectangle,
  area: Rectangle,
  minimumWidth = MIN_WINDOW_WIDTH,
  minimumHeight = MIN_WINDOW_HEIGHT
): Rectangle {
  const width = Math.min(area.width, Math.max(minimumWidth, bounds.width))
  const height = Math.min(area.height, Math.max(minimumHeight, bounds.height))
  return {
    x: Math.min(Math.max(bounds.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - height),
    width,
    height
  }
}

/**
 * Expand restored bounds only along axes below the effective minimum so runtime
 * minimum-size updates never shrink or relocate a window that already meets the floor.
 */
export function expandMainWindowBoundsToMinimum(
  bounds: Rectangle,
  area: Rectangle,
  minimumWidth = MIN_WINDOW_WIDTH,
  minimumHeight = MIN_WINDOW_HEIGHT
): Rectangle {
  const effectiveMinWidth = Math.min(minimumWidth, area.width)
  const effectiveMinHeight = Math.min(minimumHeight, area.height)
  const width = Math.max(bounds.width, effectiveMinWidth)
  const height = Math.max(bounds.height, effectiveMinHeight)
  if (width === bounds.width && height === bounds.height) {
    return bounds
  }
  const x =
    width > bounds.width && bounds.x + width > area.x + area.width
      ? Math.max(area.x, area.x + area.width - width)
      : bounds.x
  const y =
    height > bounds.height && bounds.y + height > area.y + area.height
      ? Math.max(area.y, area.y + area.height - height)
      : bounds.y
  return { x, y, width, height }
}

export function resolveMainWindowOptions(config: WindowOptions): void {
  const hasPosition = config.x !== undefined && config.y !== undefined
  const bounds = {
    x: config.x ?? 0,
    y: config.y ?? 0,
    width: config.width ?? 1440,
    height: config.height ?? 900
  }
  const { workArea } = hasPosition ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()
  if (!hasPosition) {
    bounds.width = Math.min(bounds.width, Math.floor(workArea.width * 0.9))
    bounds.height = Math.min(bounds.height, Math.floor(workArea.height * 0.9))
  }
  const placed = fitMainWindowBounds(bounds, workArea)
  if (!hasPosition) {
    placed.x = workArea.x + Math.floor((workArea.width - placed.width) / 2)
    placed.y = workArea.y + Math.floor((workArea.height - placed.height) / 2)
  }
  Object.assign(config, placed, {
    minWidth: Math.min(MIN_WINDOW_WIDTH, workArea.width),
    minHeight: Math.min(MIN_WINDOW_HEIGHT, workArea.height)
  })
}
