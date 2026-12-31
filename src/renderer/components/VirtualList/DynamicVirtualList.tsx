import type {
  Range,
  Rect,
  ScrollToOptions,
  VirtualItem,
  Virtualizer,
  VirtualizerOptions
} from '@tanstack/react-virtual'
import { defaultRangeExtractor, elementScroll, useVirtualizer } from '@tanstack/react-virtual'
import React, {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'

import { ScrollArea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'

const cachedElementRects = new WeakMap<Element, Rect>()
const pendingReconnectScrollRafs = new WeakMap<object, number>()

function cancelPendingReconnectScroll(instance: object): void {
  const rafId = pendingReconnectScrollRafs.get(instance)
  if (rafId !== undefined) {
    cancelAnimationFrame(rafId)
    pendingReconnectScrollRafs.delete(instance)
  }
}

// Virtualizer._willUpdate calls scrollToFn with { adjustments: undefined, behavior: undefined } on Activity reappear.
function scrollDynamicVirtualListElement<TScrollElement extends Element, TItemElement extends Element>(
  offset: number,
  options: { adjustments?: number; behavior?: ScrollBehavior },
  instance: Virtualizer<TScrollElement, TItemElement>
): void {
  cancelPendingReconnectScroll(instance)

  if (options.adjustments === undefined && options.behavior === undefined) {
    if (offset === 0) return
    const rafId = requestAnimationFrame(() => {
      pendingReconnectScrollRafs.delete(instance)
      const element = instance.scrollElement
      if (!element) return
      elementScroll(offset, options, instance)
      const actualOffset = instance.options.horizontal
        ? element.scrollLeft * (instance.options.isRtl ? -1 : 1)
        : element.scrollTop
      if (Math.abs(actualOffset - offset) > 1) {
        element.dispatchEvent(new Event('scroll'))
      }
    })
    pendingReconnectScrollRafs.set(instance, rafId)
    return
  }

  elementScroll(offset, options, instance)
}

function readNonZeroElementRect(element: Element): Rect | null {
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 && rect.height <= 0) return null
  return { width: rect.width, height: rect.height }
}

// Skip synchronous offsetWidth/offsetHeight layout reads on Activity reappear when a valid size is already cached.
function observeDynamicVirtualListElementRect<TScrollElement extends Element, TItemElement extends Element>(
  instance: Virtualizer<TScrollElement, TItemElement>,
  cb: (rect: Rect) => void
): (() => void) | undefined {
  const element = instance.scrollElement
  if (!element) return undefined

  const cached = cachedElementRects.get(element)
  if (cached) {
    cb(cached)
  } else {
    const initial = readNonZeroElementRect(element)
    if (initial) {
      cachedElementRects.set(element, initial)
      cb(initial)
    }
  }

  let rafId = 0
  let pendingRect: Rect | null = null

  const flush = () => {
    rafId = 0
    if (!pendingRect) return
    const next = pendingRect
    pendingRect = null
    cachedElementRects.set(element, next)
    cb(next)
  }

  const ResizeObserverCtor = element.ownerDocument?.defaultView?.ResizeObserver ?? globalThis.ResizeObserver
  if (!ResizeObserverCtor) {
    return () => {
      cancelPendingReconnectScroll(instance)
    }
  }

  const observer = new ResizeObserverCtor((entries) => {
    const entry = entries[entries.length - 1]
    const boxSize = entry?.borderBoxSize?.[0] ?? entry?.contentBoxSize?.[0]
    const width = boxSize ? boxSize.inlineSize : (entry?.contentRect.width ?? 0)
    const height = boxSize ? boxSize.blockSize : (entry?.contentRect.height ?? 0)
    if (width <= 0 && height <= 0) return

    const prev = cachedElementRects.get(element)
    if (prev && prev.width === width && prev.height === height) return

    pendingRect = { width, height }
    if (rafId === 0) {
      rafId = requestAnimationFrame(flush)
    }
  })

  observer.observe(element)
  return () => {
    cancelPendingReconnectScroll(instance)
    if (rafId !== 0) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    observer.disconnect()
  }
}

type InheritedVirtualizerOptions = Partial<
  Omit<
    VirtualizerOptions<HTMLDivElement, Element>,
    | 'count' // determined by items.length
    | 'getScrollElement' // determined by internal scrollerRef
    | 'estimateSize' // promoted to a required prop
    | 'rangeExtractor' // isSticky provides a simpler abstraction
  >
>

type DynamicVirtualListScrollerProps = Omit<
  React.HTMLAttributes<HTMLDivElement>,
  'children' | 'className' | 'onScroll' | 'ref' | 'role' | 'style'
> & {
  [key: `data-${string}`]: string | number | boolean | undefined
}

export interface DynamicVirtualListRef {
  /** Resets any prev item measurements. */
  measure: () => void
  /** Returns the scroll element for the virtualizer. */
  scrollElement: () => HTMLDivElement | null
  /** Scrolls the virtualizer to the pixel offset provided. */
  scrollToOffset: (offset: number, options?: ScrollToOptions) => void
  /** Scrolls the virtualizer to the items of the index provided. */
  scrollToIndex: (index: number, options?: ScrollToOptions) => void
  /** Resizes an item. */
  resizeItem: (index: number, size: number) => void
  /** Returns the total size in pixels for the virtualized items. */
  getTotalSize: () => number
  /** Returns the virtual items for the current state of the virtualizer. */
  getVirtualItems: () => VirtualItem[]
  /** Returns the virtual row indexes for the current state of the virtualizer. */
  getVirtualIndexes: () => number[]
}

export interface DynamicVirtualListProps<T> extends InheritedVirtualizerOptions {
  ref?: React.Ref<DynamicVirtualListRef>

  /** Use an ancestor as the scroll viewport instead of creating a nested scroller. */
  externalScrollElement?: HTMLDivElement | null

  /**
   * List data
   */
  list: T[]

  /**
   * List item renderer function
   */
  children: (item: T, index: number) => React.ReactNode

  /**
   * List size (height or width, default is 100%)
   */
  size?: string | number

  /**
   * List item size estimator function (initial estimation)
   */
  estimateSize: (index: number) => number

  /**
   * Sticky item predicate, cannot be used with rangeExtractor
   */
  isSticky?: (index: number) => boolean

  /** Opaque surface behind a pinned item. Defaults to the card color. */
  stickyItemBackground?: string

  /** Leave sticky rows transparent until they are pinned. */
  stickyItemBackgroundOnlyWhenStuck?: boolean

  /** Item indexes that must remain mounted outside the visible range. */
  keepMountedIndexes?: readonly number[]

  /**
   * Get the depth/level of an item for hierarchical sticky positioning
   * Used with isSticky to determine ancestor relationships
   */
  getItemDepth?: (index: number) => number

  /**
   * Range extractor function, cannot be used with isSticky
   */
  rangeExtractor?: (range: Range) => number[]

  /**
   * List item container style
   */
  itemContainerStyle?: React.CSSProperties

  /**
   * Scroll container style
   */
  scrollerStyle?: React.CSSProperties

  /** Layout classes for the scroll area root. */
  scrollAreaClassName?: string

  /** Content spacing inside the scroll boundary. */
  contentProps?: React.ComponentProps<typeof ScrollArea>['contentProps']

  scrollHideDelay?: number

  /**
   * Scroll container role
   */
  role?: React.AriaRole

  /**
   * Exposes the internal scroll container DOM node.
   */
  scrollElementRef?: React.Ref<HTMLDivElement>

  /**
   * Additional attributes for the internal scroll container.
   */
  scrollerProps?: DynamicVirtualListScrollerProps

  /**
   * Hide the scrollbar automatically when scrolling is stopped
   */
  autoHideScrollbar?: boolean

  /**
   * Header content to display above the list
   */
  header?: React.ReactNode

  /**
   * Additional CSS class name for the container
   */
  className?: string

  /**
   * Scroll handler for the internal scroll container
   */
  onScroll?: React.UIEventHandler<HTMLDivElement>
}

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null) {
  if (!ref) return
  if (typeof ref === 'function') {
    ref(value)
    return
  }
  ref.current = value
}

