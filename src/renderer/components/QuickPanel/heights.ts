/** Visible height of one QuickPanel row in pixels. */
export const QUICK_PANEL_ROW_HEIGHT = 34

/** Row height plus the one-pixel bottom gap used by the list. */
export const QUICK_PANEL_ITEM_HEIGHT = QUICK_PANEL_ROW_HEIGHT + 1

/** Space above the first row and below the last, so the active row's forced-colors outline isn't clipped. */
export const QUICK_PANEL_LIST_PADDING = 2

/** Safe gap between the panel top and frame top in pixels. */
export const QUICK_PANEL_SAFE_MARGIN = 8

/** Default non-list panel chrome height: footer, header, and padding. */
const READONLY_CHROME_HEIGHT = 50
const DEFAULT_CHROME_HEIGHT = 98

/** Scroller content height for up to one page of rows, list padding included. */
export function getQuickPanelListContentHeight(pageSize: number, itemCount: number): number {
  const rows = Math.min(pageSize, itemCount)
  return rows > 0 ? rows * QUICK_PANEL_ITEM_HEIGHT + 2 * QUICK_PANEL_LIST_PADDING : 0
}

/** Reads the rendered body padding and border instead of assuming a device-pixel rounding mode. */
export function getQuickPanelBodyVerticalSpace(style: CSSStyleDeclaration): number {
  return [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth].reduce(
    (total, value) => total + (Number.parseFloat(value) || 0),
    0
  )
}

export interface QuickPanelHeightOptions {
  isVisible: boolean
  collapsed: boolean
  readOnly: boolean
  pageSize: number
  itemCount: number
  /** Available height cap above the input; only used for fill/home placement. */
  availableHeight: number | null
  /** Home placement is capped by available height; other placements keep the fixed height. */
  fill?: boolean
  /** Runtime-measured footer plus body chrome height for home/fill; docked/readOnly use defaults. */
  chromeHeight?: number
  /** Runtime-measured empty-state height when the searchable list has no matches. */
  emptyStateHeight?: number
}

export interface QuickPanelHeights {
  /** Outer panel maxHeight; also used as explicit body height when home content overflows. */
  panelMaxHeight: number
  /** Virtual list scroller size: fits content, or shrinks for internal scrolling when fill space is tight. */
  listHeight: number
}

/**
 * Calculates QuickPanel panel and list heights.
 *
 * - fill/home: use content height while it fits; cap to available frame height and scroll the list when it overflows.
 * - default/docked: keep the original fixed height and ignore availableHeight.
 */
export function getQuickPanelHeights({
  isVisible,
  collapsed,
  readOnly,
  pageSize,
  itemCount,
  availableHeight,
  fill = false,
  chromeHeight: measuredChromeHeight,
  emptyStateHeight = 0
}: QuickPanelHeightOptions): QuickPanelHeights {
  const defaultChromeHeight = readOnly ? READONLY_CHROME_HEIGHT : DEFAULT_CHROME_HEIGHT
  const chromeHeight = (fill || readOnly) && measuredChromeHeight != null ? measuredChromeHeight : defaultChromeHeight

  if (!isVisible) return { panelMaxHeight: 0, listHeight: 0 }
  if (collapsed) return { panelMaxHeight: chromeHeight + emptyStateHeight, listHeight: 0 }

  const listContentHeight = getQuickPanelListContentHeight(pageSize, itemCount)
  const contentHeight = chromeHeight + listContentHeight

  if (fill && availableHeight != null) {
    const minimumPanelHeight = chromeHeight + getQuickPanelListContentHeight(1, itemCount)
    const panelMaxHeight = Math.max(minimumPanelHeight, Math.min(contentHeight, availableHeight))
    const listHeight = Math.min(listContentHeight, Math.max(0, panelMaxHeight - chromeHeight))
    return { panelMaxHeight, listHeight }
  }

  return {
    panelMaxHeight: getQuickPanelListContentHeight(pageSize, pageSize) + chromeHeight,
    listHeight: listContentHeight
  }
}
