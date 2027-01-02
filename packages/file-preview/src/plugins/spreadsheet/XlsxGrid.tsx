import { useVirtualizer, type Virtualizer } from '@tanstack/react-virtual'
import {
  type Dispatch,
  memo,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@cherrystudio/ui/lib/utils'

import { usePreviewHost } from '../../previewContext'
import {
  axisIndexAt,
  type AxisLayout,
  axisOffset,
  buildAxisLayout,
  cellAddress,
  type CellRangeRect,
  colName,
  DEFAULT_FONT_SIZE_PX,
  expandRangeToMerges,
  type MergeRangeLike,
  mergeRectPx,
  mergesInView,
  type PxRectLike,
  rangeAddress,
  type ViewportRect,
  WRAP_LINE_HEIGHT,
  wrapClampLines
} from './gridLayout'
import type { BorderEdge, CellRenderModel, CellStyle, ChartModel, SheetRenderModel } from './renderModel'

export interface SelectedCellInfo {
  /** Normalized A1 selection range ('B2' or 'B2:D8'), already grown to cover every merged range it touches. */
  range: string
  /** The same extent as `range`, in 1-based inclusive coordinates, for consumers that must walk the cells. */
  rect: CellRangeRect
  /** The selected cell, or null when the selection spans more than one logical cell. */
  cell: CellRenderModel | null
}

/** A single grid cell, 1-based. */
interface CellRef {
  row: number
  col: number
}

/** Selection corners. `anchor` is where the selection started; `active` is the end that drag/Shift moves. */
interface GridSelection {
  anchor: CellRef
  active: CellRef
}

const cornersToRect = (anchor: CellRef, active: CellRef): CellRangeRect => ({
  top: Math.min(anchor.row, active.row),
  left: Math.min(anchor.col, active.col),
  bottom: Math.max(anchor.row, active.row),
  right: Math.max(anchor.col, active.col)
})

/** Rect equality by value: hover and selection are compared by their four coordinates, never by object identity. */
const sameRect = (a: CellRangeRect | null, b: CellRangeRect | null): boolean =>
  a === b ||
  (a !== null && b !== null && a.top === b.top && a.left === b.left && a.bottom === b.bottom && a.right === b.right)

/** A selection is one logical cell when it is 1x1, or when it is exactly the merged range holding its anchor. */
const isSingleLogicalCell = (rect: CellRangeRect, anchorMerge: MergeRangeLike | undefined): boolean => {
  if (rect.top === rect.bottom && rect.left === rect.right) return true
  return (
    anchorMerge !== undefined &&
    rect.top === anchorMerge.top &&
    rect.left === anchorMerge.left &&
    rect.bottom === anchorMerge.bottom &&
    rect.right === anchorMerge.right
  )
}

export interface XlsxGridProps {
  sheet: SheetRenderModel
  styles: CellStyle[]
  /** imageId -> object URL. The panel owns creation and revocation. */
  imageUrls: Record<number, string>
  /** 1 = 100%. Layout and font sizes stay at zoom=1; the content layer is scaled with CSS transform. */
  zoom: number
  /** Fires once per committed selection (pointer release, click, key up), never during a drag. */
  onSelectCell?: (info: SelectedCellInfo | null) => void
  /**
   * Region-pick mode switch. Switching it on clears the current selection so a pick starts from nothing, and
   * while it stays on the cell (or merged range) under the pointer is highlighted. Switching it off keeps the
   * pick and only drops the hover highlight. Picks themselves commit through `onSelectCell` exactly as they
   * do with it off.
   */
  pickerActive?: boolean
  /** Chart rendering hook. Returns a cleanup function; the panel passes in a ChartRenderer implementation. */
  renderChart?: (chart: ChartModel, container: HTMLElement) => () => void
}

/** Baseline row/column header sizes in px at zoom=1. */
const ROW_HEADER_WIDTH_PX = 44
const COL_HEADER_HEIGHT_PX = 22
/** Extra items rendered outside the virtualized viewport. */
const OVERSCAN = 6
/** Blank rows/columns beyond the used range. Fill the viewport first, then leave a small scrollable blank area. */
const EXTRA_ROWS = 20
const EXTRA_COLS = 5
/** Default grid line when no cell border is set. Follows the DESIGN.md border token. */
const DEFAULT_GRID_LINE = '0.5px solid var(--border)'
/** Maximum selected-cell overlay content width in px at zoom=1. Wider content wraps at this width. */
const SELECTED_OVERLAY_MAX_WIDTH_PX = 480

/** Default cell alignment when CellStyle.hAlign is unset: numbers right, booleans/errors center, others left. */
const defaultHAlign = (cell: CellRenderModel): 'left' | 'center' | 'right' => {
  if (typeof cell.raw === 'number') return 'right'
  if (typeof cell.raw === 'boolean') return 'center'
  return 'left'
}

const BORDER_STYLE_CSS: Record<BorderEdge['style'], string> = {
  thin: 'solid',
  medium: 'solid',
  thick: 'solid',
  dashed: 'dashed',
  dotted: 'dotted',
  hair: 'dotted',
  double: 'double'
}
const BORDER_WIDTH_PX: Record<BorderEdge['style'], number> = {
  thin: 1,
  hair: 1,
  dashed: 1,
  dotted: 1,
  medium: 1.5,
  thick: 2,
  double: 3
}

const borderEdgeToCss = (edge: BorderEdge | undefined): string | undefined =>
  edge ? `${BORDER_WIDTH_PX[edge.style]}px ${BORDER_STYLE_CSS[edge.style]} ${edge.color}` : undefined

const H_ALIGN_TO_JUSTIFY: Record<NonNullable<CellStyle['hAlign']>, React.CSSProperties['justifyContent']> = {
  left: 'flex-start',
  center: 'center',
  right: 'flex-end',
  justify: 'stretch'
}
const V_ALIGN_TO_ITEMS: Record<NonNullable<CellStyle['vAlign']>, React.CSSProperties['alignItems']> = {
  top: 'flex-start',
  middle: 'center',
  bottom: 'flex-end'
}

/** CellStyle -> inline style in the zoom=1 coordinate space. Positioning and sizing are added by callers. */
const cellStyleToCss = (style: CellStyle | undefined): React.CSSProperties => {
  const css: React.CSSProperties = { fontSize: style?.fontSizePx ?? DEFAULT_FONT_SIZE_PX }
  if (!style) return css
  if (style.fontFamily) css.fontFamily = style.fontFamily
  if (style.bold) css.fontWeight = 'bold'
  if (style.italic) css.fontStyle = 'italic'
  if (style.underline && style.strike) css.textDecoration = 'underline line-through'
  else if (style.underline) css.textDecoration = 'underline'
  else if (style.strike) css.textDecoration = 'line-through'
  if (style.color) css.color = style.color
  if (style.bg) css.backgroundColor = style.bg
  if (style.hAlign) css.justifyContent = H_ALIGN_TO_JUSTIFY[style.hAlign]
  if (style.vAlign) css.alignItems = V_ALIGN_TO_ITEMS[style.vAlign]
  if (style.wrap) {
    css.whiteSpace = 'normal'
    css.wordBreak = 'break-word'
  }
  if (style.indent) css.paddingLeft = style.indent * 8
  const borderRight = borderEdgeToCss(style.borderRight)
  const borderBottom = borderEdgeToCss(style.borderBottom)
  const borderTop = borderEdgeToCss(style.borderTop)
  const borderLeft = borderEdgeToCss(style.borderLeft)
  if (borderRight) css.borderRight = borderRight
  if (borderBottom) css.borderBottom = borderBottom
  if (borderTop) css.borderTop = borderTop
  if (borderLeft) css.borderLeft = borderLeft
  return css
}

interface CellViewProps {
  cell: CellRenderModel | undefined
  style: CellStyle | undefined
  /** Covered merge placeholders must not paint default grid lines beneath the transparent merged-cell layer. */
  covered?: boolean
  /** Draw top/left grid lines for the first row/column to avoid doubled borders between adjacent cells. */
  isFirstRow: boolean
  isFirstCol: boolean
  /** Position and size in zoom=1 px. Primitive props let memo skip rerenders when the box is unchanged. */
  top: number
  left: number
  width: number
  height: number
}

/** Inline style for the cell text span: hyperlink coloring and whole-line clipping for wrapped cells. */
const cellTextStyle = (cell: CellRenderModel, clampLines: number | undefined): React.CSSProperties | undefined => {
  if (!cell.hyperlink && !clampLines) return undefined
  return {
    ...(cell.hyperlink ? { color: 'var(--primary)', textDecoration: 'underline' } : undefined),
    ...(clampLines
      ? {
          display: '-webkit-box',
          WebkitBoxOrient: 'vertical' as const,
          WebkitLineClamp: clampLines,
          overflow: 'hidden',
          lineHeight: WRAP_LINE_HEIGHT
        }
      : undefined)
  }
}

/** Shared renderer for regular and merged cells. Covered non-master cells pass cell=undefined and keep only background. */
const CellView = memo(function CellView({
  cell,
  style,
  covered = false,
  isFirstRow,
  isFirstCol,
  top,
  left,
  width,
  height
}: CellViewProps) {
  const css = cellStyleToCss(style)
  const hAlign = style?.hAlign ?? (cell ? defaultHAlign(cell) : 'left')
  // Wrapped cells show only complete lines that fit in the row height. The overlay shows the full content when selected.
  const clampLines = style?.wrap ? wrapClampLines(height, css.fontSize as number) : undefined

  const finalCss: React.CSSProperties = {
    position: 'absolute',
    top,
    left,
    width,
    height,
    ...css,
    display: 'flex',
    justifyContent: css.justifyContent ?? H_ALIGN_TO_JUSTIFY[hAlign],
    overflow: 'hidden',
    whiteSpace: css.whiteSpace ?? 'nowrap',
    boxSizing: 'border-box',
    borderRight: covered ? undefined : (css.borderRight ?? DEFAULT_GRID_LINE),
    borderBottom: covered ? undefined : (css.borderBottom ?? DEFAULT_GRID_LINE),
    borderTop: covered ? undefined : isFirstRow ? (css.borderTop ?? DEFAULT_GRID_LINE) : css.borderTop,
    borderLeft: covered ? undefined : isFirstCol ? (css.borderLeft ?? DEFAULT_GRID_LINE) : css.borderLeft
  }

  return (
    <div className="absolute px-1 text-sm text-foreground" style={finalCss}>
      {cell && (
        <span
          className={cn(cell.formulaState === 'unevaluated' && 'text-muted-foreground italic')}
          style={cellTextStyle(cell, clampLines)}>
          {cell.text}
        </span>
      )}
    </div>
  )
})

interface SelectedCellOverlayProps {
  cell: CellRenderModel | undefined
  style: CellStyle | undefined
  /** Pixel rect for the selected cell or merged range in zoom=1 coordinates, relative to the grid origin. */
  rect: PxRectLike
}

/**
 * Selected-cell overlay. It renders full clipped content over the original cell without changing grid layout.
 */
const SelectedCellOverlay = ({ cell, style, rect }: SelectedCellOverlayProps) => {
  const css = cellStyleToCss(style)
  const hAlign = style?.hAlign ?? (cell ? defaultHAlign(cell) : 'left')

  const finalCss: React.CSSProperties = {
    ...css,
    position: 'absolute',
    top: rect.y,
    left: rect.x,
    minWidth: rect.width,
    minHeight: rect.height,
    maxWidth: SELECTED_OVERLAY_MAX_WIDTH_PX,
    width: 'max-content',
    display: 'flex',
    justifyContent: css.justifyContent ?? H_ALIGN_TO_JUSTIFY[hAlign],
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    lineHeight: WRAP_LINE_HEIGHT,
    boxSizing: 'border-box',
    backgroundColor: css.backgroundColor ?? 'var(--background)'
  }

  return (
    <div
      data-testid="xlsx-grid-selected-overlay"
      className="z-10 px-1 text-sm text-foreground shadow-md outline outline-primary"
      style={finalCss}>
      {cell && (
        <span
          className={cn(cell.formulaState === 'unevaluated' && 'text-muted-foreground italic')}
          style={cellTextStyle(cell, undefined)}>
          {cell.text}
        </span>
      )}
    </div>
  )
}

interface UnsupportedChartPlaceholderProps {
  chart: ChartModel
}

/** Placeholder for unsupported charts: dashed border, centered label, and raw type name. */
const UnsupportedChartPlaceholder = ({ chart }: UnsupportedChartPlaceholderProps) => {
  const { t } = useTranslation()
  return (
    <div className="text-muted-foreground flex h-full w-full flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border text-center text-xs">
      <span>{t('xlsx_preview.chart_unsupported')}</span>
      {chart.rawTypeName && <span>{chart.rawTypeName}</span>}
    </div>
  )
}

interface ChartHostProps {
  chart: ChartModel
  renderChart: (chart: ChartModel, container: HTMLElement) => () => void
}

/** Chart mount host. The ref callback owns the disposer returned by renderChart and calls it on unmount/replacement. */
const ChartHost = ({ chart, renderChart }: ChartHostProps) => {
  const { t } = useTranslation()
  const disposeRef = useRef<(() => void) | null>(null)
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      disposeRef.current?.()
      disposeRef.current = node ? renderChart(chart, node) : null
    },
    [chart, renderChart]
  )

  return <div ref={setRef} className="h-full w-full" role="img" aria-label={chart.title || t('xlsx_preview.chart')} />
}

