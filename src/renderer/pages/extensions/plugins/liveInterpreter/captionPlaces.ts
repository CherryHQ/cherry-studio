import { clamp } from 'es-toolkit'

import type { ScreenRect } from '@shared/ai/interpretation'
import { CAPTION_EDGE_MARGIN } from '@shared/utils/interpretationCaption'

const ROWS = ['top', 'middle', 'bottom'] as const
const COLUMNS = ['left', 'center', 'right'] as const
type Row = (typeof ROWS)[number]
export type Column = (typeof COLUMNS)[number]

export type CaptionSpot = `${Row}_${Column}`
/** From the top left, row by row. */
export const CAPTION_SPOTS: readonly CaptionSpot[] = ROWS.flatMap((row) =>
  COLUMNS.map((column): CaptionSpot => `${row}_${column}`)
)

/** The lines the captions are on, if any. */
export interface CaptionLines {
  readonly row?: Row
  readonly column?: Column
}

/** Near one edge, in the middle and near the other edge. */
function stopsAlong(start: number, room: number, size: number): readonly [number, number, number] {
  const free = room - size
  const margin = Math.min(CAPTION_EDGE_MARGIN, Math.floor(free / 2))
  return [start + margin, start + Math.round(free / 2), start + free - margin]
}

const stops = (box: ScreenRect, workArea: ScreenRect) => ({
  x: stopsAlong(workArea.x, workArea.width, box.width),
  y: stopsAlong(workArea.y, workArea.height, box.height)
})

/** The middle comes first, because captions as wide as the display are at every stop. */
function stopAt(position: number, along: readonly number[], reach: number): number | undefined {
  return [1, 0, 2].find((index) => Math.abs(position - along[index]) <= reach)
}

export function linesOf(box: ScreenRect, workArea: ScreenRect): CaptionLines {
  const { x, y } = stops(box, workArea)
  // Sizes in whole pixels can miss the middle by one.
  const column = stopAt(box.x, x, 1)
  const row = stopAt(box.y, y, 1)
  return { ...(row !== undefined && { row: ROWS[row] }), ...(column !== undefined && { column: COLUMNS[column] }) }
}

export function spotOf(box: ScreenRect, workArea: ScreenRect): CaptionSpot | undefined {
  const { row, column } = linesOf(box, workArea)
  return row && column && `${row}_${column}`
}

export function boxAtSpot(spot: CaptionSpot, box: ScreenRect, workArea: ScreenRect): ScreenRect {
  const { x, y } = stops(box, workArea)
  const index = CAPTION_SPOTS.indexOf(spot)
  return { ...box, x: x[index % COLUMNS.length], y: y[Math.floor(index / COLUMNS.length)] }
}

/** Keeps the captions on the display and pulls them to a stop within reach. */
export function moveBox(box: ScreenRect, workArea: ScreenRect, reach = 0): ScreenRect {
  const { x, y } = stops(box, workArea)
  const settle = (position: number, along: readonly number[], start: number, free: number) => {
    const inside = clamp(Math.round(position), start, start + free)
    const index = stopAt(inside, along, reach)
    return index === undefined ? inside : along[index]
  }
  return {
    ...box,
    x: settle(box.x, x, workArea.x, workArea.width - box.width),
    y: settle(box.y, y, workArea.y, workArea.height - box.height)
  }
}

/** Changes the width and keeps one side, or the middle, where it is. */
export function widenBox(box: ScreenRect, width: number, workArea: ScreenRect, held: Column): ScreenRect {
  if (held === 'center' && linesOf(box, workArea).column === 'center') {
    // Halves of odd widths would add up and push the captions out of the middle.
    return { ...box, width, x: stopsAlong(workArea.x, workArea.width, width)[1] }
  }
  const grown = width - box.width
  const x = box.x - { left: 0, center: Math.round(grown / 2), right: grown }[held]
  return { ...box, width, x: clamp(x, workArea.x, workArea.x + workArea.width - width) }
}
