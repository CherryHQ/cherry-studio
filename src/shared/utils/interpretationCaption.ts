import { clamp } from 'es-toolkit'

import type { ScreenRect } from '@shared/ai/interpretation'

/** Space between the captions and the edge of the display, unless someone moves them closer. */
export const CAPTION_EDGE_MARGIN = 16
const MIN_WIDTH = 460
const USUAL_MAX_WIDTH = 1200
const USUAL_WIDTH_PERCENT = 64
const MAX_HEIGHT_RATIO = 0.55

/** The captions without the strip beside them, `percent` of the display wide. Null gives the usual width. */
export function captionBoxWidth(workArea: ScreenRect, percent: number | null): number {
  const width = Math.round((workArea.width * (percent ?? USUAL_WIDTH_PERCENT)) / 100)
  return Math.min(workArea.width, clamp(width, MIN_WIDTH, percent === null ? USUAL_MAX_WIDTH : Infinity))
}

/** The narrowest width that can be chosen, in percent of the display. */
export function minCaptionWidthPercent(workArea: ScreenRect): number {
  return Math.min(100, Math.ceil((MIN_WIDTH / workArea.width) * 100))
}

export function captionBoxMaxHeight(workArea: ScreenRect): number {
  return Math.floor(workArea.height * MAX_HEIGHT_RATIO)
}

/** Bottom centre, where subtitles are expected. */
export function defaultCaptionBox(height: number, workArea: ScreenRect, percent: number | null): ScreenRect {
  const width = captionBoxWidth(workArea, percent)
  return {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + workArea.height - height - CAPTION_EDGE_MARGIN,
    width,
    height
  }
}

/** The side with more room, which is also where menus open. The opposite edge stays put when the height changes. */
export function captionStripSide(anchor: ScreenRect, workArea: ScreenRect): 'above' | 'below' {
  const above = anchor.y - workArea.y
  const below = workArea.y + workArea.height - (anchor.y + anchor.height)
  return above >= below ? 'above' : 'below'
}

/** Gives a box chosen earlier its current size, inside the work area. */
export function placeCaptionBox(
  anchor: ScreenRect,
  size: { readonly width: number; readonly height: number },
  workArea: ScreenRect
): ScreenRect {
  const width = Math.min(size.width, workArea.width)
  const height = Math.min(size.height, captionBoxMaxHeight(workArea))
  const x = Math.round(anchor.x + (anchor.width - width) / 2)
  const y = captionStripSide(anchor, workArea) === 'above' ? anchor.y + anchor.height - height : anchor.y
  return {
    x: clamp(x, workArea.x, workArea.x + workArea.width - width),
    y: clamp(y, workArea.y, workArea.y + workArea.height - height),
    width,
    height
  }
}

const centredX = (width: number, workArea: ScreenRect) => workArea.x + Math.round((workArea.width - width) / 2)

/** Whether the captions have as much room on the left as on the right. Sizes in whole pixels can miss it by one. */
function isCaptionBoxCentred({ x, width }: ScreenRect, workArea: ScreenRect): boolean {
  return Math.abs(x - centredX(width, workArea)) <= 1
}

/** Changes the width and keeps one side, or the middle, where it is. */
export function widenCaptionBox(
  box: ScreenRect,
  width: number,
  workArea: ScreenRect,
  held: 'left' | 'center' | 'right'
): ScreenRect {
  if (held === 'center' && isCaptionBoxCentred(box, workArea)) {
    // Halves of odd widths would add up and push the captions out of the middle.
    return { ...box, width, x: centredX(width, workArea) }
  }
  const grown = width - box.width
  const x = box.x - { left: 0, center: Math.round(grown / 2), right: grown }[held]
  return { ...box, width, x: clamp(x, workArea.x, workArea.x + workArea.width - width) }
}

export type CaptionBoxSide = 'left' | 'right'

/** The captions, and their width in percent of the display, after `side` was pulled `byX` pixels to the right. */
export function pullCaptionBoxSide(
  box: ScreenRect,
  side: CaptionBoxSide,
  byX: number,
  workArea: ScreenRect
): { readonly box: ScreenRect; readonly width: number } {
  // Centred captions stay centred, so both sides move.
  const centred = isCaptionBoxCentred(box, workArea)
  const wider = (side === 'left' ? -byX : byX) * (centred ? 2 : 1)
  const percent = Math.round(((box.width + wider) / workArea.width) * 100)
  const width = clamp(percent, minCaptionWidthPercent(workArea), 100)
  const held = centred ? 'center' : side === 'left' ? 'right' : 'left'
  return { box: widenCaptionBox(box, captionBoxWidth(workArea, width), workArea, held), width }
}
