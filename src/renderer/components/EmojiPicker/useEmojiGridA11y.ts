import { useEffect, useRef } from 'react'

const EMOJI_LIST_SELECTOR = '.epr-emoji-list'
const CATEGORY_SELECTOR = '.epr-emoji-category'
const CATEGORY_CONTENT_SELECTOR = '.epr-emoji-category-content'
const EMOJI_BUTTON_SELECTOR = '.epr-emoji'

/**
 * Stamps grid semantics onto the emoji-picker-react DOM. The library renders
 * a flat button grid per category and already implements two-dimensional
 * arrow navigation; it does not expose roles. Visual rows only exist at
 * layout time, so each category maps to one logical row (rowgroup -> row ->
 * gridcell) and aria-selected tracks the currently focused emoji.
 */
const stampGridRoles = (root: HTMLElement) => {
  root.querySelector(EMOJI_LIST_SELECTOR)?.setAttribute('role', 'grid')
  root.querySelectorAll(CATEGORY_SELECTOR).forEach((category) => {
    category.setAttribute('role', 'rowgroup')
  })
  root.querySelectorAll(CATEGORY_CONTENT_SELECTOR).forEach((content) => {
    content.setAttribute('role', 'row')
  })
  root.querySelectorAll(EMOJI_BUTTON_SELECTOR).forEach((button) => {
    button.setAttribute('role', 'gridcell')
    if (!button.hasAttribute('aria-selected')) {
      button.setAttribute('aria-selected', 'false')
    }
  })
}

const markFocusedEmoji = (root: HTMLElement, focused: Element) => {
  root.querySelectorAll(`${EMOJI_BUTTON_SELECTOR}[aria-selected="true"]`).forEach((button) => {
    if (button !== focused) {
      button.setAttribute('aria-selected', 'false')
    }
  })
  focused.setAttribute('aria-selected', 'true')
}

/**
 * Accessibility overlay for the third-party emoji grid: adds grid roles and
 * keeps aria-selected on the focused emoji. Categories virtualize on scroll,
 * so a MutationObserver re-stamps newly mounted subtrees.
 */
export const useEmojiGridA11y = () => {
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    stampGridRoles(container)

    const handleFocusIn = (event: FocusEvent) => {
      const emoji = event.target instanceof Element ? event.target.closest(EMOJI_BUTTON_SELECTOR) : null
      if (emoji && container.contains(emoji)) {
        markFocusedEmoji(container, emoji)
      }
    }
    container.addEventListener('focusin', handleFocusIn)

    const observer = new MutationObserver(() => {
      stampGridRoles(container)
    })
    observer.observe(container, { childList: true, subtree: true })

    return () => {
      observer.disconnect()
      container.removeEventListener('focusin', handleFocusIn)
    }
  }, [])

  return containerRef
}
