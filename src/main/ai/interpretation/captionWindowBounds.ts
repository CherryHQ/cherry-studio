import type { Rectangle } from 'electron'
import { clamp } from 'es-toolkit'

import type { CaptionWindowPlacement } from '@shared/ai/interpretation'

type StripSide = CaptionWindowPlacement['stripSide']

const EDGE_MARGIN = 16
const MIN_WIDTH = 460
const MAX_WIDTH = 1200
const WIDTH_RATIO = 0.64
const MAX_HEIGHT_RATIO = 0.55

export function captionBoxWidth(workArea: Rectangle): number {
  return Math.min(workArea.width, clamp(Math.round(workArea.width * WIDTH_RATIO), MIN_WIDTH, MAX_WIDTH))
}

export function captionBoxMaxHeight(workArea: Rectangle): number {
  return Math.floor(workArea.height * MAX_HEIGHT_RATIO)
}

/** Bottom centre, where subtitles are expected. */
export function defaultCaptionBox(height: number, workArea: Rectangle): Rectangle {
  const width = captionBoxWidth(workArea)
  return {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + workArea.height - height - EDGE_MARGIN,
    width,
    height
  }
}

/** The side with more room, which is also where menus open. The opposite edge stays put when the height changes. */
export function captionStripSide(anchor: Rectangle, workArea: Rectangle): StripSide {
  const above = anchor.y - workArea.y
  const below = workArea.y + workArea.height - (anchor.y + anchor.height)
  return above >= below ? 'above' : 'below'
}

/** Gives a box chosen earlier its current size, inside the work area. */
export function placeCaptionBox(
  anchor: Rectangle,
  size: { readonly width: number; readonly height: number },
  workArea: Rectangle
): Rectangle {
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

/** Room between the captions and the edge of the work area. */
export function captionStripRoom(box: Rectangle, stripSide: StripSide, workArea: Rectangle): number {
  return stripSide === 'above' ? box.y - workArea.y : workArea.y + workArea.height - (box.y + box.height)
}

export function captionWindowBounds(box: Rectangle, stripHeight: number, stripSide: StripSide): Rectangle {
  return { ...box, y: stripSide === 'above' ? box.y - stripHeight : box.y, height: box.height + stripHeight }
}
