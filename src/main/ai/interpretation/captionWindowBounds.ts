import type { Rectangle } from 'electron'

import type { CaptionWindowPlacement } from '@shared/ai/interpretation'

type StripSide = CaptionWindowPlacement['stripSide']

/** Room between the captions and the edge of the work area. */
export function captionStripRoom(box: Rectangle, stripSide: StripSide, workArea: Rectangle): number {
  return stripSide === 'above' ? box.y - workArea.y : workArea.y + workArea.height - (box.y + box.height)
}

export function captionWindowBounds(box: Rectangle, stripHeight: number, stripSide: StripSide): Rectangle {
  return { ...box, y: stripSide === 'above' ? box.y - stripHeight : box.y, height: box.height + stripHeight }
}