function DynamicVirtualList<T>(props: DynamicVirtualListProps<T>) {
  const {
    ref,
    externalScrollElement,
    list,
    children,
    size,
    estimateSize,
    isSticky,
    stickyItemBackground = 'var(--card)',
    stickyItemBackgroundOnlyWhenStuck = false,
    keepMountedIndexes = [],
    getItemDepth,
    rangeExtractor: customRangeExtractor,
    itemContainerStyle,
    scrollerStyle,
    scrollAreaClassName,
    contentProps,
    scrollHideDelay = 2000,
    role = 'region',
    scrollElementRef,
    scrollerProps,
    autoHideScrollbar = false,
    header,
    className,
    onScroll,
    ...restOptions
  } = props

  const internalScrollerRef = useRef<HTMLDivElement>(null)
  const setScrollerRef = useCallback(
    (node: HTMLDivElement | null) => {
      internalScrollerRef.current = node
      assignRef(scrollElementRef, node)
    },
    [scrollElementRef]
  )

  const contentRef = useRef<HTMLDivElement>(null)
  const hasMeasuredScrollMarginRef = useRef(false)
  const [contentScrollMargin, setContentScrollMargin] = useState(0)
  const usesExternalScroll = externalScrollElement !== undefined
  const measuresContentOffset = usesExternalScroll || contentProps !== undefined
  const horizontal = restOptions.horizontal
  const scrollMargin = usesExternalScroll ? contentScrollMargin : (restOptions.scrollMargin ?? contentScrollMargin)

  useEffect(() => {
    const content = contentRef.current
    const scrollElement = usesExternalScroll ? externalScrollElement : internalScrollerRef.current
    if (!measuresContentOffset) {
      hasMeasuredScrollMarginRef.current = false
      setContentScrollMargin(0)
      return undefined
    }
    if (!scrollElement || !content) return undefined

    const measureScrollMargin = () => {
      const contentRect = content.getBoundingClientRect()
      const scrollRect = scrollElement.getBoundingClientRect()
      // Preserve measured offset while hidden under React <Activity mode="hidden">.
      if (
        hasMeasuredScrollMarginRef.current &&
        contentRect.width === 0 &&
        contentRect.height === 0 &&
        scrollRect.width === 0 &&
        scrollRect.height === 0
      ) {
        return
      }
      const nextMargin = horizontal
        ? contentRect.left - scrollRect.left + scrollElement.scrollLeft - scrollElement.clientLeft
        : contentRect.top - scrollRect.top + scrollElement.scrollTop - scrollElement.clientTop
      hasMeasuredScrollMarginRef.current = true
      setContentScrollMargin((prev) => (prev === nextMargin ? prev : nextMargin))
    }

    let frameId: number | null = null
    const scheduleMeasureScrollMargin = () => {
      if (frameId !== null) return
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        measureScrollMargin()
      })
    }

    if (!hasMeasuredScrollMarginRef.current) {
      measureScrollMargin()
    }
    const observer = new ResizeObserver(scheduleMeasureScrollMargin)
    // Preceding siblings can move the list without resizing a min-height ancestor;
    // content's own size changes do not move its offset inside scrollElement.
    for (let sibling = content.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      observer.observe(sibling)
    }
    for (let element: HTMLElement | null = content.parentElement; element; element = element.parentElement) {
      observer.observe(element)
      if (element === scrollElement) break
      for (let sibling = element.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        observer.observe(sibling)
      }
    }
    return () => {
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId)
      }
      observer.disconnect()
    }
  }, [
    externalScrollElement,
    usesExternalScroll,
    horizontal,
    isSticky,
    header,
    measuresContentOffset,
    contentProps?.className,
    contentProps?.style
  ])

  const activeStickyIndexesRef = useRef<number[]>([])

  const stickyMeta = useMemo(() => {
    if (!isSticky) {
      return {
        indexes: [] as number[],
        indexSet: new Set<number>(),
        sectionEndByIndex: new Map<number, number>(),
        maxDepth: 0
      }
    }

    const indexes: number[] = []
    const indexSet = new Set<number>()
    const sectionEndByIndex = new Map<number, number>()
    let maxDepth = 0

    if (getItemDepth) {
      const openStack: Array<{ index: number; depth: number }> = []
      for (let index = 0; index < list.length; index++) {
        const depth = getItemDepth(index) ?? 0
        while (openStack.length > 0 && depth <= openStack[openStack.length - 1].depth) {
          const closed = openStack.pop()!
          sectionEndByIndex.set(closed.index, index)
        }
        if (isSticky(index)) {
          indexes.push(index)
          indexSet.add(index)
          if (depth > maxDepth) maxDepth = depth
          openStack.push({ index, depth })
        }
      }
      for (const remaining of openStack) {
        sectionEndByIndex.set(remaining.index, list.length)
      }
    } else {
      for (let index = 0; index < list.length; index++) {
        if (isSticky(index)) {
          if (indexes.length > 0) {
            sectionEndByIndex.set(indexes[indexes.length - 1], index)
          }
          indexes.push(index)
          indexSet.add(index)
        }
      }
      if (indexes.length > 0) {
        sectionEndByIndex.set(indexes[indexes.length - 1], list.length)
      }
    }

    return { indexes, indexSet, sectionEndByIndex, maxDepth }
  }, [list, isSticky, getItemDepth])

  const internalStickyRangeExtractor = useCallback(
    (range: Range) => {
      const activeStickies: number[] = []

      for (const stickyIndex of stickyMeta.indexes) {
        if (stickyIndex >= range.startIndex) break
        const sectionEnd = stickyMeta.sectionEndByIndex.get(stickyIndex) ?? list.length
        if (sectionEnd > range.startIndex) {
          activeStickies.push(stickyIndex)
        }
      }

      // Update the ref with current active stickies
      activeStickyIndexesRef.current = activeStickies

      // Merge the active sticky indexes and the default range extractor
      const next = new Set([...activeStickyIndexesRef.current, ...defaultRangeExtractor(range)])

      // Sort the set to maintain proper order
      return [...next].sort((a, b) => a - b)
    },
    [stickyMeta, list.length]
  )

  const baseRangeExtractor = customRangeExtractor ?? (isSticky ? internalStickyRangeExtractor : undefined)
  const rangeExtractorWithKeptIndexes = useCallback(
    (range: Range) => {
      const extracted = baseRangeExtractor?.(range) ?? defaultRangeExtractor(range)
      return [
        ...new Set([...extracted, ...keepMountedIndexes.filter((index) => index >= 0 && index < list.length)])
      ].sort((a, b) => a - b)
    },
    [baseRangeExtractor, keepMountedIndexes, list.length]
  )
  const resolvedRangeExtractor = keepMountedIndexes.length > 0 ? rangeExtractorWithKeptIndexes : baseRangeExtractor

  const virtualizer = useVirtualizer({
    ...restOptions,
    count: list.length,
    getScrollElement: () => (usesExternalScroll ? externalScrollElement : internalScrollerRef.current),
    scrollMargin,
    estimateSize,
    rangeExtractor: resolvedRangeExtractor,
    observeElementRect: restOptions.observeElementRect ?? observeDynamicVirtualListElementRect,
    scrollToFn: restOptions.scrollToFn ?? scrollDynamicVirtualListElement
  })
  const previousListLengthRef = useRef(list.length)

  useLayoutEffect(() => {
    const wasEmpty = previousListLengthRef.current === 0
    previousListLengthRef.current = list.length

    if (wasEmpty && list.length > 0) {
      virtualizer.measure()
    }
  }, [list.length, virtualizer])

  useImperativeHandle(
    ref,
    () => ({
      measure: () => virtualizer.measure(),
      scrollElement: () => virtualizer.scrollElement,
      scrollToOffset: (offset, options) => virtualizer.scrollToOffset(offset, options),
      scrollToIndex: (index, options) => virtualizer.scrollToIndex(index, options),
      resizeItem: (index, size) => virtualizer.resizeItem(index, size),
      getTotalSize: () => virtualizer.getTotalSize(),
      getVirtualItems: () => virtualizer.getVirtualItems(),
      getVirtualIndexes: () => virtualizer.getVirtualIndexes()
    }),
    [virtualizer]
  )

  const virtualItems = virtualizer.getVirtualItems()
  const totalSize = virtualizer.getTotalSize()
  const maxStickyDepth = stickyMeta.maxDepth
  const activeStickySet = new Set(activeStickyIndexesRef.current)
  const virtualItemsByIndex = new Map<number, VirtualItem>()
  for (const item of virtualItems) {
    virtualItemsByIndex.set(item.index, item)
  }
  const measurementsCache = virtualizer.measurementsCache
  const resolveItemSize = (index: number) =>
    virtualItemsByIndex.get(index)?.size ?? measurementsCache?.[index]?.size ?? estimateSize(index)
  const resolveSectionEndOffset = (stickyIndex: number, naturalOffset: number, itemSize: number) => {
    const endIndex = stickyMeta.sectionEndByIndex.get(stickyIndex) ?? list.length
    if (endIndex >= list.length) {
      return totalSize
    }
    const cachedEndStart = measurementsCache?.[endIndex]?.start
    if (cachedEndStart !== undefined) {
      return cachedEndStart - scrollMargin
    }
    const mountedEndStart = virtualItemsByIndex.get(endIndex)?.start
    if (mountedEndStart !== undefined) {
      return mountedEndStart - scrollMargin
    }
    let offset = naturalOffset + itemSize
    for (let i = stickyIndex + 1; i < endIndex; i++) {
      offset += resolveItemSize(i)
    }
    return offset
  }
  const hasFixedItemSize = horizontal
    ? itemContainerStyle?.width !== undefined
    : itemContainerStyle?.height !== undefined
  const measureItemElement = hasFixedItemSize ? undefined : virtualizer.measureElement

  const viewportProps = {
    ...scrollerProps,
    ref: setScrollerRef,
    className: cn('dynamic-virtual-list', isSticky && 'isolate', className),
    role,
    onScroll,
    style: scrollerStyle
  }

  const content = (
    <>
      {header}
      <div
        ref={contentRef}
        style={{
          position: 'relative',
          width: horizontal ? `${totalSize}px` : '100%',
          height: !horizontal ? `${totalSize}px` : '100%'
        }}>
        {virtualItems.map((virtualItem) => {
          const isItemSticky = stickyMeta.indexSet.has(virtualItem.index)
          const isItemActiveSticky = isItemSticky && activeStickySet.has(virtualItem.index)

          const isItemClamped =
            isItemSticky && (isItemActiveSticky || virtualItem.index >= (virtualizer.range?.startIndex ?? 0))
          const paintOnlyWhenStuck = isItemClamped && stickyItemBackgroundOnlyWhenStuck
          const depth = getItemDepth?.(virtualItem.index) ?? 0
          const zIndex = isItemSticky ? 1 + maxStickyDepth - depth : 0
          const naturalOffset = virtualItem.start - scrollMargin

          if (isItemClamped) {
            let stickyOffset = 0
            if (getItemDepth && depth > 0) {
              for (const index of stickyMeta.indexes) {
                if (index >= virtualItem.index) break
                const sectionEnd = stickyMeta.sectionEndByIndex.get(index) ?? list.length
                if (sectionEnd > virtualItem.index) {
                  stickyOffset += resolveItemSize(index)
                }
              }
            }

            const sectionEndOffset = resolveSectionEndOffset(virtualItem.index, naturalOffset, virtualItem.size)
            const sectionSize = Math.max(virtualItem.size, sectionEndOffset - naturalOffset)

            // Bound each sticky row to its own section box so native sticky pushes it out before the next section arrives.
            const wrapperStyle: React.CSSProperties = {
              position: 'absolute',
              pointerEvents: 'none',
              zIndex,
              ...(horizontal
                ? { top: 0, bottom: 0, left: naturalOffset, width: sectionSize }
                : { left: 0, right: 0, top: naturalOffset, height: sectionSize })
            }

            const stickyStyle: React.CSSProperties = {
              ...itemContainerStyle,
              position: 'sticky',
              top: horizontal ? 0 : stickyOffset,
              left: horizontal ? stickyOffset : 0,
              zIndex,
              pointerEvents: 'auto',
              ...(paintOnlyWhenStuck
                ? { containerType: 'scroll-state', '--sticky-item-background': stickyItemBackground }
                : { backgroundColor: stickyItemBackground }),
              ...(horizontal
                ? { height: '100%', width: itemContainerStyle?.width ?? 'max-content' }
                : { width: '100%' })
            }

            return (
              <div key={virtualItem.key} style={wrapperStyle}>
                <div
                  data-index={virtualItem.index}
                  ref={measureItemElement}
                  style={stickyStyle}
                  className={
                    paintOnlyWhenStuck
                      ? cn(
                          'bg-(--sticky-item-background) supports-[container-type:scroll-state]:bg-transparent before:pointer-events-none before:absolute before:-z-10',
                          horizontal
                            ? 'before:inset-y-0 before:right-0 before:-left-px [@container_scroll-state(stuck:left)]:before:bg-(--sticky-item-background)'
                            : 'before:inset-x-0 before:-top-px before:bottom-0 [@container_scroll-state(stuck:top)]:before:bg-(--sticky-item-background)'
                        )
                      : undefined
                  }>
                  {children(list[virtualItem.index], virtualItem.index)}
                </div>
              </div>
            )
          }

          // Check if this item is visually covered by sticky items
          // If covered, disable pointer events to prevent hover/click bleeding through
          const isCoveredBySticky = (() => {
            if (!activeStickyIndexesRef.current.length) return false

            const itemVisualTop = virtualItem.start
            let totalStickyHeight = 0
            for (const stickyIdx of activeStickyIndexesRef.current) {
              totalStickyHeight += estimateSize(stickyIdx)
            }

            return itemVisualTop < totalStickyHeight
          })()

          const style: React.CSSProperties = {
            ...itemContainerStyle,
            position: 'absolute',
            top: 0,
            left: 0,
            zIndex,
            pointerEvents: isCoveredBySticky ? 'none' : 'auto',
            ...(horizontal
              ? {
                  transform: `translateX(${naturalOffset}px)`,
                  height: '100%'
                }
              : {
                  transform: `translateY(${naturalOffset}px)`,
                  width: '100%'
                })
          }

          return (
            <div key={virtualItem.key} data-index={virtualItem.index} ref={measureItemElement} style={style}>
              {children(list[virtualItem.index], virtualItem.index)}
            </div>
          )
        })}
      </div>
    </>
  )

  if (usesExternalScroll) {
    return (
      <div {...viewportProps} style={{ ...scrollerStyle, overflow: 'visible' }}>
        {contentProps ? <div {...contentProps}>{content}</div> : content}
      </div>
    )
  }

  return (
    <ScrollArea
      className={scrollAreaClassName}
      style={{
        ...(horizontal ? { width: size ?? '100%' } : { height: size ?? '100%' }),
        pointerEvents: scrollerStyle?.pointerEvents
      }}
      orientation={horizontal ? 'horizontal' : scrollerStyle?.overflowX === 'auto' ? 'both' : 'vertical'}
      type={autoHideScrollbar ? 'scroll' : 'auto'}
      scrollHideDelay={scrollHideDelay}
      viewportProps={viewportProps}
      contentProps={{ ...contentProps, className: cn(horizontal && 'h-full', contentProps?.className) }}>
      {content}
    </ScrollArea>
  )
}

const MemoizedDynamicVirtualList = memo(DynamicVirtualList) as <T>(
  props: DynamicVirtualListProps<T>
) => React.ReactElement

export default MemoizedDynamicVirtualList
