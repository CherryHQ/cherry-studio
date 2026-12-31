import { describe, expect, it } from 'vitest'

import { boxAtSpot, CAPTION_SPOTS, linesOf, moveBox, spotOf, widenBox } from '../captionPlaces'

/** The second display, so positions do not start at zero. */
const SCREEN = { x: 1440, y: 100, width: 1920, height: 1080 }
const BOX = { x: 1700, y: 400, width: 800, height: 160 }

describe('places of the captions', () => {
  it('has nine spots that it recognises again, 16 pixels from the edges', () => {
    const boxes = CAPTION_SPOTS.map((spot) => boxAtSpot(spot, BOX, SCREEN))
    expect(boxes.map((box) => spotOf(box, SCREEN))).toEqual(CAPTION_SPOTS)
    expect(boxes[0]).toEqual({ ...BOX, x: 1456, y: 116 })
    expect(boxes[8]).toEqual({ ...BOX, x: 1440 + 1920 - 16 - 800, y: 100 + 1080 - 16 - 160 })
    expect(spotOf(BOX, SCREEN)).toBeUndefined()
  })

  it('pulls the captions to a spot within reach, each axis on its own', () => {
    const middle = 1440 + (1920 - 800) / 2
    expect(moveBox({ ...BOX, x: middle + 19 }, SCREEN, 20)).toEqual({ ...BOX, x: middle })
    expect(moveBox({ ...BOX, x: middle + 21 }, SCREEN, 20)).toEqual({ ...BOX, x: middle + 21 })
    // Dropped beyond the corner.
    expect(spotOf(moveBox({ ...BOX, x: 9_000, y: -9_000 }, SCREEN, 20), SCREEN)).toBe('top_right')
  })

  it('lets the keyboard reach the edge of the display and no further', () => {
    expect(moveBox({ ...BOX, x: 1450 }, SCREEN)).toMatchObject({ x: 1450 })
    expect(moveBox({ ...BOX, x: 1400, y: 5_000 }, SCREEN)).toMatchObject({ x: 1440, y: 1020 })
  })

  it('calls captions as wide as the display centred', () => {
    expect(linesOf({ ...BOX, x: 1440, width: 1920 }, SCREEN)).toEqual({ column: 'center' })
  })

  it.each([
    ['left', 1700],
    ['center', 1600],
    ['right', 1500]
  ] as const)('keeps the %s of the captions in place when they get wider', (held, x) => {
    expect(widenBox(BOX, 1000, SCREEN, held)).toEqual({ ...BOX, width: 1000, x })
  })

  it('keeps centred captions centred through any number of small steps', () => {
    let box = boxAtSpot('bottom_center', BOX, SCREEN)
    for (let width = 801; width <= 1001; width += 25) box = widenBox(box, width, SCREEN, 'center')
    expect(spotOf(box, SCREEN)).toBe('bottom_center')
  })

  it('moves wider captions back onto the display', () => {
    expect(widenBox({ ...BOX, x: 2500 }, 1800, SCREEN, 'left')).toMatchObject({ x: 1560, width: 1800 })
  })
})
