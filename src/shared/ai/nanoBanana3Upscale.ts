const NANO_BANANA_3_UPSCALE_8K_MIN_PIXELS_EXCLUSIVE = 2048 * 32 * 32
const NANO_BANANA_3_UPSCALE_8K_MIN_LONG_SIDE = 4096

export function isNanoBanana3ModelId(modelId: string | undefined): boolean {
  return /^gemini-nano-banana-3(?:$|-)/i.test((modelId ?? '').split('/').pop() ?? '')
}

export function meetsNanoBanana3Upscale8kInputSize(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false

  // The docs leave edge patch rounding unspecified, so use actual pixel area as a conservative local check.
  // Meeting either the area or the longest-side threshold is sufficient.
  return (
    width * height > NANO_BANANA_3_UPSCALE_8K_MIN_PIXELS_EXCLUSIVE ||
    Math.max(width, height) >= NANO_BANANA_3_UPSCALE_8K_MIN_LONG_SIDE
  )
}

export function isNanoBanana3Upscale8kTier(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toUpperCase() === '8K'
}
