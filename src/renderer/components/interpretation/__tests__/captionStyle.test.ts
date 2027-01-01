import { describe, expect, it } from 'vitest'

import { type CaptionLook, captionMetrics, captionStyle, limitLook, missingFonts } from '../captionStyle'

const LOOK: CaptionLook = {
  preset: 'dark',
  content: 'bilingual',
  font: 'sans',
  translationColor: '',
  originalColor: '',
  backgroundColor: '',
  edge: 'none',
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

  it('falls back to a readable look when stored values make no sense', () => {
    const broken = {
      ...LOOK,
      preset: 'neon',
      font: 'comic',
      edge: 'glow',
      translationColor: 'red',
      originalColor: '#12',
      backgroundColor: 'url(x)'
    } as unknown as CaptionLook
    expect(limitLook(broken)).toEqual(LOOK)
    expect(limitLook({ ...LOOK, translationColor: '#FFe45c' }).translationColor).toBe('#FFe45c')
  })

  describe('fonts of this computer', () => {
    const OTHERS = ['Arial', 'PingFang SC', 'Hiragino Maru Gothic ProN', '微软雅黑']

    it.each([
      ['a Mac without extra fonts', ['Songti SC'], ['rounded', 'kai']],
      ['a Mac with a free Kai font', ['Songti SC', 'LXGW WenKai'], ['rounded']],
      ['Windows, which lists Chinese names', ['宋体', '楷体', '幼圆'], []],
      ['Windows without the Chinese fonts', ['宋体'], ['rounded', 'kai']],
      ['Windows with English names, however they are written', ['simsun', 'KAITI'], ['rounded']],
      ['Linux', ['Noto Serif CJK SC'], ['rounded', 'kai']],
      ['a system without any of them', [], ['serif', 'rounded', 'kai']]
    ])('knows what is missing on %s', (_system, installed, missing) => {
      expect([...missingFonts([...OTHERS, ...installed])]).toEqual(missing)
    })

    it('offers everything when the fonts could not be listed', () => {
      expect(missingFonts([]).size).toBe(0)
    })

    it.each(['Songti SC', '宋体', 'Yuanti SC', '幼圆', 'Kaiti SC', '楷体', '霞鹜文楷'])(
      'shows the captions in %s if that is what makes a font available',
      (family) => {
        const all = ['serif', 'rounded', 'kai'] as const
        const available = all.filter((font) => !missingFonts([family]).has(font))
        expect(available).toHaveLength(1)
        expect(captionMetrics({ ...LOOK, font: available[0] }).fontFamily).toContain(`"${family}"`)
      }
    )
  })

  describe('edge', () => {
    const shadows = (look: Partial<CaptionLook>) => {
      const { source, translation } = captionStyle({ ...LOOK, ...look }).text
      return [source.textShadow, translation.textShadow]
    }
    const BLACK = expect.stringContaining('rgb(0 0 0 /')
    const WHITE = expect.stringContaining('rgb(255 255 255 /')

    it('is an outline when the background is faint, and none of its own when it is not', () => {
      expect(shadows({ backgroundOpacity: 35 })).toEqual([undefined, undefined])
      expect(shadows({ backgroundOpacity: 34 })).toEqual([BLACK, BLACK])
      expect(shadows({ preset: 'light', backgroundOpacity: 0 })).toEqual([WHITE, WHITE])
    })

    it('is an outline for only the text that is too similar to the background', () => {
      expect(shadows({ backgroundColor: '#ffffff', translationColor: '#ffe45c', originalColor: '#404040' })).toEqual([
        undefined,
        BLACK
      ])
      expect(shadows({ originalColor: '#3a2317', backgroundColor: '#12324a' })).toEqual([WHITE, undefined])
    })

    it('is the chosen one on any background', () => {
      const outline = shadows({ edge: 'outline' })
      expect(outline).toEqual([BLACK, BLACK])
      expect(shadows({ edge: 'shadow', backgroundOpacity: 0 })).toEqual([BLACK, BLACK])
      expect(shadows({ edge: 'shadow', backgroundOpacity: 0 })).not.toEqual(outline)
    })
  })

  it('uses own colours instead of those of the preset, also for an original that stands alone', () => {
    const colors = (look: Partial<CaptionLook>) => {
      const { source, translation } = captionStyle({ ...LOOK, ...look }).text
      return [source.color, translation.color]
    }
    expect(colors({})).toEqual(['#e0e0e0', '#ffffff'])
    expect(colors({ translationColor: '#ffe45c' })).toEqual(['#e0e0e0', '#ffe45c'])
    expect(colors({ translationColor: '#ffe45c', content: 'original' })[0]).toBe('#ffe45c')
    expect(colors({ translationColor: '#ffe45c', originalColor: '#bfe3ff', content: 'original' })[0]).toBe('#bfe3ff')
    expect(captionStyle({ ...LOOK, backgroundColor: '#12324a' }).background).toBe('rgba(18, 50, 74, 0.74)')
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
