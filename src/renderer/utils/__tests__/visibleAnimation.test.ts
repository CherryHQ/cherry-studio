import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { observeVisibleAnimation } from '../visibleAnimation'

type ObserverCallback = (entries: IntersectionObserverEntry[], observer: IntersectionObserver) => void

let intersectionCallback: ObserverCallback | null = null
let activeObserver: IntersectionObserver | null = null
let reducedMotionMatches = false
let reducedMotionListeners = new Set<() => void>()

const MockIntersectionObserver = vi.fn(function (callback: ObserverCallback) {
  const observed = new Set<Element>()
  const instance: IntersectionObserver = {
    root: null,
    rootMargin: '',
    scrollMargin: '',
    thresholds: [0],
    observe(target: Element) {
      observed.add(target)
    },
    unobserve(target: Element) {
      observed.delete(target)
    },
    disconnect() {
      observed.clear()
      activeObserver = null
      intersectionCallback = null
    },
    takeRecords: () => []
  }
  intersectionCallback = callback
  activeObserver = instance
  return instance
})

function emitIntersection(target: Element, isIntersecting: boolean) {
  if (!intersectionCallback || !activeObserver) throw new Error('IntersectionObserver not mounted')
  intersectionCallback([{ target, isIntersecting } as IntersectionObserverEntry], activeObserver)
}

describe('observeVisibleAnimation', () => {
  let focused = true
  let visibilityState: DocumentVisibilityState = 'visible'

  beforeEach(() => {
    focused = true
    visibilityState = 'visible'
    reducedMotionMatches = false
    reducedMotionListeners = new Set()

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
    vi.stubGlobal('matchMedia', () => ({
      get matches() {
        return reducedMotionMatches
      },
      addEventListener: (_: string, fn: () => void) => reducedMotionListeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => reducedMotionListeners.delete(fn)
    }))
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('pauses when off-screen, unfocused, hidden, or reduced-motion and resumes when active', () => {
    const el = document.createElement('span')
    document.body.append(el)

    const stop = observeVisibleAnimation(el)
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('paused')
    expect(el.style.getPropertyValue('--visible-animation-will-change')).toBe('auto')

    emitIntersection(el, true)
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('running')
    expect(el.style.getPropertyValue('--visible-animation-will-change')).toBe('transform')

    // Window loses focus (e.g. covered in background on macOS without full occlusion)
    focused = false
    window.dispatchEvent(new Event('blur'))
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('paused')
    expect(el.style.getPropertyValue('--visible-animation-will-change')).toBe('auto')

    focused = true
    window.dispatchEvent(new Event('focus'))
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('running')

    // Document becomes hidden
    visibilityState = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('paused')

    visibilityState = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('running')

    // Reduced motion enabled
    reducedMotionMatches = true
    for (const listener of reducedMotionListeners) listener()
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('paused')

    reducedMotionMatches = false
    for (const listener of reducedMotionListeners) listener()
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('running')

    // Scrolled out of viewport
    emitIntersection(el, false)
    expect(el.style.getPropertyValue('--visible-animation-state')).toBe('paused')

    stop?.()
    el.remove()
    expect(activeObserver).toBeNull()
  })
})
