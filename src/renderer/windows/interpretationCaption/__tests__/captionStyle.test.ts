import { describe, expect, it } from 'vitest'

import { type CaptionLook, captionMetrics, captionStyle, limitLook } from '../captionStyle'

const LOOK: CaptionLook = {
  preset: 'dark',
  content: 'bilingual',
  size: 28,
  lines: 2,
  textOpacity: 100,
  backgroundOpacity: 74
}

describe('caption style', () => {
  it('keeps stored values within the readable range', () => {
    expect(limitLook({ ...LOOK, size: 200, lines: 0, textOpacity: 5, backgroundOpacity: -1 })).toEqual({
      ...LOOK,
      size: 72,
      lines: 1,
      textOpacity: 50,
      backgroundOpacity: 0
    })
    expect(limitLook({ ...LOOK, size: 3, lines: 9, textOpacity: 101, backgroundOpacity: 300 })).toEqual({
      ...LOOK,
      size: 16,
      lines: 4,
      textOpacity: 100,
      backgroundOpacity: 100
    })
  })

  it('outlines text on a faint background, in the colour that background would have', () => {
    expect(captionStyle({ ...LOOK, backgroundOpacity: 35 }).textShadow).toBeUndefined()
    expect(captionStyle({ ...LOOK, backgroundOpacity: 34 }).textShadow).toContain('rgb(0 0 0 /')
    expect(captionStyle({ ...LOOK, preset: 'light', backgroundOpacity: 0 }).textShadow).toContain('rgb(255 255 255 /')
  })

  it('never dims any words below half', () => {
    const TENTATIVE = 0.7
    for (let textOpacity = 50; textOpacity <= 100; textOpacity++) {
      const { faint, textOpacity: shown } = captionStyle({ ...LOOK, textOpacity })
      expect(faint ? shown : shown * TENTATIVE).toBeGreaterThanOrEqual(0.5)
    }
  })
})

describe('caption size', () => {
  it('needs less height when one side is hidden, and gives the original the large size when it stands alone', () => {
    const both = captionMetrics(LOOK)
    const translation = captionMetrics({ ...LOOK, content: 'translation' })
    const original = captionMetrics({ ...LOOK, content: 'original' })
    expect(translation.height).toBeLessThan(both.height)
    expect(original.height).toBe(translation.height)
    expect(original.fontSize.source).toBe(28)
    expect(both.fontSize.source).toBeLessThan(28)
  })

  it('shows fewer lines rather than cover more of the display than allowed', () => {
    const tall = { ...LOOK, size: 72, lines: 4 }
    expect(captionMetrics(tall).maxLines).toBe(4)
    const limited = captionMetrics(tall, 500)
    expect(limited.maxLines).toBeLessThan(4)
    expect(limited.height + 2 * limited.paddingY).toBeLessThanOrEqual(500)
  })
})
