import { useVirtualizer } from '@tanstack/react-virtual'
import {
  type ComponentPropsWithoutRef,
  isValidElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  use,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'

import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@cherrystudio/ui/components/primitives/dialog'
import { FloatingSurface } from '@cherrystudio/ui/components/primitives/floating-surface'
import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui/components/primitives/popover'
import { usePortalContainer } from '@cherrystudio/ui/components/primitives/portal-container'
import { ScrollArea } from '@cherrystudio/ui/components/primitives/scroll-area'
import { Switch } from '@cherrystudio/ui/components/primitives/switch'
import { useExitPresence } from '@cherrystudio/ui/hooks/use-exit-presence'
import { cn } from '@cherrystudio/ui/lib/utils'

import {
  SelectorContext,
  type SelectorItemMeta,
  SelectorLayoutContext,
  SelectorOptionContext,
  type SelectorPresentation,
  SelectorSurfaceContext,
  type SelectorSurfaceRegistry,
  useOptionalSelectorLayout,
  useSelector,
  useSelectorChromeRef
} from './selector-context'
import { SelectorSearch } from './selector-search'

/**
 * Use `lazy-keep` only for high-frequency popovers where remounting list state is noticeably costly.
 * Low-frequency selectors should keep the default `destroy` behavior.
 */
export type SelectorMountStrategy = 'destroy' | 'lazy-keep'

export const DEFAULT_SELECTOR_CONTENT_HEIGHT = 344
const DEFAULT_COLLISION_PADDING = 12
const DEFAULT_MAX_LIST_HEIGHT = 288
const DEFAULT_ITEM_HEIGHT = 32
const DEFAULT_OVERSCAN = 8
const SELECTOR_EXIT_DURATION_MS = 120

function parsePixelValue(value: string | null | undefined) {
  if (!value) return undefined
  const match = value.trim().match(/^(-?\d+(?:\.\d+)?)px$/)
  if (!match) return undefined
  const parsed = Number.parseFloat(match[1])
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function parseCssSize(value: number | string | undefined) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined
  }
  return parsePixelValue(value)
}

function toCssSize(value: number | string | undefined) {
  return typeof value === 'number' ? `${value}px` : value
}

function getAvailableSurfaceHeight(element: HTMLElement, contentHeight?: number | string) {
  const styles = window.getComputedStyle(element)
  const parentStyles = element.parentElement ? window.getComputedStyle(element.parentElement) : null
  const heightCandidates = [
    parsePixelValue(styles.getPropertyValue('--radix-popover-content-available-height')),
    parsePixelValue(styles.getPropertyValue('--radix-popper-available-height')),
    parsePixelValue(parentStyles?.getPropertyValue('--radix-popper-available-height')),
    parsePixelValue(styles.maxHeight),
    parseCssSize(contentHeight)
  ].filter((height): height is number => height !== undefined)

  return heightCandidates.length > 0 ? Math.min(...heightCandidates) : undefined
}

function createLocalPortalContainer() {
  if (typeof document === 'undefined') return null
  const element = document.createElement('div')
  element.dataset.selectorPortal = 'true'
  element.style.display = 'contents'
  return element
}

function getWheelDeltaY(event: WheelEvent, el: HTMLElement) {
  if (event.deltaMode === 1) return event.deltaY * 16
  if (event.deltaMode === 2) return event.deltaY * el.clientHeight
  return event.deltaY
}