/** True for a pointer target inside the floating layer (chart or image), which owns its own pointer interactions. */
const isFloatingObject = (target: EventTarget | null) =>
  target instanceof Element && target.closest('[data-xlsx-floating]') !== null

function readViewport(el: HTMLDivElement): ViewportRect {
  return {
    top: el.scrollTop,
    left: el.scrollLeft,
    bottom: el.scrollTop + el.clientHeight,
    right: el.scrollLeft + el.clientWidth
  }
}

function getCellAt(sheet: SheetRenderModel, row: number, col: number): CellRenderModel | undefined {
  return sheet.cells[`${row}:${col}`]
}

function getCellStyle(styles: CellStyle[], cell: CellRenderModel | undefined): CellStyle | undefined {
  return cell?.styleId !== undefined ? styles[cell.styleId] : undefined
}

/** Returns the merged range containing (row, col), if any. */
function findMergeAt(
  merges: SheetRenderModel['merges'],
  visibleMergeByCell: ReadonlyMap<number, SheetRenderModel['merges'][number]>,
  mergeKeyStride: number,
  row: number,
  col: number
) {
  const visible = visibleMergeByCell.get(row * mergeKeyStride + col)
  if (visible) return visible
  // Non-render interactions may target a cell just outside the current virtual window. This path runs only on
  // keyboard/selection events, not per rendered cell, and merge parsing is capped upstream.
  return merges.find((merge) => row >= merge.top && row <= merge.bottom && col >= merge.left && col <= merge.right)
}

