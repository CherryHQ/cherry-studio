interface ObservedAnimation {
  element: HTMLElement | SVGElement
  document: Document
  intersecting: boolean
}

const animations = new Map<Element, ObservedAnimation>()
const documentRefCounts = new Map<Document, number>()
let observer: IntersectionObserver | null = null
let reducedMotion: MediaQueryList | null = null

function isDocumentActive(doc: Document): boolean {
  if (doc.visibilityState !== 'visible') return false
  // Pause decorative loops when the desktop window is blurred/occluded in the background.
  if (typeof doc.hasFocus === 'function' && !doc.hasFocus()) return false
  return true
}

function updateAnimation(animation: ObservedAnimation) {
  const running = animation.intersecting && isDocumentActive(animation.document) && !reducedMotion?.matches
  animation.element.style.setProperty('--visible-animation-state', running ? 'running' : 'paused')
  animation.element.style.setProperty('--visible-animation-will-change', running ? 'transform' : 'auto')
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation)
}

function attachDocumentListeners(doc: Document) {
  const count = documentRefCounts.get(doc) ?? 0
  if (count === 0) {
    doc.addEventListener('visibilitychange', updateAnimations)
    doc.defaultView?.addEventListener('focus', updateAnimations)
    doc.defaultView?.addEventListener('blur', updateAnimations)
  }
  documentRefCounts.set(doc, count + 1)
}

function detachDocumentListeners(doc: Document) {
  const remaining = (documentRefCounts.get(doc) ?? 1) - 1
  if (remaining > 0) {
    documentRefCounts.set(doc, remaining)
    return
  }
  documentRefCounts.delete(doc)
  doc.removeEventListener('visibilitychange', updateAnimations)
  doc.defaultView?.removeEventListener('focus', updateAnimations)
  doc.defaultView?.removeEventListener('blur', updateAnimations)
}

/**
 * Pause decorative CSS animations while the host element is scrolled out of view,
 * the document is hidden, the window is unfocused, or reduced motion is enabled.
 */
export function observeVisibleAnimation(element: HTMLElement | SVGElement | null): (() => void) | undefined {
  if (element === null) return undefined
  element.style.setProperty('--visible-animation-state', 'paused')
  element.style.setProperty('--visible-animation-will-change', 'auto')
  if (typeof IntersectionObserver === 'undefined') return undefined

  if (observer === null) {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
      reducedMotion?.addEventListener?.('change', updateAnimations)
    }
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return
      for (const entry of entries) {
        const animation = animations.get(entry.target)
        if (!animation) continue
        animation.intersecting = entry.isIntersecting
        updateAnimation(animation)
      }
    })
  }

  const ownerDocument = element.ownerDocument
  const previous = animations.get(element)
  if (previous?.document !== ownerDocument) {
    if (previous) detachDocumentListeners(previous.document)
    attachDocumentListeners(ownerDocument)
  }
  const animation: ObservedAnimation = { element, document: ownerDocument, intersecting: false }
  animations.set(element, animation)
  observer.observe(element)

  return () => {
    if (animations.get(element) !== animation) return
    animations.delete(element)
    detachDocumentListeners(animation.document)
    observer?.unobserve(element)
    element.style.setProperty('--visible-animation-state', 'paused')
    element.style.setProperty('--visible-animation-will-change', 'auto')
    if (animations.size === 0) {
      observer?.disconnect()
      observer = null
      reducedMotion?.removeEventListener?.('change', updateAnimations)
      reducedMotion = null
    }
  }
}