function useModalPopoverWheel(el: HTMLDivElement | null) {
  // Radix modal Dialogs install react-remove-scroll on body, swallowing wheel events inside portaled popovers.
  useEffect(() => {
    if (!el) return
    const handleWheel = (e: WheelEvent) => {
      if (el.scrollHeight <= el.clientHeight) return
      e.preventDefault()
      e.stopPropagation()
      el.scrollTop += getWheelDeltaY(e, el)
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [el])
}

export interface SelectorRootProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  value?: string | null
  onValueChange?: (value: string) => void
  children: ReactNode
}

function useSelectorRootState(
  presentation: SelectorPresentation,
  { open: openProp, onOpenChange, value = null, onValueChange }: Omit<SelectorRootProps, 'children'>
) {
  const [internalOpen, setInternalOpen] = useState(false)
  const open = openProp ?? internalOpen
  const setOpen = useCallback(
    (next: boolean) => {
      if (openProp === undefined) setInternalOpen(next)
      onOpenChange?.(next)
    },
    [openProp, onOpenChange]
  )

  const listboxId = useId()
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const searchAutoFocusRef = useRef(true)
  const listRef = useRef<HTMLDivElement | null>(null)
  const scrollToIndexRef = useRef<((index: number) => void) | null>(null)
  const localPortalRootRef = useRef<HTMLDivElement | null>(null)
  const [localPortalContainer] = useState(createLocalPortalContainer)
  const pagePortalContainer = usePortalContainer()
  const [items, setItems] = useState<readonly SelectorItemMeta[]>([])
  const [activeIndex, setActiveIndexState] = useState(-1)
  const activeItemIdRef = useRef<string | undefined>(undefined)
  activeItemIdRef.current = activeIndex >= 0 ? items[activeIndex]?.id : undefined
  const wasOpenRef = useRef(false)
  const shouldScrollActiveRef = useRef(false)

  useLayoutEffect(() => {
    const root = localPortalRootRef.current
    if (!root || !localPortalContainer || pagePortalContainer) return undefined
    root.appendChild(localPortalContainer)
    return () => {
      if (localPortalContainer.parentElement === root) {
        root.removeChild(localPortalContainer)
      }
    }
  }, [localPortalContainer, pagePortalContainer])

  const registerItems = useCallback((nextItems: readonly SelectorItemMeta[]) => {
    setItems((prev) => {
      if (
        prev.length === nextItems.length &&
        prev.every((entry, idx) => entry.id === nextItems[idx]?.id && entry.disabled === nextItems[idx]?.disabled)
      ) {
        return prev
      }
      return nextItems
    })
  }, [])

  const registerScrollToIndex = useCallback((fn: ((index: number) => void) | null) => {
    scrollToIndexRef.current = fn
  }, [])

  const setActiveIndex = useCallback((index: number, scroll = false) => {
    if (scroll) shouldScrollActiveRef.current = true
    setActiveIndexState(index)
  }, [])

  const firstEnabledIndex = useMemo(() => items.findIndex((it) => !it.disabled), [items])

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      shouldScrollActiveRef.current = false
      setActiveIndexState(-1)
      return
    }
    const justOpened = !wasOpenRef.current
    wasOpenRef.current = true
    if (!justOpened && activeItemIdRef.current !== undefined) {
      const existingIdx = items.findIndex((it) => it.id === activeItemIdRef.current && !it.disabled)
      if (existingIdx >= 0) {
        setActiveIndexState(existingIdx)
        return
      }
    }
    const selectedIdx = value ? items.findIndex((it) => it.id === value && !it.disabled) : -1
    if (justOpened && selectedIdx >= 0) shouldScrollActiveRef.current = true
    setActiveIndexState(selectedIdx >= 0 ? selectedIdx : firstEnabledIndex)
  }, [open, items, firstEnabledIndex, value])

  useEffect(() => {
    if (!shouldScrollActiveRef.current || activeIndex < 0) return
    shouldScrollActiveRef.current = false
    if (scrollToIndexRef.current) {
      scrollToIndexRef.current(activeIndex)
      return
    }
    const item = items[activeIndex]
    if (!item) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-option-id="${CSS.escape(item.id)}"]`)
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, items])

  const step = useCallback(
    (from: number, direction: 1 | -1): number => {
      if (items.length === 0) return -1
      const total = items.length
      let i = from
      for (let n = 0; n < total; n++) {
        i = (i + direction + total) % total
        if (!items[i]?.disabled) return i
      }
      return -1
    },
    [items]
  )

  const selectValue = useCallback(
    (id: string) => {
      const match = items.find((item) => item.id === id)
      if (match?.disabled) return
      onValueChange?.(id)
      setOpen(false)
    },
    [items, onValueChange, setOpen]
  )

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      // Custom-body selectors that do not register items manage their own keyboard navigation.
      if (items.length === 0) return
      // IME composing: ignore Enter while confirming CJK candidates.
      // oxlint-disable-next-line no-deprecated
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      const target = event.target as HTMLElement | null
      const isSearchInput = Boolean(target && target === searchInputRef.current)
      const isListbox = Boolean(target && target === listRef.current)
      if (!isSearchInput && !isListbox) {
        // Never intercept keys from buttons, switches, or nested controls (e.g. Clear button, footer Switch, row menus).
        if (
          target?.closest(
            'button, a, input, textarea, select, [role="button"], [role="switch"], [role="menuitem"], [role="checkbox"]'
          )
        ) {
          return
        }
      }
      switch (event.key) {
        case 'ArrowDown': {
          event.preventDefault()
          setActiveIndex(step(activeIndex < 0 ? -1 : activeIndex, 1), true)
          return
        }
        case 'ArrowUp': {
          event.preventDefault()
          setActiveIndex(step(activeIndex < 0 ? items.length : activeIndex, -1), true)
          return
        }
        case 'Home': {
          event.preventDefault()
          setActiveIndex(step(-1, 1), true)
          return
        }
        case 'End': {
          event.preventDefault()
          setActiveIndex(step(0, -1), true)
          return
        }
        case 'Enter': {
          if (activeIndex < 0) return
          const item = items[activeIndex]
          if (!item || item.disabled) return
          event.preventDefault()
          selectValue(item.id)
          return
        }
      }
    },
    [activeIndex, items, selectValue, setActiveIndex, step]
  )

  const activeOptionDomId =
    activeIndex >= 0 && items[activeIndex] ? `${listboxId}-opt-${items[activeIndex].id}` : undefined

  const contextValue = useMemo(
    () => ({
      state: { open, presentation, selectedValue: value, activeIndex, activeOptionDomId, items },
      actions: { setOpen, selectValue, setActiveIndex, registerItems, registerScrollToIndex, handleKeyDown },
      meta: { listboxId, searchInputRef, searchAutoFocusRef, listRef, localPortalContainer }
    }),
    [
      open,
      presentation,
      value,
      activeIndex,
      activeOptionDomId,
      items,
      setOpen,
      selectValue,
      setActiveIndex,
      registerItems,
      registerScrollToIndex,
      handleKeyDown,
      listboxId,
      localPortalContainer
    ]
  )

  return { open, setOpen, localPortalRootRef, contextValue }
}

/** Explicit Popover selector root. */
export function SelectorRoot({ children, ...rest }: SelectorRootProps) {
  const { open, setOpen, localPortalRootRef, contextValue } = useSelectorRootState('popover', rest)
  return (
    <div ref={localPortalRootRef} className="contents" data-selector-root="true">
      <SelectorContext value={contextValue}>
        <Popover open={open} onOpenChange={setOpen}>
          {children}
        </Popover>
      </SelectorContext>
    </div>
  )
}

export type SelectorDialogRootProps = SelectorRootProps

/** Explicit Dialog selector root sharing the same SelectorContext contract as Selector.Root. */
export function SelectorDialogRoot({ children, ...rest }: SelectorDialogRootProps) {
  const { open, setOpen, localPortalRootRef, contextValue } = useSelectorRootState('dialog', rest)
  return (
    <div ref={localPortalRootRef} className="contents" data-selector-root="true">
      <SelectorContext value={contextValue}>
        <Dialog open={open} onOpenChange={setOpen}>
          {children}
        </Dialog>
      </SelectorContext>
    </div>
  )
}

export interface SelectorTriggerProps {
  children: ReactNode
  disabled?: boolean
}

export function SelectorTrigger({ children, disabled }: SelectorTriggerProps) {
  const { state } = useSelector()
  const triggerNode = isValidElement(children) ? children : <span>{children}</span>

  if (state.presentation === 'dialog') {
    return (
      <DialogTrigger asChild disabled={disabled}>
        {triggerNode}
      </DialogTrigger>
    )
  }

  return (
    <PopoverTrigger asChild disabled={disabled}>
      {triggerNode}
    </PopoverTrigger>
  )
}

function useSelectorSurfaceMeasurement({
  open,
  contentHeight,
  maxContentHeight
}: {
  open: boolean
  contentHeight?: number | string
  maxContentHeight?: number | string
}) {
  const contentRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const chromeElementsRef = useRef(new Set<HTMLElement>())
  const observerRef = useRef<ResizeObserver | null>(null)
  const measureFrameRef = useRef<number | null>(null)
  const [contentElement, setContentElementState] = useState<HTMLDivElement | null>(null)
  const [availableListHeight, setAvailableListHeight] = useState<number | undefined>(undefined)

  const measureAvailableListHeight = useCallback(() => {
    const contentEl = contentRef.current
    if (!contentEl) {
      setAvailableListHeight(undefined)
      return
    }

    const availableHeight = getAvailableSurfaceHeight(contentEl, contentHeight)
    if (!availableHeight) {
      setAvailableListHeight(undefined)
      return
    }

    const contentStyles = window.getComputedStyle(contentEl)
    const panelStyles = panelRef.current ? window.getComputedStyle(panelRef.current) : null
    const verticalPadding =
      (parsePixelValue(contentStyles.paddingTop) ?? 0) +
      (parsePixelValue(contentStyles.paddingBottom) ?? 0) +
      (parsePixelValue(panelStyles?.paddingTop) ?? 0) +
      (parsePixelValue(panelStyles?.paddingBottom) ?? 0)

    let chromeHeight = 0
    chromeElementsRef.current.forEach((el) => {
      chromeHeight += el.getBoundingClientRect().height
    })

    const nextListHeight = Math.max(0, Math.floor(availableHeight - chromeHeight - verticalPadding))
    setAvailableListHeight((prev) => (prev === nextListHeight ? prev : nextListHeight))
  }, [contentHeight])

  const scheduleMeasure = useCallback(() => {
    if (!open) return
    if (measureFrameRef.current !== null) {
      window.cancelAnimationFrame(measureFrameRef.current)
    }
    measureFrameRef.current = window.requestAnimationFrame(() => {
      measureFrameRef.current = null
      measureAvailableListHeight()
    })
  }, [measureAvailableListHeight, open])

  const setContentElement = useCallback(
    (node: HTMLDivElement | null) => {
      if (contentRef.current && contentRef.current !== node) {
        observerRef.current?.unobserve(contentRef.current)
      }
      contentRef.current = node
      setContentElementState(node)
      if (node) observerRef.current?.observe(node)
      scheduleMeasure()
    },
    [scheduleMeasure]
  )

  const setPanelElement = useCallback(
    (node: HTMLDivElement | null) => {
      if (panelRef.current && panelRef.current !== node) {
        observerRef.current?.unobserve(panelRef.current)
      }
      panelRef.current = node
      if (node) observerRef.current?.observe(node)
      scheduleMeasure()
    },
    [scheduleMeasure]
  )

  const setBodyElement = useCallback(
    (node: HTMLDivElement | null) => {
      if (bodyRef.current && bodyRef.current !== node) {
        observerRef.current?.unobserve(bodyRef.current)
      }
      bodyRef.current = node
      if (node) observerRef.current?.observe(node)
      scheduleMeasure()
    },
    [scheduleMeasure]
  )

  const registerChrome = useCallback(
    (node: HTMLElement | null, previous: HTMLElement | null) => {
      if (previous && previous !== node) {
        chromeElementsRef.current.delete(previous)
        observerRef.current?.unobserve(previous)
      }
      if (node) {
        chromeElementsRef.current.add(node)
        observerRef.current?.observe(node)
      }
      scheduleMeasure()
    },
    [scheduleMeasure]
  )

  useLayoutEffect(() => {
    if (!open) {
      setAvailableListHeight(undefined)
      return undefined
    }

    measureAvailableListHeight()

    if (typeof ResizeObserver === 'undefined') return undefined

    const observer = new ResizeObserver(measureAvailableListHeight)
    observerRef.current = observer

    const observed: HTMLElement[] = []
    if (contentRef.current) observed.push(contentRef.current)
    if (panelRef.current) observed.push(panelRef.current)
    if (bodyRef.current) observed.push(bodyRef.current)
    chromeElementsRef.current.forEach((el) => observed.push(el))
    observed.forEach((el) => observer.observe(el))

    window.addEventListener('resize', measureAvailableListHeight)
    return () => {
      if (measureFrameRef.current !== null) {
        window.cancelAnimationFrame(measureFrameRef.current)
        measureFrameRef.current = null
      }
      observer.disconnect()
      if (observerRef.current === observer) observerRef.current = null
      window.removeEventListener('resize', measureAvailableListHeight)
    }
  }, [contentHeight, maxContentHeight, measureAvailableListHeight, open])

  useLayoutEffect(
    () => () => {
      if (measureFrameRef.current !== null) {
        window.cancelAnimationFrame(measureFrameRef.current)
        measureFrameRef.current = null
      }
    },
    []
  )

  const surfaceRegistry = useMemo<SelectorSurfaceRegistry>(
    () => ({ registerChrome, setBodyElement }),
    [registerChrome, setBodyElement]
  )

  return {
    contentElement,
    availableListHeight,
    setContentElement,
    setPanelElement,
    surfaceRegistry
  }
}

export interface SelectorContentProps extends Omit<
  ComponentPropsWithoutRef<typeof PopoverContent>,
  'asChild' | 'surface'
> {
  ref?: Ref<HTMLDivElement>
  width?: number | string
  contentHeight?: number | string
  maxContentHeight?: number | string
  mountStrategy?: SelectorMountStrategy
  panelClassName?: string
}

/**
 * Explicit Popover surface for `<Selector.Root>`.
 * Splits positioning (outer bare `PopoverContent`) from visible surface and motion (inner `FloatingSurface`),
 * handles optional `lazy-keep` exit presence, and provides layout measurements via `useSelectorLayout()`.
 */
export function SelectorContent({
  ref,
  width,
  contentHeight,
  maxContentHeight,
  mountStrategy = 'destroy',
  panelClassName,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  collisionPadding = DEFAULT_COLLISION_PADDING,
  portalContainer,
  forceMount,
  hidden,
  style,
  className,
  onInteractOutside,
  onOpenAutoFocus,
  onKeyDown,
  children,
  ...rest
}: SelectorContentProps) {
  const { state, actions, meta } = useSelector()
  const pagePortalContainer = usePortalContainer()
  const { isPresent } = useExitPresence(state.open ? true : null, SELECTOR_EXIT_DURATION_MS)
  const [hasOpened, setHasOpened] = useState(state.open)
  const openedAtRef = useRef(0)

  useLayoutEffect(() => {
    if (state.open) {
      setHasOpened(true)
      openedAtRef.current = performance.now()
    }
  }, [state.open])

  const { contentElement, availableListHeight, setContentElement, setPanelElement, surfaceRegistry } =
    useSelectorSurfaceMeasurement({
      open: state.open,
      contentHeight,
      maxContentHeight
    })

  const handleContentRef = useCallback(
    (node: HTMLDivElement | null) => {
      setContentElement(node)
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref, setContentElement]
  )

  const shouldRenderContent = mountStrategy === 'lazy-keep' ? state.open || hasOpened : true
  const shouldForceMount = mountStrategy === 'lazy-keep' || forceMount ? true : undefined
  const resolvedPortalContainer = portalContainer ?? pagePortalContainer ?? meta.localPortalContainer ?? undefined
  const canRenderContent = shouldRenderContent && resolvedPortalContainer !== undefined

  const layoutValue = useMemo(
    () => ({
      availableListHeight,
      portalContainer: resolvedPortalContainer instanceof HTMLElement ? resolvedPortalContainer : null,
      contentElement
    }),
    [availableListHeight, contentElement, resolvedPortalContainer]
  )

  if (!canRenderContent) return null

  return (
    <PopoverContent
      ref={handleContentRef}
      surface="bare"
      side={side}
      align={align}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      portalContainer={resolvedPortalContainer}
      forceMount={shouldForceMount}
      hidden={mountStrategy === 'lazy-keep' && !isPresent ? true : hidden}
      inert={mountStrategy === 'lazy-keep' && !state.open ? true : undefined}
      data-selector-content="true"
      {...rest}
      style={{
        width: toCssSize(width),
        maxWidth: 'var(--radix-popover-content-available-width)',
        height: toCssSize(contentHeight),
        maxHeight: toCssSize(maxContentHeight),
        ...style
      }}
      onInteractOutside={(event) => {
        const originalEvent = event.detail?.originalEvent
        // Kept-mounted content defers dismissal to the click, so a press that opened it from outside must not close it.
        if (originalEvent && originalEvent.timeStamp < openedAtRef.current) {
          event.preventDefault()
        }
        onInteractOutside?.(event)
      }}
      onKeyDown={(event) => {
        actions.handleKeyDown(event)
        onKeyDown?.(event)
      }}
      onOpenAutoFocus={(event) => {
        if (meta.searchAutoFocusRef.current === false) {
          event.preventDefault()
        } else if (meta.searchInputRef.current) {
          event.preventDefault()
          meta.searchInputRef.current.focus()
        }
        onOpenAutoFocus?.(event)
      }}
      className={cn(
        'group/selector max-h-[var(--radix-popover-content-available-height)] w-90 overflow-visible',
        '[--selector-enter-x:0px] [--selector-enter-y:0px]',
        'data-[side=bottom]:[--selector-enter-y:-0.5rem] data-[side=top]:[--selector-enter-y:0.5rem]',
        'data-[side=left]:[--selector-enter-x:0.5rem] data-[side=right]:[--selector-enter-x:-0.5rem]',
        'data-[state=closed]:animate-selector-content-out! data-[state=open]:animate-selector-content-in!',
        'motion-reduce:animate-none! motion-reduce:data-[state=closed]:hidden',
        className
      )}>
      <SelectorSurfaceContext value={surfaceRegistry}>
        <SelectorLayoutContext value={layoutValue}>
          <FloatingSurface
            ref={setPanelElement}
            data-selector-panel="true"
            className={cn(
              'flex h-full max-h-[inherit] w-full flex-col overflow-hidden pt-1',
              'origin-(--radix-popover-content-transform-origin)',
              'group-data-[state=closed]/selector:animate-selector-panel-out group-data-[state=open]/selector:animate-selector-panel-in',
              'motion-reduce:animate-none',
              panelClassName
            )}>
            {children}
          </FloatingSurface>
        </SelectorLayoutContext>
      </SelectorSurfaceContext>
    </PopoverContent>
  )
}

export interface SelectorDialogContentProps extends Omit<
  ComponentPropsWithoutRef<typeof DialogContent>,
  'asChild' | 'surface'
> {
  ref?: Ref<HTMLDivElement>
  /** Accessible sr-only dialog title. */
  label: string
  width?: number | string
  contentHeight?: number | string
  panelClassName?: string
}

/**
 * Explicit Dialog surface for `<Selector.DialogRoot>`.
 * Renders bare `DialogContent` wrapping `FloatingSurface`, measures chrome height via `useSelectorLayout()`,
 * and exposes the dialog content node as `portalContainer` for nested hover cards or overlays.
 */
export function SelectorDialogContent({
  ref,
  label,
  width,
  contentHeight,
  panelClassName,
  style,
  className,
  onOpenAutoFocus,
  onKeyDown,
  children,
  ...rest
}: SelectorDialogContentProps) {
  const { state, actions, meta } = useSelector()
  const { contentElement, availableListHeight, setContentElement, setPanelElement, surfaceRegistry } =
    useSelectorSurfaceMeasurement({
      open: state.open,
      contentHeight
    })

  const handleContentRef = useCallback(
    (node: HTMLDivElement | null) => {
      setContentElement(node)
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref, setContentElement]
  )

  const layoutValue = useMemo(
    () => ({
      availableListHeight,
      portalContainer: contentElement,
      contentElement
    }),
    [availableListHeight, contentElement]
  )

  return (
    <DialogContent
      ref={handleContentRef}
      surface="bare"
      showCloseButton={false}
      aria-describedby={undefined}
      data-selector-content="true"
      {...rest}
      className={cn('block overflow-visible', className)}
      style={{
        width: toCssSize(width),
        maxWidth: 'calc(100vw - 32px)',
        top: 'calc(50% + var(--navbar-height, 44px) / 2)',
        height: toCssSize(contentHeight),
        maxHeight: 'calc(100dvh - var(--navbar-height, 44px) - 32px)',
        ...style
      }}
      onOpenAutoFocus={(event) => {
        if (meta.searchAutoFocusRef.current === false) {
          event.preventDefault()
        } else if (meta.searchInputRef.current) {
          event.preventDefault()
          meta.searchInputRef.current.focus()
        }
        onOpenAutoFocus?.(event)
      }}
      onKeyDown={(event) => {
        actions.handleKeyDown(event)
        onKeyDown?.(event)
      }}>
      <DialogTitle className="sr-only">{label}</DialogTitle>
      <SelectorSurfaceContext value={surfaceRegistry}>
        <SelectorLayoutContext value={layoutValue}>
          <FloatingSurface
            ref={setPanelElement}
            data-selector-panel="true"
            className={cn('flex h-full max-h-[inherit] w-full flex-col overflow-hidden pt-1', panelClassName)}>
            {children}
          </FloatingSurface>
        </SelectorLayoutContext>
      </SelectorSurfaceContext>
    </DialogContent>
  )
}

export interface SelectorFilterProps extends ComponentPropsWithoutRef<'div'> {
  ref?: Ref<HTMLDivElement>
}

/** Composable animated filter bar chrome; automatically accounted for in availableListHeight. */
export function SelectorFilter({ ref, className, children, ...rest }: SelectorFilterProps) {
  const registerChrome = useSelectorChromeRef<HTMLDivElement>()
  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      registerChrome(node)
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref, registerChrome]
  )

  return (
    <div
      ref={handleRef}
      data-slot="selector-filter"
      data-selector-chrome="filter"
      className={cn(
        'flex animate-in items-center justify-between gap-2 border-b border-border-subtle px-3 py-2 duration-150 fade-in-0 slide-in-from-top-1',
        className
      )}
      {...rest}>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{children}</div>
    </div>
  )
}

export interface SelectorMultiSelectBarProps extends Omit<ComponentPropsWithoutRef<'div'>, 'children'> {
  ref?: Ref<HTMLDivElement>
  label: ReactNode
  hint?: ReactNode
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
  switchTestId?: string
}

/** Composable multi-select toggle bar chrome; automatically accounted for in availableListHeight. */
export function SelectorMultiSelectBar({
  ref,
  label,
  hint,
  checked,
  disabled,
  onCheckedChange,
  switchTestId,
  className,
  ...rest
}: SelectorMultiSelectBarProps) {
  const registerChrome = useSelectorChromeRef<HTMLDivElement>()
  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      registerChrome(node)
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref, registerChrome]
  )

  return (
    <div
      ref={handleRef}
      data-slot="selector-multi-select"
      data-selector-chrome="multi-select"
      className={cn('flex items-center justify-between gap-3 border-b border-border px-3 py-2', className)}
      {...rest}>
      <div className="flex min-w-0 flex-1 items-center gap-1 text-[10px] text-muted-foreground">
        <span className="truncate">{label}</span>
        {hint ? <span className="truncate text-muted-foreground">{hint}</span> : null}
      </div>
      <Switch
        checked={checked}
        disabled={disabled}
        size="sm"
        data-testid={switchTestId}
        onCheckedChange={onCheckedChange}
      />
    </div>
  )
}

export interface SelectorBodyProps extends ComponentPropsWithoutRef<'div'> {
  ref?: Ref<HTMLDivElement>
}

/** Composable flex body wrapper for custom or externally virtualized selector lists. */
export function SelectorBody({ ref, className, children, ...rest }: SelectorBodyProps) {
  const surface = use(SelectorSurfaceContext)
  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      surface?.setBodyElement(node)
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref, surface]
  )

  return (
    <div
      ref={handleRef}
      data-slot="selector-body"
      data-selector-body="true"
      className={cn('min-h-0 flex-1 overflow-hidden', className)}
      {...rest}>
      {children}
    </div>
  )
}

export interface SelectorListProps {
  items: readonly SelectorItemMeta[]
  maxHeight?: number | string
  ariaLabel?: string
  listTabIndex?: number
  className?: string
  viewportClassName?: string
  children: ReactNode
}

/** Explicit non-virtualized scrollable option list for small and medium selectors. */
export function SelectorList({
  items,
  maxHeight,
  ariaLabel,
  listTabIndex = -1,
  className,
  viewportClassName,
  children
}: SelectorListProps) {
  const { state, actions, meta } = useSelector()
  const layout = useOptionalSelectorLayout()
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null)
  const setListNode = useCallback(
    (node: HTMLDivElement | null) => {
      meta.listRef.current = node
      setListElement(node)
    },
    [meta.listRef]
  )
  useModalPopoverWheel(listElement)

  useEffect(() => {
    actions.registerScrollToIndex(null)
    actions.registerItems(items)
  }, [actions, items])

  useEffect(() => () => actions.registerItems([]), [actions])

  const resolvedMaxHeight = maxHeight ?? layout?.availableListHeight ?? DEFAULT_MAX_LIST_HEIGHT

  return (
    <ScrollArea
      type="auto"
      className="min-h-0 flex-1"
      viewportProps={{
        ref: setListNode,
        id: meta.listboxId,
        role: 'listbox',
        'aria-label': ariaLabel,
        'aria-activedescendant': state.activeOptionDomId,
        tabIndex: listTabIndex,
        className: cn('outline-none', viewportClassName)
      }}
      style={{ maxHeight: toCssSize(resolvedMaxHeight) }}>
      <div className={cn('p-1', className)}>{children}</div>
    </ScrollArea>
  )
}

export interface SelectorVirtualListProps<T extends SelectorItemMeta> {
  items: readonly T[]
  itemHeight?: number
  overscan?: number
  maxHeight?: number | string
  ariaLabel?: string
  onReachEnd?: () => void
  className?: string
  tail?: ReactNode
  children: (item: T, index: number) => ReactNode
}

/** Explicit virtualized scrollable option list for large or paginated datasets. */
export function SelectorVirtualList<T extends SelectorItemMeta>({
  items,
  itemHeight = DEFAULT_ITEM_HEIGHT,
  overscan = DEFAULT_OVERSCAN,
  maxHeight,
  ariaLabel,
  onReachEnd,
  className,
  tail,
  children
}: SelectorVirtualListProps<T>) {
  const { state, actions, meta } = useSelector()
  const layout = useOptionalSelectorLayout()
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null)
  const setListNode = useCallback(
    (node: HTMLDivElement | null) => {
      meta.listRef.current = node
      setListElement(node)
    },
    [meta.listRef]
  )
  useModalPopoverWheel(listElement)

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => listElement,
    estimateSize: () => itemHeight,
    overscan,
    enabled: state.open
  })

  useEffect(() => {
    actions.registerItems(items)
  }, [actions, items])

  useEffect(() => () => actions.registerItems([]), [actions])

  useEffect(() => {
    actions.registerScrollToIndex((index) => virtualizer.scrollToIndex(index, { align: 'auto' }))
    return () => actions.registerScrollToIndex(null)
  }, [actions, virtualizer])

  const virtualItems = virtualizer.getVirtualItems()
  const atEnd = items.length > 0 && (virtualItems.at(-1)?.index ?? -1) >= items.length - 1
  const onReachEndRef = useRef(onReachEnd)
  onReachEndRef.current = onReachEnd
  useEffect(() => {
    if (state.open && atEnd) {
      onReachEndRef.current?.()
    }
  }, [state.open, atEnd, items.length])

  const resolvedMaxHeight = maxHeight ?? layout?.availableListHeight ?? DEFAULT_MAX_LIST_HEIGHT

  return (
    <ScrollArea
      type="auto"
      className="min-h-0 flex-1"
      viewportProps={{
        ref: setListNode,
        id: meta.listboxId,
        role: 'listbox',
        'aria-label': ariaLabel,
        'aria-activedescendant': state.activeOptionDomId,
        tabIndex: -1,
        className: 'outline-none'
      }}
      style={{ maxHeight: toCssSize(resolvedMaxHeight) }}>
      <div className={cn('p-1', className)}>
        <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
          {virtualItems.map(({ index, start, size: height }) => {
            const item = items[index]
            if (!item) return null
            return (
              <div
                key={item.id}
                className="absolute top-0 left-0 w-full"
                style={{ height, transform: `translateY(${start}px)` }}>
                {children(item, index)}
              </div>
            )
          })}
        </div>
        {tail ?? null}
      </div>
    </ScrollArea>
  )
}

export interface SelectorOptionProps extends Omit<ComponentPropsWithoutRef<'div'>, 'children'> {
  ref?: Ref<HTMLDivElement>
  value: string
  index: number
  disabled?: boolean
  children: ReactNode
}

export function SelectorOption({
  ref,
  value,
  index,
  disabled = false,
  className,
  onMouseEnter,
  children,
  ...rest
}: SelectorOptionProps) {
  const { state, actions, meta } = useSelector()
  const isSelected = state.selectedValue === value
  const isActive = state.activeIndex === index

  const select = useCallback(() => {
    if (!disabled) actions.selectValue(value)
  }, [actions, disabled, value])

  const optionContext = useMemo(
    () => ({ value, isSelected, isActive, disabled, select }),
    [value, isSelected, isActive, disabled, select]
  )

  return (
    <SelectorOptionContext value={optionContext}>
      <div
        ref={ref}
        id={`${meta.listboxId}-opt-${value}`}
        role="option"
        aria-selected={isSelected}
        aria-disabled={disabled || undefined}
        data-option-id={value}
        data-active={isActive || undefined}
        className={className}
        onMouseEnter={(event) => {
          if (!disabled) actions.setActiveIndex(index, false)
          onMouseEnter?.(event)
        }}
        {...rest}>
        {children}
      </div>
    </SelectorOptionContext>
  )
}

export interface SelectorFooterProps extends ComponentPropsWithoutRef<'div'> {
  ref?: Ref<HTMLDivElement>
}

/** Sticky footer chrome; automatically accounted for in availableListHeight. */
export function SelectorFooter({ ref, className, children, ...rest }: SelectorFooterProps) {
  const registerChrome = useSelectorChromeRef<HTMLDivElement>()
  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      registerChrome(node)
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref, registerChrome]
  )

  return (
    <div
      ref={handleRef}
      data-slot="selector-footer"
      data-selector-chrome="footer"
      className={cn('relative z-1 shrink-0 border-t border-border-subtle bg-popover', className)}
      {...rest}>
      {children}
    </div>
  )
}

export interface SelectorActionProps extends ComponentPropsWithoutRef<'button'> {
  ref?: Ref<HTMLButtonElement>
  icon?: ReactNode
}

/** Explicit command action row inside `<Selector.Footer>`. */
export function SelectorAction({ ref, icon, className, children, type = 'button', ...rest }: SelectorActionProps) {
  return (
    <button
      ref={ref}
      type={type}
      data-slot="selector-action"
      className={cn(
        'relative flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-[color] hover:bg-accent/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50',
        className
      )}
      {...rest}>
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  )
}

export interface SelectorSelectableActionProps extends ComponentPropsWithoutRef<'button'> {
  ref?: Ref<HTMLButtonElement>
  selected: boolean
  icon?: ReactNode
}

/** Explicit selectable option row inside `<Selector.Footer>` (e.g. "None" / "No project"). */
export function SelectorSelectableAction({
  ref,
  selected,
  icon,
  className,
  children,
  type = 'button',
  ...rest
}: SelectorSelectableActionProps) {
  return (
    <button
      ref={ref}
      type={type}
      aria-pressed={selected}
      data-slot="selector-selectable-action"
      className={cn(
        'relative flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-[color] disabled:cursor-not-allowed disabled:opacity-50',
        selected
          ? 'bg-accent/70 text-accent-foreground'
          : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
        className
      )}
      {...rest}>
      {selected ? (
        <span
          aria-hidden="true"
          className="absolute top-1/2 left-0 block h-[60%] w-0.75 -translate-y-1/2 rounded-full bg-muted-foreground/60"
        />
      ) : null}
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  )
}

export const Selector = {
  Root: SelectorRoot,
  DialogRoot: SelectorDialogRoot,
  Trigger: SelectorTrigger,
  Content: SelectorContent,
  DialogContent: SelectorDialogContent,
  Search: SelectorSearch,
  Filter: SelectorFilter,
  MultiSelectBar: SelectorMultiSelectBar,
  Body: SelectorBody,
  List: SelectorList,
  VirtualList: SelectorVirtualList,
  Option: SelectorOption,
  Footer: SelectorFooter,
  Action: SelectorAction,
  SelectableAction: SelectorSelectableAction
}
