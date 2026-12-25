import { useLayoutEffect, useState } from 'react'

const measurements = new WeakMap<Element, Set<() => void>>()
let textResizeObserver: ResizeObserver | undefined

function observeTextSize(element: HTMLElement, measure: () => void) {
  if (typeof ResizeObserver === 'undefined') return

  textResizeObserver ??= new ResizeObserver((entries) => {
    for (const { target } of entries) {
      measurements.get(target)?.forEach((update) => update())
    }
  })
  const observer = textResizeObserver
  const existing = measurements.get(element)
  const listeners = existing ?? new Set<() => void>()
  listeners.add(measure)
  if (!existing) {
    measurements.set(element, listeners)
    observer.observe(element)
  }

  return () => {
    listeners.delete(measure)
    if (listeners.size === 0) {
      observer.unobserve(element)
      measurements.delete(element)
    }
  }
}

export function useTextOverflow<T extends HTMLElement>(text: string) {
  const [element, setElement] = useState<T | null>(null)
  const [overflowing, setOverflowing] = useState(false)

  useLayoutEffect(() => {
    if (!element) return

    const measure = () =>
      setOverflowing(element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1)
    measure()

    return observeTextSize(element, measure)
  }, [element, text])

  return [setElement, overflowing] as const
}
