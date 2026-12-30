import { useLayoutEffect, useRef, useState } from 'react'

/** Slack (px) below which a row pins its chevron to the row's trailing edge. */
export const TRAILING_EDGE_SNAP_THRESHOLD_PX = 48
/** Extra slack (px) required before releasing a snapped row, avoiding flicker near the threshold. */
export const TRAILING_EDGE_SNAP_RELEASE_BUFFER_PX = 24

export function isTrailingEdgeSnapped(
  availableWidth: number,
  naturalWidth: number,
  previouslySnapped: boolean,
  thresholdPx = TRAILING_EDGE_SNAP_THRESHOLD_PX
): boolean {
  const limit = previouslySnapped ? thresholdPx + TRAILING_EDGE_SNAP_RELEASE_BUFFER_PX : thresholdPx
  return availableWidth - naturalWidth <= limit
}

function getAvailableWidth(row: HTMLElement, parent: HTMLElement): number {
  const parentStyle = getComputedStyle(parent)
  const padding = (Number.parseFloat(parentStyle.paddingLeft) || 0) + (Number.parseFloat(parentStyle.paddingRight) || 0)
  const gap = Number.parseFloat(parentStyle.columnGap) || 0
  let available = parent.getBoundingClientRect().width - padding
  for (const sibling of Array.from(parent.children)) {
    if (sibling === row) continue
    if (getComputedStyle(sibling).display === 'none') continue
    available -= sibling.getBoundingClientRect().width + gap
  }
  return available
}

function getNaturalRowWidth(row: HTMLElement, chevron: Element): number | undefined {
  const rowRect = row.getBoundingClientRect()
  const range = document.createRange()
  range.selectNodeContents(row)
  range.setEndBefore(chevron)
  const contentRect = range.getBoundingClientRect()
  if (!contentRect.width) return undefined
  const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0
  return contentRect.right - rowRect.left + gap + chevron.getBoundingClientRect().width
}

/**
 * Snaps a content-sized chevron row to its trailing edge when its content ends within the
 * threshold of the available width; shorter rows keep the chevron inline after their text.
 */
export function useTrailingEdgeSnap<T extends HTMLElement>(enabled = true) {
  const rowRef = useRef<T | null>(null)
  const snappedRef = useRef(false)
  const [snapped, setSnapped] = useState(false)

  useLayoutEffect(() => {
    const row = rowRef.current
    if (!enabled || !row) {
      if (snappedRef.current) {
        snappedRef.current = false
        setSnapped(false)
      }
      return
    }
    const parent = row.parentElement
    if (!parent) return

    let frame = 0
    const measure = () => {
      frame = 0
      const chevron = row.lastElementChild
      if (!chevron || chevron.tagName.toLowerCase() !== 'svg') return
      const parentRect = parent.getBoundingClientRect()
      if (!row.getBoundingClientRect().width || !parentRect.width) return
      const naturalWidth = getNaturalRowWidth(row, chevron)
      if (naturalWidth === undefined) return
      const next = isTrailingEdgeSnapped(getAvailableWidth(row, parent), naturalWidth, snappedRef.current)
      if (next === snappedRef.current) return
      snappedRef.current = next
      setSnapped(next)
    }
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(measure)
    }
    // Defer initial and Activity-reappear reads to rAF so mount commits avoid forced reflows.
    schedule()

    const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule)
    resizeObserver?.observe(row)
    resizeObserver?.observe(parent)
    const mutationObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(schedule)
    mutationObserver?.observe(row, { childList: true, characterData: true, subtree: true })
    return () => {
      if (frame) cancelAnimationFrame(frame)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [enabled])

  return [rowRef, snapped] as const
}
