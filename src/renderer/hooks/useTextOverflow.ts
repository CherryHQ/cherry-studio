import { useCallback, useEffect, useRef, useState } from 'react'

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

function isElementOverflowing(element: HTMLElement): boolean {
  return element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1
}

export function useTextOverflow<T extends HTMLElement>(text: string) {
  const elementRef = useRef<T | null>(null)
  const cleanupObserverRef = useRef<(() => void) | undefined>(undefined)
  const pendingMeasureRafRef = useRef<number | null>(null)
  const hasMeasuredInitialRef = useRef(false)
  const [overflowing, setOverflowing] = useState(false)

  const measure = useCallback(() => {
    const element = elementRef.current
    if (!element) return
    setOverflowing(isElementOverflowing(element))
  }, [])

  const setElement = useCallback(
    (node: T | null) => {
      if (elementRef.current === node) return
      if (pendingMeasureRafRef.current !== null) {
        window.cancelAnimationFrame(pendingMeasureRafRef.current)
        pendingMeasureRafRef.current = null
      }
      cleanupObserverRef.current?.()
      cleanupObserverRef.current = undefined
      elementRef.current = node
      if (node) {
        cleanupObserverRef.current = observeTextSize(node, measure)
        if (hasMeasuredInitialRef.current) {
          pendingMeasureRafRef.current = window.requestAnimationFrame(() => {
            pendingMeasureRafRef.current = null
            measure()
          })
        }
      }
    },
    [measure]
  )

  useEffect(() => {
    hasMeasuredInitialRef.current = true
    measure()
  }, [measure, text])

  useEffect(
    () => () => {
      if (pendingMeasureRafRef.current !== null) {
        window.cancelAnimationFrame(pendingMeasureRafRef.current)
        pendingMeasureRafRef.current = null
      }
      cleanupObserverRef.current?.()
      cleanupObserverRef.current = undefined
    },
    []
  )

  return [setElement, overflowing] as const
}
