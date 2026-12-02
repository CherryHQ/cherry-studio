import { describe, expect, it } from 'vitest'

import { DEFAULT_IMAGE_SCALE, MAX_IMAGE_SCALE, MIN_IMAGE_SCALE, nextImageScaleFromWheel } from '../artboardImageScale'

describe('nextImageScaleFromWheel', () => {
  it('zooms gradually when a small gesture arrives as many wheel events', () => {
    const deltas = Array<number>(12).fill(-2)
    const scale = deltas.reduce((current, delta) => nextImageScaleFromWheel(current, delta), DEFAULT_IMAGE_SCALE)

    expect(scale).toBeGreaterThan(DEFAULT_IMAGE_SCALE)
    expect(scale).toBeLessThan(1.1)
    expect(scale).toBeCloseTo(nextImageScaleFromWheel(DEFAULT_IMAGE_SCALE, -24))
    expect(nextImageScaleFromWheel(scale, 24)).toBeCloseTo(DEFAULT_IMAGE_SCALE)
  })

  it('clamps at the shared 0.25x–4x artboard limits', () => {
    // Regression: repeated wheel input must not escape the toolbar scale bounds.
    expect(nextImageScaleFromWheel(MIN_IMAGE_SCALE, 100)).toBe(MIN_IMAGE_SCALE)
    expect(nextImageScaleFromWheel(MAX_IMAGE_SCALE, -100)).toBe(MAX_IMAGE_SCALE)
  })

  it('ignores a zero or non-finite wheel delta without changing scale', () => {
    expect(nextImageScaleFromWheel(1.5, 0)).toBe(1.5)
    expect(nextImageScaleFromWheel(1.5, Number.NaN)).toBe(1.5)
  })
})
