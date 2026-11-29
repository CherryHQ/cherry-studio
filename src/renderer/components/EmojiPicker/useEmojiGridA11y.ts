import { useEffect, useRef } from 'react'

const EMOJI_LIST_SELECTOR = '.epr-emoji-list'
const CATEGORY_SELECTOR = '.epr-emoji-category'
const CATEGORY_CONTENT_SELECTOR = '.epr-emoji-category-content'
const EMOJI_BUTTON_SELECTOR = '.epr-emoji'

/**
 * Stamps grid semantics onto the emoji-picker-react DOM. The library renders
 * a flat flex-wrap button container per category and already implements
 * two-dimensional arrow navigation; it does not expose roles.
 *
 * Category contents are flat, so visual rows are measured from layout and
 * exposed through aria-rowindex / aria-colindex: a single synthetic row per
 * category would misreport the position of every cell below the first row.
 * Selection comes only from the real selected value, never from focus, and
 * the grid keeps one sequential Tab stop (roving tabindex).
 */
const stampGridRoles = (root: HTMLElement, selectedEmoji: string | undefined, tabbable: HTMLButtonElement | null) => {
  const list = root.querySelector(EMOJI_LIST_SELECTOR)
  if (!list) return null
  list.setAttribute('role', 'grid')

  root.querySelectorAll(CATEGORY_SELECTOR).forEach((category) => {
    category.setAttribute('role', 'rowgroup')
  })

  let rowOffset = 0
  let maxColumns = 0
  root.querySelectorAll(CATEGORY_CONTENT_SELECTOR).forEach((content) => {
    // Not one ARIA row: the container wraps into several visual rows.
    content.removeAttribute('role')
    let rowIndex = 0
    let columnIndex = 0
    let columns = 0
    let previousTop: number | null = null
    content.querySelectorAll(EMOJI_BUTTON_SELECTOR).forEach((button) => {
      const top = (button as HTMLElement).offsetTop
      if (previousTop !== null && top !== previousTop) {
        rowIndex += 1
        columnIndex = 0
      }
      previousTop = top
      columnIndex += 1
      columns = Math.max(columns, columnIndex)
      button.setAttribute('role', 'gridcell')
      button.setAttribute('aria-rowindex', String(rowOffset + rowIndex + 1))
      button.setAttribute('aria-colindex', String(columnIndex))
      button.setAttribute(
        'aria-selected',
        selectedEmoji && button.textContent?.trim() === selectedEmoji ? 'true' : 'false'
      )
    })
    rowOffset += rowIndex + 1
    maxColumns = Math.max(maxColumns, columns)
  })
  list.setAttribute('aria-rowcount', String(rowOffset))
  list.setAttribute('aria-colcount', String(Math.max(maxColumns, 1)))

  // One sequential Tab stop for the whole grid; arrow keys (handled by the
  // library) move between the remaining buttons.
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>(EMOJI_BUTTON_SELECTOR))
  const nextTabbable = tabbable && buttons.includes(tabbable) ? tabbable : (buttons[0] ?? null)
  buttons.forEach((button) => {
    button.tabIndex = button === nextTabbable ? 0 : -1
  })
  return nextTabbable
}

/**
 * Accessibility overlay for the third-party emoji grid: adds grid roles,
 * two-dimensional position semantics, a roving Tab stop, and selection state
 * for the real selected value. Categories virtualize on scroll, so a
 * MutationObserver re-stamps newly mounted subtrees.
 */
export const useEmojiGridA11y = (selectedEmoji?: string) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const tabbableRef = useRef<HTMLButtonElement | null>(null)
  const selectedRef = useRef(selectedEmoji)
  selectedRef.current = selectedEmoji

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const restamp = () => {
      tabbableRef.current = stampGridRoles(container, selectedRef.current, tabbableRef.current)
    }
    restamp()

    const handleFocusIn = (event: FocusEvent) => {
      const emoji = event.target instanceof Element ? event.target.closest(EMOJI_BUTTON_SELECTOR) : null
      if (emoji && container.contains(emoji)) {
        // Roving tabindex: focus moves the single Tab stop. Selection is not
        // implied by focus; aria-selected follows only the real value.
        container.querySelectorAll(EMOJI_BUTTON_SELECTOR).forEach((button) => {
          ;(button as HTMLButtonElement).tabIndex = -1
        })
        ;(emoji as HTMLButtonElement).tabIndex = 0
        tabbableRef.current = emoji as HTMLButtonElement
      }
    }
    container.addEventListener('focusin', handleFocusIn)

    const observer = new MutationObserver(restamp)
    observer.observe(container, { childList: true, subtree: true })

    return () => {
      observer.disconnect()
      container.removeEventListener('focusin', handleFocusIn)
    }
  }, [])

  // Re-stamp when the selected value changes.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    tabbableRef.current = stampGridRoles(container, selectedEmoji, tabbableRef.current)
  }, [selectedEmoji])

  return containerRef
}
