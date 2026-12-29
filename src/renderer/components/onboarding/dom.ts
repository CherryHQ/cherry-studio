export const ONBOARDING_GUIDE_POPOVER_ATTR = 'data-onboarding-guide'

export function isElementHidden(element: Element): boolean {
  let current: Element | null = element
  while (current) {
    if (current.hasAttribute('hidden') || current.getAttribute('aria-hidden') === 'true') {
      return true
    }
    if (current instanceof HTMLElement) {
      if (current.style.display === 'none' || current.style.visibility === 'hidden') {
        return true
      }
      if (typeof getComputedStyle === 'function') {
        const computed = getComputedStyle(current)
        if (computed.display === 'none' || computed.visibility === 'hidden') {
          return true
        }
      }
    }
    current = current.parentElement
  }
  return false
}

export function findVisibleTarget(selector: string): HTMLElement | null {
  const candidates = document.querySelectorAll<HTMLElement>(selector)
  for (const candidate of candidates) {
    if (!isElementHidden(candidate)) return candidate
  }
  return null
}

export function hasBlockingDialogOpen(): boolean {
  const candidates = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')
  for (const candidate of candidates) {
    if (candidate.hasAttribute(ONBOARDING_GUIDE_POPOVER_ATTR)) continue
    if (candidate.getAttribute('data-state') === 'closed') continue
    if (isElementHidden(candidate)) continue
    return true
  }
  return false
}

export function sameRect(a: DOMRect | null, b: DOMRect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
}

export function measureVisibleRect(element: HTMLElement | null): DOMRect | null {
  if (!element) return null
  const next = element.getBoundingClientRect()
  if (next.width <= 0 || next.height <= 0) return null
  return next
}
