import type { Display, Rectangle } from 'electron'

import { fitMainWindowBounds } from '@main/services/mainWindowBounds'
import type { BrowserPopoutBoundsCache, BrowserPopoutDisplayBounds } from '@shared/data/cache/cacheValueTypes'

type PopoutDisplay = Pick<Display, 'id' | 'workArea'>

export function normalizePopoutBounds(bounds?: BrowserPopoutDisplayBounds): BrowserPopoutDisplayBounds | undefined {
  if (!bounds) return undefined
  const { x, y, width, height, isMaximized } = bounds
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined
  return { x, y, width, height, ...(typeof isMaximized === 'boolean' && { isMaximized }) }
}

export function resolvePopoutRestoreBounds(
  cache: BrowserPopoutBoundsCache,
  displays: readonly PopoutDisplay[],
  sourceDisplay: PopoutDisplay
): { bounds: Rectangle; displayId: string; isMaximized: boolean } {
  const lastDisplay = displays.find(({ id }) => String(id) === cache.lastDisplayId)
  const lastBounds = lastDisplay && normalizePopoutBounds(cache.byDisplay?.[String(lastDisplay.id)])
  const target = lastDisplay && lastBounds ? lastDisplay : sourceDisplay
  const displayId = String(target.id)
  const { workArea } = target
  const saved = lastBounds ?? normalizePopoutBounds(cache.byDisplay?.[displayId])
  const width = Math.min(1040, workArea.width)
  const height = Math.min(760, workArea.height)
  const candidate = saved ?? {
    x: workArea.x + Math.floor((workArea.width - width) / 2),
    y: workArea.y + Math.floor((workArea.height - height) / 2),
    width,
    height
  }
  return {
    bounds: fitMainWindowBounds(candidate, workArea, 640, 480),
    displayId,
    isMaximized: saved?.isMaximized === true
  }
}

export function recordPopoutDisplayBounds(
  cache: BrowserPopoutBoundsCache,
  displayId: string,
  bounds: BrowserPopoutDisplayBounds
): BrowserPopoutBoundsCache {
  const normalized = normalizePopoutBounds(bounds)
  return normalized ? { lastDisplayId: displayId, byDisplay: { ...cache.byDisplay, [displayId]: normalized } } : cache
}
