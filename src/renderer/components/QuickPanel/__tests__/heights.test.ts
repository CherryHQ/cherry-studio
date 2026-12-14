import { describe, expect, it } from 'vitest'

import {
  getQuickPanelBodyVerticalSpace,
  getQuickPanelHeights,
  QUICK_PANEL_ITEM_HEIGHT,
  QUICK_PANEL_LIST_PADDING
} from '../heights'

const ITEM = QUICK_PANEL_ITEM_HEIGHT
// The list pads above the first row and below the last, so the scroller is that much taller than its rows.
const rows = (count: number) => count * ITEM + 2 * QUICK_PANEL_LIST_PADDING
const DEFAULT_CHROME = 98
const READONLY_CHROME = 50

const base = {
  isVisible: true,
  collapsed: false,
  readOnly: false,
  pageSize: 7,
  itemCount: 10,
  availableHeight: null as number | null,
  fill: false
}

describe('getQuickPanelHeights', () => {
  it('sums the rendered body padding and border widths', () => {
    const style = {
      paddingTop: '5px',
      paddingBottom: '5px',
      borderTopWidth: '0.5px',
      borderBottomWidth: '0.5px'
    } as CSSStyleDeclaration

    expect(getQuickPanelBodyVerticalSpace(style)).toBe(11)
  })

  describe('default (docked / non-fill): fixed height, ignores availableHeight', () => {
    it('uses the fixed ideal height when availableHeight is null', () => {
      const { panelMaxHeight, listHeight } = getQuickPanelHeights(base)
      expect(panelMaxHeight).toBe(rows(base.pageSize) + DEFAULT_CHROME)
      expect(listHeight).toBe(rows(Math.min(base.pageSize, base.itemCount)))
    })

    it('still uses the fixed height even when availableHeight is small (docked has no top clipping)', () => {
      const { panelMaxHeight, listHeight } = getQuickPanelHeights({ ...base, availableHeight: 120 })
      expect(panelMaxHeight).toBe(rows(base.pageSize) + DEFAULT_CHROME)
      expect(listHeight).toBe(rows(base.pageSize))
    })

    it('caps the list height to the actual item count', () => {
      expect(getQuickPanelHeights({ ...base, itemCount: 2 }).listHeight).toBe(rows(2))
    })

    it('uses the read-only chrome height', () => {
      expect(getQuickPanelHeights({ ...base, readOnly: true }).panelMaxHeight).toBe(
        rows(base.pageSize) + READONLY_CHROME
      )
    })

    it('keeps a measured read-only footer visible when search results collapse', () => {
      const measuredChrome = 82

      expect(
        getQuickPanelHeights({
          ...base,
          readOnly: true,
          collapsed: true,
          chromeHeight: measuredChrome
        })
      ).toEqual({ panelMaxHeight: measuredChrome, listHeight: 0 })
    })

    it('includes the rendered empty state when search results collapse', () => {
      const measuredChrome = 82
      const emptyStateHeight = 48

      expect(
        getQuickPanelHeights({
          ...base,
          readOnly: true,
          collapsed: true,
          chromeHeight: measuredChrome,
          emptyStateHeight
        })
      ).toEqual({ panelMaxHeight: measuredChrome + emptyStateHeight, listHeight: 0 })
    })
  })

  describe('fill (welcome / placement=home): panel prefers content height until it exceeds the available space', () => {
    it('uses content height instead of filling the available space for few items', () => {
      const available = 400
      const { panelMaxHeight, listHeight } = getQuickPanelHeights({
        ...base,
        fill: true,
        itemCount: 2,
        availableHeight: available
      })
      expect(panelMaxHeight).toBe(DEFAULT_CHROME + rows(2))
      expect(panelMaxHeight).not.toBe(available)
      expect(listHeight).toBe(rows(2))
    })

    it('uses content height when pageSize-capped content still fits', () => {
      const available = 400
      const { panelMaxHeight, listHeight } = getQuickPanelHeights({
        ...base,
        fill: true,
        itemCount: 50,
        availableHeight: available
      })
      expect(panelMaxHeight).toBe(DEFAULT_CHROME + rows(base.pageSize))
      expect(panelMaxHeight).not.toBe(available)
      expect(listHeight).toBe(rows(base.pageSize))
    })

    it('caps the panel at the available height and shrinks the list when content overflows', () => {
      const available = DEFAULT_CHROME + 3 * ITEM
      const { panelMaxHeight, listHeight } = getQuickPanelHeights({
        ...base,
        fill: true,
        itemCount: 50,
        availableHeight: available
      })
      expect(panelMaxHeight).toBe(available)
      expect(listHeight).toBe(3 * ITEM)
    })

    it('uses measured chrome height when capping a home panel', () => {
      const measuredChrome = 42
      const available = measuredChrome + 3 * ITEM
      const { panelMaxHeight, listHeight } = getQuickPanelHeights({
        ...base,
        fill: true,
        itemCount: 50,
        availableHeight: available,
        chromeHeight: measuredChrome
      })
      expect(panelMaxHeight).toBe(available)
      expect(listHeight).toBe(3 * ITEM)
    })

    it('never shrinks the panel below one row of chrome when the available space is tiny', () => {
      expect(getQuickPanelHeights({ ...base, fill: true, itemCount: 1, availableHeight: 10 }).panelMaxHeight).toBe(
        DEFAULT_CHROME + rows(1)
      )
    })

    it('stays compact (chrome only) when collapsed even in fill mode', () => {
      const { panelMaxHeight, listHeight } = getQuickPanelHeights({
        ...base,
        fill: true,
        collapsed: true,
        availableHeight: 400
      })
      expect(panelMaxHeight).toBe(DEFAULT_CHROME)
      expect(listHeight).toBe(0)
    })
  })

  it('returns zeros when the panel is hidden', () => {
    expect(getQuickPanelHeights({ ...base, isVisible: false })).toEqual({ panelMaxHeight: 0, listHeight: 0 })
  })
})
