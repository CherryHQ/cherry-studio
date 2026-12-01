import { useEffect, useRef } from 'react'

const CATEGORY_CONTENT_SELECTOR = '.epr-emoji-category-content'
// Only buttons inside a category are cells. emoji-picker-react also renders an
// invisible measurement button outside the categories.
const EMOJI_CELL_SELECTOR = `${CATEGORY_CONTENT_SELECTOR} .epr-emoji`

const SCROLL_BODY_SELECTOR = '.epr-body'
const CATEGORY_LABEL_SELECTOR = '.epr-emoji-category-label'

/**
 * The category label is pinned to the top of the scroll body. Our capture handler stops the library's own
 * body listener, which used to scroll an upward target clear of that label, so do the same here: when the
 * focused cell sits under the pinned label, scroll it just below.
 */
const revealBelowPinnedLabel = (cell: HTMLElement) => {
  const body = cell.closest<HTMLElement>(SCROLL_BODY_SELECTOR)
  const label = cell.closest('.epr-emoji-category')?.querySelector<HTMLElement>(CATEGORY_LABEL_SELECTOR)
  if (!body || !label) return
  const hidden =
    body.getBoundingClientRect().top + label.getBoundingClientRect().height - cell.getBoundingClientRect().top
  if (hidden > 0) body.scrollTop -= hidden
}

const normalizeEmoji = (value: string | undefined) => value?.replace(/\uFE0F/g, '').trim() ?? ''

const getCells = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLButtonElement>(EMOJI_CELL_SELECTOR))

/**
 * Splits the visible cells into visual rows by measured offsetTop. Category
 * contents wrap, so the row of a cell is only known from layout.
 */
const measureRows = (cells: HTMLButtonElement[]) => {
  const rows: HTMLButtonElement[][] = []
  let previousTop: number | null = null
  let previousCategory: Element | null = null
  for (const cell of cells) {
    const category = cell.closest(CATEGORY_CONTENT_SELECTOR)
    if (previousTop === null || cell.offsetTop !== previousTop || category !== previousCategory) {
      rows.push([])
    }
    rows[rows.length - 1].push(cell)
    previousTop = cell.offsetTop
    previousCategory = category
  }
  return rows
}

/**
 * Accessibility overlay for the third-party emoji picker. The library renders
 * flat wrapping buttons per category and exposes no roles. This hook does not
 * invent grid roles (the DOM cannot own real rows); it keeps native button
 * semantics and adds:
 * - aria-pressed for the real selected value (U+FE0F-insensitive), never from focus
 * - one sequential Tab stop among the visible category cells (roving tabindex)
 * - row-and-column aware vertical keys, with Home/End confined to the current row
 */
const stamp = (root: HTMLElement, selectedEmoji: string | undefined, tabbable: HTMLButtonElement | null) => {
  const cells = getCells(root)
  const selected = normalizeEmoji(selectedEmoji)
  cells.forEach((cell) => {
    cell.setAttribute(
      'aria-pressed',
      selected && normalizeEmoji(cell.textContent ?? '') === selected ? 'true' : 'false'
    )
  })
  const next = tabbable && cells.includes(tabbable) ? tabbable : (cells[0] ?? null)
  root.querySelectorAll<HTMLButtonElement>('.epr-emoji').forEach((button) => {
    button.tabIndex = button === next ? 0 : -1
  })
  return next
}

export const useEmojiGridA11y = (selectedEmoji?: string) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const tabbableRef = useRef<HTMLButtonElement | null>(null)
  const selectedRef = useRef(selectedEmoji)
  selectedRef.current = selectedEmoji

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const restamp = () => {
      tabbableRef.current = stamp(container, selectedRef.current, tabbableRef.current)
    }
    restamp()

    const handleFocusIn = (event: FocusEvent) => {
      const emoji =
        event.target instanceof Element ? event.target.closest<HTMLButtonElement>(EMOJI_CELL_SELECTOR) : null
      if (emoji && container.contains(emoji)) {
        getCells(container).forEach((button) => {
          button.tabIndex = -1
        })
        emoji.tabIndex = 0
        tabbableRef.current = emoji
      }
    }

    const handleKeyDownCapture = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
      const current =
        event.target instanceof Element ? event.target.closest<HTMLButtonElement>(EMOJI_CELL_SELECTOR) : null
      if (!current || !container.contains(current)) return

      const rows = measureRows(getCells(container))
      const rowIndex = rows.findIndex((row) => row.includes(current))
      if (rowIndex < 0) return
      const row = rows[rowIndex]
      const column = row.indexOf(current)

      let target: HTMLButtonElement | undefined
      if (event.key === 'Home') target = row[0]
      else if (event.key === 'End') target = row[row.length - 1]
      else {
        const nextRow = rows[rowIndex + (event.key === 'ArrowDown' ? 1 : -1)]
        // At the first/last row the key does nothing: never fall back to a horizontal move.
        target = nextRow ? nextRow[Math.min(column, nextRow.length - 1)] : current
      }
      event.preventDefault()
      event.stopPropagation()
      target?.focus()
      if (target && event.key === 'ArrowUp') revealBelowPinnedLabel(target)
    }

    container.addEventListener('focusin', handleFocusIn)
    container.addEventListener('keydown', handleKeyDownCapture, true)
    const observer = new MutationObserver(restamp)
    observer.observe(container, { childList: true, subtree: true })

    return () => {
      observer.disconnect()
      container.removeEventListener('focusin', handleFocusIn)
      container.removeEventListener('keydown', handleKeyDownCapture, true)
    }
  }, [])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    tabbableRef.current = stamp(container, selectedEmoji, tabbableRef.current)
  }, [selectedEmoji])

  return containerRef
}
