import { describe, expect, it } from 'vitest'

import { pullCaptionBoxSide, widenCaptionBox } from '../interpretationCaption'

/** The second display, so positions do not start at zero. */
const SCREEN = { x: 1440, y: 100, width: 1920, height: 1080 }
const BOX = { x: 1700, y: 400, width: 800, height: 160 }
const CENTRED = { ...BOX, x: 1440 + (1920 - 800) / 2 }

describe('widening the captions', () => {
  it.each([
    ['left', 1700],
    ['center', 1600],
    ['right', 1500]
  ] as const)('keeps the %s of the captions in place when they get wider', (held, x) => {
    expect(widenCaptionBox(BOX, 1000, SCREEN, held)).toEqual({ ...BOX, width: 1000, x })
  })

  it('keeps centred captions centred through any number of small steps', () => {
    let box = CENTRED
    for (let width = 801; width <= 1001; width += 25) box = widenCaptionBox(box, width, SCREEN, 'center')
    expect(Math.abs(box.x + box.width / 2 - (1440 + 1920 / 2))).toBeLessThanOrEqual(0.5)
  })

  it('moves wider captions back onto the display', () => {
    expect(widenCaptionBox({ ...BOX, x: 2500 }, 1800, SCREEN, 'left')).toMatchObject({ x: 1560, width: 1800 })
  })

  it.each([
    ['right', 160, 50, { x: 1700, width: 960 }],
    ['left', -160, 50, { x: 1540, width: 960 }],
    ['left', 224, 30, { x: 1924, width: 576 }]
  ] as const)('pulls the %s side by %i pixels and leaves the other one alone', (side, byX, width, expected) => {
    expect(pullCaptionBoxSide(BOX, side, byX, SCREEN)).toEqual({ box: { ...BOX, ...expected }, width })
  })

  it('moves both sides of centred captions, so that the pulled one stays at the pointer', () => {
    expect(pullCaptionBoxSide(CENTRED, 'right', 80, SCREEN)).toEqual({
      box: { ...CENTRED, x: CENTRED.x - 80, width: 960 },
      width: 50
    })
  })

  it('stops at the narrowest width that stays readable and at the whole display', () => {
    expect(pullCaptionBoxSide(BOX, 'right', -700, SCREEN)).toEqual({ box: { ...BOX, width: 461 }, width: 24 })
    expect(pullCaptionBoxSide(BOX, 'right', 9_000, SCREEN)).toEqual({
      box: { ...BOX, x: 1440, width: 1920 },
      width: 100
    })
  })
})