interface XlsxGridActionDeps {
  colLayout: AxisLayout
  colVirtualizer: Virtualizer<HTMLDivElement, Element>
  dragRef: RefObject<{ pointerId: number; selection: GridSelection } | null>
  lastPointerRef: RefObject<{ x: number; y: number } | null>
  mergeKeyStride: number
  onSelectCell?: (info: SelectedCellInfo | null) => void
  pendingKeyCommitRef: RefObject<boolean>
  pickerActive?: boolean
  rowLayout: AxisLayout
  rowVirtualizer: Virtualizer<HTMLDivElement, Element>
  scaledHeaderHeight: number
  scaledHeaderWidth: number
  scrollElRef: RefObject<HTMLDivElement | null>
  selected: GridSelection | null
  selectionRef: RefObject<GridSelection | null>
  setHoverRect: Dispatch<SetStateAction<CellRangeRect | null>>
  setSelected: Dispatch<SetStateAction<GridSelection | null>>
  setViewport: Dispatch<SetStateAction<ViewportRect>>
  sheet: SheetRenderModel
  suppressClickRef: RefObject<boolean>
  touchTapRef: RefObject<number | null>
  visibleMergeByCell: ReadonlyMap<number, SheetRenderModel['merges'][number]>
  zoom: number
}

function createXlsxGridActions(depsRef: { current: XlsxGridActionDeps }) {
  const findMerge = (row: number, col: number) => {
    const { mergeKeyStride, sheet, visibleMergeByCell } = depsRef.current
    return findMergeAt(sheet.merges, visibleMergeByCell, mergeKeyStride, row, col)
  }

  const scrollElCallback = (node: HTMLDivElement | null) => {
    const { scrollElRef, setViewport } = depsRef.current
    scrollElRef.current = node
    if (node) setViewport(readViewport(node))
  }

  const applySelection = (next: GridSelection | null) => {
    const { selectionRef, setSelected } = depsRef.current
    selectionRef.current = next
    setSelected(next)
  }

  const commitSelection = (selection: GridSelection | null) => {
    const { onSelectCell, sheet } = depsRef.current
    if (!selection) {
      onSelectCell?.(null)
      return
    }
    const rect = expandRangeToMerges(cornersToRect(selection.anchor, selection.active), sheet.merges)
    const anchorMerge = findMerge(selection.anchor.row, selection.anchor.col)
    // rect.top/left is the master of a merged selection, so a single logical cell always reads from that corner.
    const single = isSingleLogicalCell(rect, anchorMerge)
    onSelectCell?.({
      // A selection covering exactly one merged range addresses its master, the way Excel's name box does.
      range: single ? cellAddress(rect.top, rect.left) : rangeAddress(rect),
      rect,
      cell: single ? (getCellAt(sheet, rect.top, rect.left) ?? null) : null
    })
  }

  const selectCell = (row: number, col: number) => {
    const merge = findMerge(row, col)
    const cell: CellRef = { row: merge?.top ?? row, col: merge?.left ?? col }
    const next: GridSelection = { anchor: cell, active: cell }
    applySelection(next)
    commitSelection(next)
  }

  const clearSelection = () => {
    const { dragRef, pendingKeyCommitRef } = depsRef.current
    // Abandon any in-flight drag too: pointerup commits `drag.selection` unconditionally, so the release
    // would re-commit the range the user just cancelled.
    dragRef.current = null
    pendingKeyCommitRef.current = false
    applySelection(null)
    commitSelection(null)
  }

  // Keyboard navigation may target an unmounted virtualized cell, so scroll to it after moving.
  const moveSelection = (dRow: number, dCol: number) => {
    const { colVirtualizer, rowVirtualizer, selected, sheet } = depsRef.current
    // With no current selection, the first arrow key lands on A1 instead of advancing from A1.
    if (!selected) {
      selectCell(1, 1)
      rowVirtualizer.scrollToIndex(0)
      colVirtualizer.scrollToIndex(0)
      return
    }
    // When starting from a merged range, jump past the whole range in the travel direction to avoid looping on master.
    const from = selected.active
    const merge = findMerge(from.row, from.col)
    let nextRow = from.row
    let nextCol = from.col
    if (dRow > 0) nextRow = (merge?.bottom ?? from.row) + 1
    else if (dRow < 0) nextRow = from.row - 1
    if (dCol > 0) nextCol = (merge?.right ?? from.col) + 1
    else if (dCol < 0) nextCol = from.col - 1
    nextRow = Math.min(Math.max(nextRow, 1), sheet.rowCount)
    nextCol = Math.min(Math.max(nextCol, 1), sheet.colCount)
    selectCell(nextRow, nextCol)
    rowVirtualizer.scrollToIndex(nextRow - 1)
    colVirtualizer.scrollToIndex(nextCol - 1)
  }

  // Shift+Arrow walks the active corner one cell at a time. Unlike moveSelection it must not jump over a merged
  // range: merge jumping is navigation semantics, and reusing it here would overshoot the range by a whole merge.
  const extendSelection = (dRow: number, dCol: number) => {
    const { colVirtualizer, pendingKeyCommitRef, rowVirtualizer, selectionRef, sheet } = depsRef.current
    const current = selectionRef.current
    if (!current) {
      selectCell(1, 1)
      rowVirtualizer.scrollToIndex(0)
      colVirtualizer.scrollToIndex(0)
      return
    }
    const active: CellRef = {
      row: Math.min(Math.max(current.active.row + dRow, 1), sheet.rowCount),
      col: Math.min(Math.max(current.active.col + dCol, 1), sheet.colCount)
    }
    applySelection({ anchor: current.anchor, active })
    pendingKeyCommitRef.current = true
    rowVirtualizer.scrollToIndex(active.row - 1)
    colVirtualizer.scrollToIndex(active.col - 1)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const { colVirtualizer, rowVirtualizer, selected } = depsRef.current
    const step = e.shiftKey ? extendSelection : moveSelection
    switch (e.key) {
      case 'Escape':
        clearSelection()
        return
      case 'ArrowUp':
        e.preventDefault()
        step(-1, 0)
        return
      case 'ArrowDown':
        e.preventDefault()
        step(1, 0)
        return
      case 'ArrowLeft':
        e.preventDefault()
        step(0, -1)
        return
      case 'ArrowRight':
        e.preventDefault()
        step(0, 1)
        return
      case 'Enter':
      case ' ': {
        e.preventDefault()
        const target = selected?.active ?? { row: 1, col: 1 }
        selectCell(target.row, target.col)
        rowVirtualizer.scrollToIndex(target.row - 1)
        colVirtualizer.scrollToIndex(target.col - 1)
        return
      }
    }
  }

  // Held Shift+Arrow repeats keydown; committing on release keeps the parent off the per-repeat render path.
  // Also runs on blur, where the keyup never arrives and would strand the parent on the pre-extend selection.
  const commitPendingKeySelection = () => {
    const { pendingKeyCommitRef, selectionRef } = depsRef.current
    if (!pendingKeyCommitRef.current) return
    pendingKeyCommitRef.current = false
    commitSelection(selectionRef.current)
  }

  /** Pointer position -> 1-based cell, plus whether the pointer is over the sticky row/column headers. */
  const cellAtPointer = (clientX: number, clientY: number): { row: number; col: number; inHeader: boolean } | null => {
    const { colLayout, rowLayout, scaledHeaderHeight, scaledHeaderWidth, scrollElRef, zoom } = depsRef.current
    const el = scrollElRef.current
    if (!el) return null
    const bounds = el.getBoundingClientRect()
    const offsetX = clientX - bounds.left
    const offsetY = clientY - bounds.top
    // Scroll coordinates -> zoom=1 content coordinates, the space both axis layouts are built in.
    const x = (offsetX + el.scrollLeft - scaledHeaderWidth) / zoom
    const y = (offsetY + el.scrollTop - scaledHeaderHeight) / zoom
    return {
      row: axisIndexAt(rowLayout, y) + 1,
      col: axisIndexAt(colLayout, x) + 1,
      inHeader: offsetX < scaledHeaderWidth || offsetY < scaledHeaderHeight
    }
  }

  const selectionAtPointer = (clientX: number, clientY: number, extend: boolean): GridSelection | null => {
    const { selectionRef, sheet } = depsRef.current
    const target = cellAtPointer(clientX, clientY)
    if (!target || target.inHeader || target.row > sheet.rowCount || target.col > sheet.colCount) return null
    // Address a merged range by its master, the way selectCell does: the stored corner is where later
    // Shift+Arrow steps start from, and stepping off a follower walks back into the same merge.
    const merge = findMerge(target.row, target.col)
    const cell: CellRef = { row: merge?.top ?? target.row, col: merge?.left ?? target.col }
    const current = selectionRef.current
    // Shift+Click is the v1 way to select a range whose corners sit in different viewports.
    return extend && current !== null ? { anchor: current.anchor, active: cell } : { anchor: cell, active: cell }
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const { dragRef, pickerActive, setHoverRect, suppressClickRef, touchTapRef } = depsRef.current
    // A drag released outside the window never gets its trailing click, so clear the flag when the next one starts.
    suppressClickRef.current = false
    // Charts and images sit above the grid and handle their own presses; capturing the pointer here would
    // swallow the click ECharts needs for its legend and tooltip.
    if (isFloatingObject(e.target)) return
    if (e.button !== 0) return
    // A touch press may turn into a scroll, so it selects on release as a tap instead of starting a drag.
    if (e.pointerType === 'touch') {
      touchTapRef.current = e.pointerId
      return
    }
    // The selection visuals own the screen from here, so the hover highlight steps aside.
    if (pickerActive) setHoverRect(null)
    const next = selectionAtPointer(e.clientX, e.clientY, e.shiftKey)
    if (!next) return
    applySelection(next)
    dragRef.current = { pointerId: e.pointerId, selection: next }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }

  // pointermove fires at display refresh rate, so an unchanged hover keeps the current rect and never reaches render.
  const updateHoverRect = (next: CellRangeRect | null) => {
    depsRef.current.setHoverRect((current) => (sameRect(current, next) ? current : next))
  }

  // cellAtPointer reads scrollTop/scrollLeft live, so the same client point resolves exactly after a scroll too.
  const resolveHover = (clientX: number, clientY: number) => {
    const { sheet } = depsRef.current
    const hovered = cellAtPointer(clientX, clientY)
    if (!hovered || hovered.inHeader || hovered.row > sheet.rowCount || hovered.col > sheet.colCount) {
      updateHoverRect(null)
      return
    }
    // A merged range highlights as the one unit a click on it would pick.
    const hoveredMerge = findMerge(hovered.row, hovered.col)
    updateHoverRect(hoveredMerge ?? { top: hovered.row, left: hovered.col, bottom: hovered.row, right: hovered.col })
  }

  // A scroll slides a different cell under a stationary pointer, which emits no pointermove of its own, so the
  // highlight is recomputed here from the last position instead of being left on the cell that used to be there.
  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const { dragRef, lastPointerRef, pickerActive, setViewport } = depsRef.current
    setViewport(readViewport(e.currentTarget))
    const last = lastPointerRef.current
    if (!pickerActive || dragRef.current || !last) return
    resolveHover(last.x, last.y)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const { dragRef, lastPointerRef, pickerActive, sheet } = depsRef.current
    const drag = dragRef.current
    if (!drag) {
      // No drag in flight: while picking, the highlight follows the pointer. With the picker off the grid has
      // no hover visual at all, so a plain move stays the no-op it has always been.
      if (!pickerActive) return
      if (isFloatingObject(e.target)) {
        // A chart or image is not a pickable cell, so entering one ends the hover and forgets the position.
        lastPointerRef.current = null
        updateHoverRect(null)
        return
      }
      lastPointerRef.current = { x: e.clientX, y: e.clientY }
      resolveHover(e.clientX, e.clientY)
      return
    }
    if (drag.pointerId !== e.pointerId) return
    const target = cellAtPointer(e.clientX, e.clientY)
    if (!target) return
    // Dragging back over the sticky headers gives a negative content offset. Clamp to at least 1 so the
    // drag stops at the edge instead of pulling the selection onto a hidden leading row or column.
    const clamped: CellRef = {
      row: Math.min(Math.max(target.row, 1), sheet.rowCount),
      col: Math.min(Math.max(target.col, 1), sheet.colCount)
    }
    // Address the merge by its master here too, for the reason pointerdown gives: pointerdown normalizes,
    // then the first pointermove — a millimetre of hand tremor — writes the raw coordinate straight back.
    const merge = findMerge(clamped.row, clamped.col)
    const active: CellRef = { row: merge?.top ?? clamped.row, col: merge?.left ?? clamped.col }
    if (active.row === drag.selection.active.row && active.col === drag.selection.active.col) return
    const next: GridSelection = { anchor: drag.selection.anchor, active }
    dragRef.current = { pointerId: drag.pointerId, selection: next }
    applySelection(next)
  }

  // Every pointer termination commits what the grid already shows: pointerdown moves the visual selection
  // without committing, and the trailing click cannot be relied on — the grid captured the pointer.
  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const { dragRef, suppressClickRef, touchTapRef } = depsRef.current
    if (touchTapRef.current === e.pointerId) {
      touchTapRef.current = null
      const tapped = selectionAtPointer(e.clientX, e.clientY, false)
      if (!tapped) return
      applySelection(tapped)
      suppressClickRef.current = true
      commitSelection(tapped)
      return
    }
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    e.currentTarget.releasePointerCapture?.(e.pointerId)
    suppressClickRef.current = true
    commitSelection(drag.selection)
  }

  // A cancelled pointer (lost capture, gesture taken over by the OS) still leaves the extended selection on
  // screen, so it commits like a release rather than abandoning the parent on the pre-drag selection.
  const handlePointerCancel = () => {
    const { dragRef, touchTapRef } = depsRef.current
    touchTapRef.current = null
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    commitSelection(drag.selection)
  }

  // The pointer left the grid, so there is no cell under it to highlight any more.
  const handlePointerLeave = () => {
    const { lastPointerRef, pickerActive, setHoverRect } = depsRef.current
    lastPointerRef.current = null
    if (pickerActive) setHoverRect(null)
  }

  const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    const { suppressClickRef } = depsRef.current
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    e.stopPropagation()
  }

  return {
    clearSelection,
    commitPendingKeySelection,
    handleClickCapture,
    handleKeyDown,
    handlePointerCancel,
    handlePointerDown,
    handlePointerLeave,
    handlePointerMove,
    handlePointerUp,
    handleScroll,
    scrollElCallback,
    selectCell
  }
}

