import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react'

export interface SlidingIndicatorGeometry {
  offset: number
  size: number
}

export interface UseSlidingIndicatorOptions {
  axis: 'x' | 'y'
  activeKey: string | null | undefined
  itemsKey: string
  getFallback?: (activeIndex: number) => SlidingIndicatorGeometry
  enabled?: boolean
}

export interface UseSlidingIndicatorResult<
  TContainer extends HTMLElement = HTMLElement,
  TItem extends HTMLElement = HTMLElement
> {
  containerRef: RefObject<TContainer | null>
  registerItem: (key: string, el: TItem | null) => void
  indicator: SlidingIndicatorGeometry | null
  animate: boolean
}

/**
 * Tracks the active element's offset and extent along one axis with a persistent
 * sliding indicator state. Depends only on primitive keys so parent re-renders with
 * fresh arrays/objects never cancel an in-flight CSS transition.
 */
export function useSlidingIndicator<
  TContainer extends HTMLElement = HTMLElement,
  TItem extends HTMLElement = HTMLElement
>({
  axis,
  activeKey,
  itemsKey,
  getFallback,
  enabled = true
}: UseSlidingIndicatorOptions): UseSlidingIndicatorResult<TContainer, TItem> {
  const containerRef = useRef<TContainer | null>(null)
  const itemRefs = useRef<Map<string, TItem>>(new Map())
  const fallbackRef = useRef(getFallback)
  fallbackRef.current = getFallback
  const prevActiveKeyRef = useRef<string | null>(null)
  const prevItemsKeyRef = useRef<string>('')

  const [indicator, setIndicator] = useState<SlidingIndicatorGeometry | null>(null)
  const [animate, setAnimate] = useState(false)

  const registerItem = useCallback((key: string, el: TItem | null) => {
    if (el) {
      itemRefs.current.set(key, el)
    } else {
      itemRefs.current.delete(key)
    }
  }, [])

  useLayoutEffect(() => {
    const itemKeys = itemsKey ? itemsKey.split('\0') : []
    const activeIndex = activeKey ? itemKeys.indexOf(activeKey) : -1
    const containerEl = containerRef.current
    const activeEl = activeKey ? itemRefs.current.get(activeKey) : undefined

    if (!enabled || !activeKey || activeIndex < 0 || !containerEl || !activeEl) {
      setIndicator(null)
      prevActiveKeyRef.current = null
      prevItemsKeyRef.current = itemsKey
      setAnimate(false)
      return undefined
    }

    const measure = (): SlidingIndicatorGeometry | null => {
      const containerRect = containerEl.getBoundingClientRect()
      const itemRect = activeEl.getBoundingClientRect()
      const containerExtent = axis === 'x' ? containerRect.width : containerRect.height
      const itemExtent = axis === 'x' ? itemRect.width : itemRect.height

      if (containerExtent > 0 && itemExtent > 0) {
        return {
          offset:
            axis === 'x'
              ? itemRect.left - containerRect.left + containerEl.scrollLeft - containerEl.clientLeft
              : itemRect.top - containerRect.top + containerEl.scrollTop - containerEl.clientTop,
          size: itemExtent
        }
      }

      // Fall back to deterministic dimensions when layout measurements are unavailable (e.g. JSDOM).
      return fallbackRef.current?.(activeIndex) ?? null
    }

    const syncIndicator = () => {
      const next = measure()
      setIndicator((prev) => {
        if (prev === next) return prev
        if (prev && next && prev.offset === next.offset && prev.size === next.size) return prev
        return next
      })
    }

    syncIndicator()

    const prevKey = prevActiveKeyRef.current
    const sameItemSet = prevItemsKeyRef.current === itemsKey
    const keyChanged = prevKey !== null && prevKey !== activeKey
    prevActiveKeyRef.current = activeKey
    prevItemsKeyRef.current = itemsKey

    let resizeObserver: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        syncIndicator()
      })
      resizeObserver.observe(containerEl)
      resizeObserver.observe(activeEl)
    }

    if (sameItemSet && prevKey !== null) {
      if (keyChanged) {
        setAnimate(true)
      }
      return () => {
        resizeObserver?.disconnect()
      }
    }

    setAnimate(false)
    // Enable transitions after initial mount / item-set snap commits so the pill does not sweep from 0.
    const rafId = window.requestAnimationFrame(() => {
      setAnimate(true)
    })

    return () => {
      window.cancelAnimationFrame(rafId)
      resizeObserver?.disconnect()
    }
  }, [axis, activeKey, itemsKey, enabled])

  return { containerRef, registerItem, indicator, animate }
}
