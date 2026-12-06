export const DEFAULT_IMAGE_SCALE = 1
export const MIN_IMAGE_SCALE = 0.25
export const MAX_IMAGE_SCALE = 4
export const IMAGE_SCALE_STEP = 0.25

export function nextImageScaleFromWheel(currentScale: number, deltaY: number): number {
  const wheelFactor = Number.isFinite(deltaY) ? Math.exp(-deltaY * 0.002) : 1
  return Math.min(MAX_IMAGE_SCALE, Math.max(MIN_IMAGE_SCALE, currentScale * wheelFactor))
}
