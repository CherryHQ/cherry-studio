import { EditorSelection, Prec, type Extension, type Line, type SelectionRange } from '@codemirror/state'
import {
  type BlockInfo,
  Direction,
  EditorView,
  type Rect,
  RectangleMarker,
  getDrawSelectionConfig,
  layer
} from '@codemirror/view'

const SELECTION_CLASS = 'cm-selectionBackground'
const MERGE_GAP = 0.01

/** Screen coordinates for a text position, matching the subset of `Rect` the layer needs. */
export interface SelectionCoords {
  left: number
  right: number
  top: number
  bottom: number
}

/** A chunk of a selection that lies on one visual line. */
export interface SelectionChunk {
  from: number
  to: number
}

export interface HorizontalSpan {
  left: number
  right: number
}

export type CoordsAtPosition = (pos: number, side: -1 | 1) => SelectionCoords | null

function sameVisualLine(a: SelectionCoords, b: SelectionCoords): boolean {
  const aMid = (a.top + a.bottom) / 2
  const bMid = (b.top + b.bottom) / 2
  return Math.abs(aMid - bMid) <= Math.max(2, Math.min(a.bottom - a.top, b.bottom - b.top) / 2)
}

/**
 * Splits a character range into chunks that each sit on one visual line.
 * The result only depends on the probe, so wrapped-line boundaries are unit-testable without layout.
 */
