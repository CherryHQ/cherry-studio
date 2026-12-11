// Google documents the 8K upscale input floor as "larger than about 2.1 MP"; use the nominal
// decimal figure so an input that only just clears the patch-count estimate cannot slip through.
const NANO_BANANA_3_UPSCALE_8K_MIN_PIXELS = 2_100_000
const NANO_BANANA_3_UPSCALE_8K_MIN_LONG_SIDE = 4096

export function isNanoBanana3ModelId(modelId: string | undefined): boolean {
  return /^gemini-nano-banana-3(?:$|-)/i.test((modelId ?? '').split('/').pop() ?? '')
}

export function meetsNanoBanana3Upscale8kInputSize(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false

  // The input qualifies at the nominal area floor or with a side of at least 4096 pixels.
  return (
    width * height >= NANO_BANANA_3_UPSCALE_8K_MIN_PIXELS ||
    Math.max(width, height) >= NANO_BANANA_3_UPSCALE_8K_MIN_LONG_SIDE
  )
}

export function isNanoBanana3Upscale8kTier(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toUpperCase() === '8K'
}
