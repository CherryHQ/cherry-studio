import { type RefObject, useLayoutEffect, useState } from 'react'

/** Matches the gap the message list keeps between its content and the composer. */
const COMPOSER_CLEARANCE_GAP_PX = 16

/**
 * Measures how much the floating composer covers the bottom of the main region
 * when a pane is maximized over it, so scrolled content clears the composer.
 */
export function useElevatedComposerInset(
  paneRef: RefObject<HTMLDivElement | null>,
  active: boolean,
  resolveRegion: (pane: HTMLElement) => HTMLElement | null = (pane) =>
    pane.offsetParent instanceof HTMLElement ? pane.offsetParent : null
): number | null {
  const [inset, setInset] = useState<number | null>(null)

  useLayoutEffect(() => {
    if (!active) {
      setInset(null)
      return
    }
    const pane = paneRef.current
    if (!pane) return
    const region = resolveRegion(pane)
    const shellRoot = pane.closest('[data-chat-app-shell-root]')
    if (!shellRoot || !(region instanceof HTMLElement)) return

    let observer: ResizeObserver | null = null
    let observedSurface: HTMLElement | null = null
    // A composer that has yet to mount produces no resize, so watch the shell for its arrival
    // instead. Only while the surface is absent — a subtree childList watch is not free.
    let arrivalObserver: MutationObserver | null = null

    const watchForArrival = () => {
      if (arrivalObserver || typeof MutationObserver === 'undefined') return
      arrivalObserver = new MutationObserver(() => update())
      arrivalObserver.observe(shellRoot, { childList: true, subtree: true })
    }

    const update = () => {
      // Switching sessions remounts the composer while a maximized pane survives, so resolve the
      // surface every pass: a detached node measures as a zero rect and would inflate the inset.
      const surface = shellRoot.querySelector<HTMLElement>('[data-composer-dock-surface]')
      if (surface) {
        arrivalObserver?.disconnect()
        arrivalObserver = null
      } else {
        watchForArrival()
      }
      if (observer && surface !== observedSurface) {
        if (observedSurface) observer.unobserve(observedSurface)
        if (surface) observer.observe(surface)
        observedSurface = surface
      }
      const covered = surface ? region.getBoundingClientRect().bottom - surface.getBoundingClientRect().top : 0
      const next = covered > 0 ? Math.round(covered) + COMPOSER_CLEARANCE_GAP_PX : null
      setInset((current) => (current === next ? current : next))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return () => arrivalObserver?.disconnect()

    observer = new ResizeObserver(update)
    observer.observe(region)
    observedSurface = shellRoot.querySelector<HTMLElement>('[data-composer-dock-surface]')
    if (observedSurface) observer.observe(observedSurface)
    return () => {
      observer?.disconnect()
      arrivalObserver?.disconnect()
    }
  }, [active, paneRef, resolveRegion])

  return inset
}