const XlsxGrid = ({ sheet, styles, imageUrls, zoom, onSelectCell, pickerActive, renderChart }: XlsxGridProps) => {
  const { options } = usePreviewHost()
  const scrollElRef = useRef<HTMLDivElement>(null)
  const [selected, setSelected] = useState<GridSelection | null>(null)
  /** Cell or merged range under the pointer while picking. Null whenever the picker is off. */
  const [hoverRect, setHoverRect] = useState<CellRangeRect | null>(null)
  // Pointer and key handlers extend the live selection, so they read it from a ref instead of the render snapshot.
  const selectionRef = useRef<GridSelection | null>(null)
  const dragRef = useRef<{ pointerId: number; selection: GridSelection } | null>(null)
  const touchTapRef = useRef<number | null>(null)
  /** Last pointer client position while picking, so a scroll can re-resolve the hover with the pointer standing still. */
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const suppressClickRef = useRef(false)
  const pendingKeyCommitRef = useRef(false)
  const [viewport, setViewport] = useState<ViewportRect>({ top: 0, left: 0, bottom: 0, right: 0 })

  // Visual padding fills the viewport and leaves a small blank scroll area. It is decorative: ARIA and keyboard
  // navigation stay within the parsed used range reported by sheet.rowCount/sheet.colCount.
  const viewportHeight = viewport.bottom - viewport.top
  const viewportWidth = viewport.right - viewport.left
  const renderedRowCount =
    Math.max(sheet.rowCount, Math.ceil(viewportHeight / (sheet.defaultRowHeightPx * zoom))) + EXTRA_ROWS
  const renderedColCount =
    Math.max(sheet.colCount, Math.ceil(viewportWidth / (sheet.defaultColWidthPx * zoom))) + EXTRA_COLS

  // Layout always uses zoom=1; scaling is applied to the whole content layer so elements do not reflow.
  const rowLayout: AxisLayout = useMemo(
    () => buildAxisLayout(renderedRowCount, sheet.defaultRowHeightPx, sheet.rowHeightsPx, 1),
    [renderedRowCount, sheet.defaultRowHeightPx, sheet.rowHeightsPx]
  )
  const colLayout: AxisLayout = useMemo(
    () => buildAxisLayout(renderedColCount, sheet.defaultColWidthPx, sheet.colWidthsPx, 1),
    [renderedColCount, sheet.defaultColWidthPx, sheet.colWidthsPx]
  )

  // Header sizes in the scroll coordinate space. Everything inside the transformed layer uses zoom=1 coordinates.
  const scaledHeaderWidth = ROW_HEADER_WIDTH_PX * zoom
  const scaledHeaderHeight = COL_HEADER_HEIGHT_PX * zoom
  const zoomTransform: React.CSSProperties = { transform: `scale(${zoom})`, transformOrigin: 'top left' }

  const rowVirtualizer = useVirtualizer({
    count: renderedRowCount,
    getScrollElement: () => scrollElRef.current,
    // Virtualization works in scroll coordinates, with sizes multiplied by zoom. Render coordinates come from layouts.
    estimateSize: (index) => rowLayout.sizes[index] * zoom,
    overscan: OVERSCAN
  })
  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: renderedColCount,
    getScrollElement: () => scrollElRef.current,
    estimateSize: (index) => colLayout.sizes[index] * zoom,
    overscan: OVERSCAN
  })
  // Updating estimateSize alone does not invalidate cached measurements. Keep the
  // mounted viewport, but refresh each axis before painting changed dimensions.
  useLayoutEffect(() => {
    rowVirtualizer.measure()
  }, [rowVirtualizer, rowLayout, zoom])
  useLayoutEffect(() => {
    colVirtualizer.measure()
  }, [colVirtualizer, colLayout, zoom])
  const virtualRows = rowVirtualizer.getVirtualItems()
  const virtualCols = colVirtualizer.getVirtualItems()

  // Panel resizes do not emit scroll events, so ResizeObserver remeasures the viewport.
  useEffect(() => {
    const el = scrollElRef.current
    if (!el) return
    const observer = new ResizeObserver(() => setViewport(readViewport(el)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Merge visibility is computed at zoom=1 by converting the scroll viewport back to content coordinates.
  const contentViewport = useMemo<ViewportRect>(
    () => ({
      top: viewport.top / zoom,
      left: viewport.left / zoom,
      bottom: viewport.bottom / zoom,
      right: viewport.right / zoom
    }),
    [viewport, zoom]
  )
  const mergesVisible = useMemo(
    () => mergesInView(sheet.merges, contentViewport, rowLayout, colLayout),
    [sheet.merges, contentViewport, rowLayout, colLayout]
  )

  // Index only the virtualized viewport intersection. Expanding every merge across the full sheet could itself be
  // unbounded, while this map stays O(visible cells) and makes the render loop's lookup O(1).
  const mergeKeyStride = renderedColCount + 1
  const visibleMergeByCell = useMemo(() => {
    const index = new Map<number, SheetRenderModel['merges'][number]>()
    const firstRow = (virtualRows[0]?.index ?? 0) + 1
    const lastRow = (virtualRows[virtualRows.length - 1]?.index ?? -1) + 1
    const firstCol = (virtualCols[0]?.index ?? 0) + 1
    const lastCol = (virtualCols[virtualCols.length - 1]?.index ?? -1) + 1
    if (lastRow < firstRow || lastCol < firstCol) return index

    for (const { merge } of mergesVisible) {
      const top = Math.max(merge.top, firstRow)
      const bottom = Math.min(merge.bottom, lastRow)
      const left = Math.max(merge.left, firstCol)
      const right = Math.min(merge.right, lastCol)
      for (let row = top; row <= bottom; row++) {
        const rowKey = row * mergeKeyStride
        for (let col = left; col <= right; col++) {
          index.set(rowKey + col, merge)
        }
      }
    }
    return index
  }, [mergeKeyStride, mergesVisible, virtualCols, virtualRows])

  const [depsRef] = useState<{ current: XlsxGridActionDeps }>(() => ({
    current: {
      colLayout,
      colVirtualizer,
      dragRef,
      lastPointerRef,
      mergeKeyStride,
      onSelectCell,
      pendingKeyCommitRef,
      pickerActive,
      rowLayout,
      rowVirtualizer,
      scaledHeaderHeight,
      scaledHeaderWidth,
      scrollElRef,
      selected,
      selectionRef,
      setHoverRect,
      setSelected,
      setViewport,
      sheet,
      suppressClickRef,
      touchTapRef,
      visibleMergeByCell,
      zoom
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      colLayout,
      colVirtualizer,
      dragRef,
      lastPointerRef,
      mergeKeyStride,
      onSelectCell,
      pendingKeyCommitRef,
      pickerActive,
      rowLayout,
      rowVirtualizer,
      scaledHeaderHeight,
      scaledHeaderWidth,
      scrollElRef,
      selected,
      selectionRef,
      setHoverRect,
      setSelected,
      setViewport,
      sheet,
      suppressClickRef,
      touchTapRef,
      visibleMergeByCell,
      zoom
    }
  }, [
    depsRef,
    colLayout,
    colVirtualizer,
    mergeKeyStride,
    onSelectCell,
    pickerActive,
    rowLayout,
    rowVirtualizer,
    scaledHeaderHeight,
    scaledHeaderWidth,
    selected,
    sheet,
    visibleMergeByCell,
    zoom
  ])
  const [actions] = useState(() => createXlsxGridActions(depsRef))
  const {
    clearSelection,
    commitPendingKeySelection,
    handleClickCapture,
    handleKeyDown,
    handlePointerCancel,
    handlePointerDown,
    handlePointerLeave,
    handlePointerMove,
    handlePointerUp,
    handleScroll,
    scrollElCallback,
    selectCell
  } = actions

  // Only the off -> on edge clears when pickerActive turns on or the sheet changes.
  const pickerWasActiveRef = useRef(false)
  const previousSheetRef = useRef(sheet)
  useEffect(() => {
    if (previousSheetRef.current === sheet) return
    previousSheetRef.current = sheet
    clearSelection()
  }, [sheet, clearSelection])
  useEffect(() => {
    const isActive = Boolean(pickerActive)
    if (pickerWasActiveRef.current === isActive) return
    pickerWasActiveRef.current = isActive
    if (isActive) clearSelection()
    else {
      lastPointerRef.current = null
      setHoverRect(null)
    }
  }, [pickerActive, clearSelection])

  // Selection extent, grown so it never cuts a merged range in half.
  const selectionRect = useMemo(
    () => (selected ? expandRangeToMerges(cornersToRect(selected.anchor, selected.active), sheet.merges) : null),
    [selected, sheet.merges]
  )
  const anchorMerge = selected
    ? findMergeAt(sheet.merges, visibleMergeByCell, mergeKeyStride, selected.anchor.row, selected.anchor.col)
    : undefined
  const isSingleCellSelection = selectionRect !== null && isSingleLogicalCell(selectionRect, anchorMerge)
  const selectionRectPx = useMemo(
    () => (selectionRect ? mergeRectPx(selectionRect, rowLayout, colLayout) : null),
    [selectionRect, rowLayout, colLayout]
  )

  const hoverRectPx = useMemo(
    () => (hoverRect ? mergeRectPx(hoverRect, rowLayout, colLayout) : null),
    [hoverRect, rowLayout, colLayout]
  )
  // The picked unit keeps its own outline, so containment — not equality — is the guard: a single cell inside
  // a picked A2:B2 must stay hover-free too, the way the block producers' `:not([data-*-picked])` rules do.
  const hoverInsidePick = Boolean(
    hoverRect &&
    selectionRect &&
    hoverRect.top >= selectionRect.top &&
    hoverRect.bottom <= selectionRect.bottom &&
    hoverRect.left >= selectionRect.left &&
    hoverRect.right <= selectionRect.right
  )

  const opaqueHeaders = options?.xlsx?.opaqueHeaders === true
  const headerBackground = opaqueHeaders
    ? {
        backgroundColor: 'rgb(from var(--background) r g b / 1)',
        backgroundImage: 'linear-gradient(var(--muted), var(--muted))'
      }
    : undefined

  const totalWidth = colLayout.totalSize * zoom + scaledHeaderWidth
  const totalHeight = rowLayout.totalSize * zoom + scaledHeaderHeight

  return (
    <div
      ref={scrollElCallback}
      data-testid="xlsx-grid-scroll"
      data-picker={pickerActive ? 'true' : undefined}
      className={cn('relative h-full w-full overflow-auto bg-background', pickerActive && 'cursor-cell')}
      onScroll={handleScroll}
      onKeyDown={handleKeyDown}
      onKeyUp={commitPendingKeySelection}
      onBlur={commitPendingKeySelection}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerLeave={handlePointerLeave}
      onClickCapture={handleClickCapture}
      role="grid"
      aria-label={sheet.name}
      aria-readonly
      aria-multiselectable
      aria-rowcount={sheet.rowCount}
      aria-colcount={sheet.colCount}
      tabIndex={0}>
      <div className="relative" style={{ width: totalWidth, height: totalHeight }}>
        {opaqueHeaders ? (
          <div
            aria-hidden
            className="sticky top-0 left-0 z-30 border-r border-b border-border"
            style={{
              ...headerBackground,
              width: scaledHeaderWidth,
              height: scaledHeaderHeight,
              marginBottom: -scaledHeaderHeight
            }}
          />
        ) : null}
        {/* Column header (sticky top): A, B, C... The box is positioned in scroll coordinates; content is scaled. */}
        <div
          className="sticky top-0 z-20 border-border border-b bg-muted"
          style={{
            ...headerBackground,
            height: scaledHeaderHeight,
            marginLeft: scaledHeaderWidth,
            width: colLayout.totalSize * zoom
          }}>
          <div className="absolute" style={zoomTransform}>
            {virtualCols.map((vc) => (
              <div
                key={vc.key}
                className="text-muted-foreground absolute flex items-center justify-center border-r border-border text-xs"
                style={{
                  left: axisOffset(colLayout, vc.index),
                  width: colLayout.sizes[vc.index],
                  height: COL_HEADER_HEIGHT_PX
                }}>
                {colName(vc.index + 1)}
              </div>
            ))}
          </div>
        </div>

        {/* Row header (sticky left): 1, 2, 3... */}
        <div
          className="sticky left-0 z-20 border-border border-r bg-muted"
          style={{
            ...headerBackground,
            width: scaledHeaderWidth,
            height: rowLayout.totalSize * zoom,
            top: scaledHeaderHeight
          }}>
          <div className="absolute" style={zoomTransform}>
            {virtualRows.map((vr) => (
              <div
                key={vr.key}
                className="text-muted-foreground absolute flex items-center justify-center border-b border-border text-xs"
                style={{
                  top: axisOffset(rowLayout, vr.index),
                  height: rowLayout.sizes[vr.index],
                  width: ROW_HEADER_WIDTH_PX
                }}>
                {vr.index + 1}
              </div>
            ))}
          </div>
        </div>

        {/* Content scale layer: cells, merges, floating objects, and the selection overlay all render at zoom=1. */}
        <div
          className="absolute"
          data-testid="xlsx-grid-zoom-layer"
          style={{ top: scaledHeaderHeight, left: scaledHeaderWidth, ...zoomTransform }}>
          {/* Cell layer with two-axis virtualization. Cells inside a merge render empty here — the merge layer below
              paints the visual — but the master keeps the semantic gridcell, with span metadata and an aria-label
              carrying the cell text so the merge is exposed as one spanning cell in its real row. */}
          <div className="absolute">
            {virtualRows.map((vr) => {
              const row = vr.index + 1
              const isSemanticRow = row <= sheet.rowCount
              return (
                <div
                  key={vr.key}
                  role={isSemanticRow ? 'row' : undefined}
                  aria-hidden={isSemanticRow ? undefined : true}
                  aria-rowindex={isSemanticRow ? row : undefined}>
                  {virtualCols.map((vc) => {
                    const col = vc.index + 1
                    const isSemanticCell = isSemanticRow && col <= sheet.colCount
                    const merge = visibleMergeByCell.get(row * mergeKeyStride + col)
                    const isMaster = merge !== undefined && merge.top === row && merge.left === col
                    const isCovered = merge !== undefined && !isMaster
                    const exposesGridCell = isSemanticCell && !isCovered
                    const cell = merge ? undefined : getCellAt(sheet, row, col)
                    const style = merge ? undefined : getCellStyle(styles, cell)
                    const isSelected =
                      !isCovered &&
                      selectionRect !== null &&
                      row >= selectionRect.top &&
                      row <= selectionRect.bottom &&
                      col >= selectionRect.left &&
                      col <= selectionRect.right
                    return (
                      <div
                        key={vc.key}
                        onClick={isSemanticCell ? () => selectCell(row, col) : undefined}
                        role={exposesGridCell ? 'gridcell' : undefined}
                        aria-hidden={exposesGridCell ? undefined : true}
                        aria-colindex={exposesGridCell ? col : undefined}
                        aria-selected={exposesGridCell ? isSelected : undefined}
                        aria-colspan={isMaster && exposesGridCell ? merge.right - merge.left + 1 : undefined}
                        aria-rowspan={isMaster && exposesGridCell ? merge.bottom - merge.top + 1 : undefined}
                        aria-label={
                          isMaster && exposesGridCell ? getCellAt(sheet, row, col)?.text || undefined : undefined
                        }>
                        <CellView
                          cell={cell}
                          style={style}
                          covered={isCovered}
                          isFirstRow={row === 1}
                          isFirstCol={col === 1}
                          top={axisOffset(rowLayout, vr.index)}
                          left={axisOffset(colLayout, vc.index)}
                          width={colLayout.sizes[vc.index]}
                          height={rowLayout.sizes[vr.index]}
                        />
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </div>

          {/* Merge layer independent of cell virtualization. Merges render while their rect intersects the viewport.
              Presentation-only (aria-hidden): the semantic gridcell for a merge is the master cell in the row layer. */}
          <div className="absolute">
            {mergesVisible.map(({ merge, masterRow, masterCol, rect }) => {
              const cell = getCellAt(sheet, masterRow, masterCol)
              const style = getCellStyle(styles, cell)
              return (
                <div
                  key={`merge:${merge.top}:${merge.left}:${merge.bottom}:${merge.right}`}
                  aria-hidden
                  onClick={() => selectCell(masterRow, masterCol)}>
                  <div data-testid="xlsx-grid-merge-cell">
                    <CellView
                      cell={cell}
                      style={style}
                      isFirstRow={masterRow === 1}
                      isFirstCol={masterCol === 1}
                      top={rect.y}
                      left={rect.x}
                      width={rect.width}
                      height={rect.height}
                    />
                  </div>
                </div>
              )
            })}
          </div>

          {/* Floating layer: images and charts are absolutely positioned in zoom=1 PxRect coordinates. The marker
              is how the pointer handlers tell a press on one of them from a press on a cell. */}
          <div className="pointer-events-none absolute" data-xlsx-floating="">
            {sheet.floatingImages.map((img, i) => {
              const src = imageUrls[img.imageId]
              if (!src) return null
              return (
                <img
                  // imageId is deduplicated across anchors (one workbook image reused at multiple placements), so the
                  // list index disambiguates repeated placements that would otherwise share a React key.
                  key={`img:${img.imageId}:${i}`}
                  src={src}
                  alt=""
                  data-testid="xlsx-grid-floating-image"
                  className="pointer-events-auto absolute object-contain"
                  style={{
                    top: img.rect.y,
                    left: img.rect.x,
                    width: img.rect.width,
                    height: img.rect.height
                  }}
                />
              )
            })}
            {sheet.charts.map((chart, i) => {
              const positionStyle: React.CSSProperties = {
                top: chart.rect.y,
                left: chart.rect.x,
                width: chart.rect.width,
                height: chart.rect.height
              }
              return (
                <div
                  key={`chart:${i}`}
                  className="pointer-events-auto absolute"
                  style={positionStyle}
                  data-testid="xlsx-grid-chart">
                  {chart.type === 'unsupported' || !renderChart ? (
                    <UnsupportedChartPlaceholder chart={chart} />
                  ) : (
                    <ChartHost chart={chart} renderChart={renderChart} />
                  )}
                </div>
              )
            })}
          </div>

          {/* Hover highlight while picking. It carries no z-index and precedes the selection visuals in DOM
              order, so a pick always paints above it. */}
          {pickerActive && hoverRectPx && !hoverInsidePick && (
            <div
              aria-hidden
              data-testid="xlsx-grid-hover-cell"
              className="pointer-events-none absolute bg-primary/5 outline-2 outline-primary/40"
              style={{ top: hoverRectPx.y, left: hoverRectPx.x, width: hoverRectPx.width, height: hoverRectPx.height }}
            />
          )}

          {/* Selection visuals, last in DOM order and below the sticky headers. A single cell gets the content
              overlay; a multi-cell range only gets an outline, since there is no one cell whose text to expand. */}
          {selectionRect &&
            selectionRectPx &&
            (isSingleCellSelection ? (
              <SelectedCellOverlay
                cell={getCellAt(sheet, selectionRect.top, selectionRect.left)}
                style={getCellStyle(styles, getCellAt(sheet, selectionRect.top, selectionRect.left))}
                rect={selectionRectPx}
              />
            ) : (
              <div
                aria-hidden
                data-testid="xlsx-grid-selection-range"
                className="pointer-events-none absolute bg-primary/10 outline-2 outline-primary"
                style={{
                  top: selectionRectPx.y,
                  left: selectionRectPx.x,
                  width: selectionRectPx.width,
                  height: selectionRectPx.height
                }}
              />
            ))}
        </div>
      </div>
    </div>
  )
}

export default memo(XlsxGrid)