export function splitRangeIntoVisualLines(from: number, to: number, coordsAt: CoordsAtPosition): SelectionChunk[] {
  if (from >= to) return []

  const start = coordsAt(from, 1)
  const end = coordsAt(to, -1)
  if (start && end && sameVisualLine(start, end)) return [{ from, to }]

  const chunks: SelectionChunk[] = []
  let pos = from
  while (pos < to) {
    const rowStart = coordsAt(pos, 1)
    if (!rowStart) break

    let low = pos + 1
    let high = to
    let best = pos
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const coords = coordsAt(mid, -1)
      if (coords && sameVisualLine(rowStart, coords)) {
        best = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    if (best <= pos) break
    chunks.push({ from: pos, to: best })
    pos = best
  }
  return chunks
}

/** Clips a selection range to the viewport and splits it across visible (unfolded) ranges. */
export function visibleSelectionSegments(
  from: number,
  to: number,
  visibleRanges: readonly { from: number; to: number }[],
  viewport: { from: number; to: number }
): SelectionChunk[] {
  const start = Math.max(from, viewport.from)
  const end = Math.min(to, viewport.to)
  if (start >= end) return []

  const segments: SelectionChunk[] = []
  for (const range of visibleRanges) {
    const segFrom = Math.max(start, range.from)
    const segTo = Math.min(end, range.to)
    if (segFrom < segTo) segments.push({ from: segFrom, to: segTo })
  }
  return segments
}

/** Returns the selected characters on one document line, or null for blank lines and line-break-only ranges. */
export function lineTextSelection(from: number, to: number, lineFrom: number, lineTo: number): SelectionChunk | null {
  const start = Math.max(from, lineFrom)
  const end = Math.min(to, lineTo)
  return start < end ? { from: start, to: end } : null
}

/** Horizontal bounds of a selected sub-range inside one bidi span. */
export function bidiSpanHorizontalBounds(
  from: number,
  to: number,
  direction: Direction,
  coordsAt: (pos: number, side: -1 | 1) => SelectionCoords | null
): HorizontalSpan | null {
  const start = coordsAt(from, 1)
  const end = coordsAt(to, -1)
  if (!start || !end) return null
  const left = direction === Direction.RTL ? end.left : start.left
  const right = direction === Direction.RTL ? start.right : end.right
  return right > left ? { left, right } : null
}

/** Merges touching or overlapping spans so translucent selection colors never stack on one row. */
export function mergeHorizontalSpans(spans: readonly HorizontalSpan[]): HorizontalSpan[] {
  const sorted = [...spans].filter((span) => span.right > span.left).sort((a, b) => a.left - b.left)
  const merged: HorizontalSpan[] = []
  for (const span of sorted) {
    const previous = merged[merged.length - 1]
    if (previous && span.left <= previous.right + MERGE_GAP) {
      previous.right = Math.max(previous.right, span.right)
    } else {
      merged.push({ ...span })
    }
  }
  return merged
}

function screenCoordsAt(view: EditorView, pos: number, side: -1 | 1): Rect | null {
  try {
    // CodeMirror itself passes ±2 to disambiguate block-widget boundaries.
    return (view.coordsAtPos as (pos: number, side?: number) => Rect | null)(pos, side * 2)
  } catch {
    return null
  }
}

function layerOrigin(view: EditorView): { left: number; top: number } {
  const rect = view.scrollDOM.getBoundingClientRect()
  const left = view.textDirection === Direction.LTR ? rect.left : rect.right - view.scrollDOM.clientWidth * view.scaleX
  return {
    left: left - view.scrollDOM.scrollLeft * view.scaleX,
    top: rect.top - view.scrollDOM.scrollTop * view.scaleY
  }
}

function snapToDevicePixel(value: number, dpr: number): number {
  return Math.round(value * dpr) / dpr
}

function rowVerticalBounds(
  view: EditorView,
  block: BlockInfo,
  rowStart: Rect,
  rowEnd: Rect,
  originTop: number,
  dpr: number
): { top: number; bottom: number } | null {
  const center = (rowStart.top + rowStart.bottom + rowEnd.top + rowEnd.bottom) / 4
  const blockTop = view.documentTop + block.top
  const blockHeight = block.height
  if (Array.isArray(block.type) || blockHeight <= 0 || view.defaultLineHeight <= 0) {
    const rowHeight = Math.max(rowStart.bottom - rowStart.top, view.defaultLineHeight)
    return {
      top: snapToDevicePixel(center - rowHeight / 2 - originTop, dpr),
      bottom: snapToDevicePixel(center + rowHeight / 2 - originTop, dpr)
    }
  }
  const rows = Math.max(1, Math.round(blockHeight / view.defaultLineHeight))
  const rowHeight = blockHeight / rows
  const rowIndex = Math.min(rows - 1, Math.max(0, Math.floor((center - blockTop) / rowHeight)))
  const top = blockTop + rowIndex * rowHeight
  return {
    top: snapToDevicePixel(top - originTop, dpr),
    bottom: snapToDevicePixel(top + rowHeight - originTop, dpr)
  }
}

function appendRowMarkers(
  view: EditorView,
  line: Line,
  block: BlockInfo,
  chunk: SelectionChunk,
  origin: { left: number; top: number },
  dpr: number,
  markers: RectangleMarker[]
) {
  const rowStart = screenCoordsAt(view, chunk.from, 1)
  const rowEnd = screenCoordsAt(view, chunk.to, -1)
  if (!rowStart || !rowEnd) return

  const spans: HorizontalSpan[] = []
  for (const span of view.bidiSpans(line)) {
    const from = Math.max(chunk.from, line.from + span.from)
    const to = Math.min(chunk.to, line.from + span.to)
    if (from >= to) continue
    const bounds = bidiSpanHorizontalBounds(from, to, span.dir, (pos, side) => screenCoordsAt(view, pos, side))
    if (bounds) spans.push(bounds)
  }

  const vertical = rowVerticalBounds(view, block, rowStart, rowEnd, origin.top, dpr)
  if (!vertical || vertical.bottom <= vertical.top) return

  for (const span of mergeHorizontalSpans(spans)) {
    markers.push(
      new RectangleMarker(
        SELECTION_CLASS,
        span.left - origin.left,
        vertical.top,
        span.right - span.left,
        vertical.bottom - vertical.top
      )
    )
  }
}

function appendLineChunks(
  view: EditorView,
  line: Line,
  from: number,
  to: number,
  origin: { left: number; top: number },
  dpr: number,
  markers: RectangleMarker[]
) {
  const block = view.lineBlockAt(line.from)
  for (const chunk of splitRangeIntoVisualLines(from, to, (pos, side) => screenCoordsAt(view, pos, side))) {
    appendRowMarkers(view, line, block, chunk, origin, dpr, markers)
  }
}

function appendRangeMarkers(view: EditorView, range: SelectionRange, dpr: number, markers: RectangleMarker[]) {
  if (range.empty) return
  const origin = layerOrigin(view)
  const segments = visibleSelectionSegments(range.from, range.to, view.visibleRanges, view.viewport)
  for (const segment of segments) {
    let pos = segment.from
    while (pos < segment.to) {
      const line = view.state.doc.lineAt(pos)
      const textSelection = lineTextSelection(pos, segment.to, line.from, line.to)
      if (textSelection) appendLineChunks(view, line, textSelection.from, textSelection.to, origin, dpr, markers)
      if (line.to >= segment.to) break
      const next = line.to + 1
      if (next <= pos) break
      pos = next
    }
  }
}

const selectionLayer = layer({
  above: false,
  class: 'cm-selectionLayer',
  markers(view) {
    const markers: RectangleMarker[] = []
    const dpr = window.devicePixelRatio || 1
    for (const range of view.state.selection.ranges) {
      appendRangeMarkers(view, range, dpr, markers)
    }
    return markers
  },
  update(update) {
    return update.docChanged || update.selectionSet || update.viewportChanged
  }
})

const cursorLayer = layer({
  above: true,
  class: 'cm-cursorLayer',
  markers(view) {
    const config = getDrawSelectionConfig(view.state)
    const cursors: RectangleMarker[] = []
    for (const range of view.state.selection.ranges) {
      if (!range.empty && !config.drawRangeCursor) continue
      const className =
        range === view.state.selection.main ? 'cm-cursor cm-cursor-primary' : 'cm-cursor cm-cursor-secondary'
      const cursor = range.empty ? range : EditorSelection.cursor(range.head, range.head > range.anchor ? -1 : 1)
      cursors.push(...RectangleMarker.forRange(view, className, cursor))
    }
    return cursors
  },
  update(update, dom) {
    if (update.transactions.some((tr) => tr.selection)) {
      dom.style.animationName = dom.style.animationName === 'cm-blink' ? 'cm-blink2' : 'cm-blink'
    }
    return update.docChanged || update.selectionSet
  },
  mount(dom, view) {
    dom.style.animationDuration = `${getDrawSelectionConfig(view.state).cursorBlinkRate}ms`
  }
})

// Matches CodeMirror's own hidden-native-selection theme, including its `:focus` rule for focused widgets.
const hideNativeSelection = Prec.highest(
  EditorView.theme({
    '.cm-line': {
      '& ::selection, &::selection': { backgroundColor: 'transparent !important' },
      caretColor: 'transparent !important'
    },
    '.cm-content': {
      caretColor: 'transparent !important',
      '& :focus': {
        caretColor: 'initial !important',
        '&::selection, & ::selection': { backgroundColor: 'Highlight !important' }
      }
    }
  })
)

/** Replaces `drawSelection` so selections highlight only selected characters, including wrapped and bidi text. */
export const textSelectionExtension: Extension = [cursorLayer, selectionLayer, hideNativeSelection]
