import { useVirtualizer } from '@tanstack/react-virtual'
import {
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState
} from 'react'

import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui/components/primitives/popover'
import { ScrollArea } from '@cherrystudio/ui/components/primitives/scroll-area'
import { cn } from '@cherrystudio/ui/lib/utils'

import { SelectorContext, type SelectorItemMeta, SelectorOptionContext, useSelector } from './selector-context'
import { SelectorSearch } from './selector-search'

const DEFAULT_MAX_LIST_HEIGHT = 288
const DEFAULT_ITEM_HEIGHT = 32
const DEFAULT_OVERSCAN = 8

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

export function SelectorRoot({
  open: openProp,
  onOpenChange,
  value = null,
  onValueChange,
  children
}: SelectorRootProps) {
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
  const listRef = useRef<HTMLDivElement | null>(null)
  const scrollToIndexRef = useRef<((index: number) => void) | null>(null)
  const [items, setItems] = useState<readonly SelectorItemMeta[]>([])
  const [activeIndex, setActiveIndexState] = useState(-1)
  const activeItemIdRef = useRef<string | undefined>(undefined)
  activeItemIdRef.current = activeIndex >= 0 ? items[activeIndex]?.id : undefined
  const wasOpenRef = useRef(false)
  const shouldScrollActiveRef = useRef(false)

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
      state: { open, selectedValue: value, activeIndex, activeOptionDomId, items },
      actions: { setOpen, selectValue, setActiveIndex, registerItems, registerScrollToIndex, handleKeyDown },
      meta: { listboxId, searchInputRef, listRef }
    }),
    [
      open,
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
      listboxId
    ]
  )

  return (
    <SelectorContext value={contextValue}>
      <Popover open={open} onOpenChange={setOpen}>
        {children}
      </Popover>
    </SelectorContext>
  )
}

export interface SelectorTriggerProps {
  children: ReactElement
  disabled?: boolean
}

export function SelectorTrigger({ children, disabled }: SelectorTriggerProps) {
  return (
    <PopoverTrigger asChild disabled={disabled}>
      {children}
    </PopoverTrigger>
  )
}

export type SelectorContentProps = Omit<ComponentPropsWithoutRef<typeof PopoverContent>, 'asChild'>

export function SelectorContent({
  align = 'start',
  sideOffset = 6,
  className,
  onKeyDown,
  onOpenAutoFocus,
  children,
  ...rest
}: SelectorContentProps) {
  const { actions, meta } = useSelector()

  return (
    <PopoverContent
      align={align}
      sideOffset={sideOffset}
      {...rest}
      onKeyDown={(event) => {
        actions.handleKeyDown(event)
        onKeyDown?.(event)
      }}
      onOpenAutoFocus={(event) => {
        if (meta.searchInputRef.current) {
          event.preventDefault()
          meta.searchInputRef.current.focus()
        }
        onOpenAutoFocus?.(event)
      }}
      className={cn(
        'flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden p-0',
        className
      )}>
      {children}
    </PopoverContent>
  )
}

export interface SelectorListProps {
  items: readonly SelectorItemMeta[]
  maxHeight?: number | string
  className?: string
  children: ReactNode
}

/** Explicit non-virtualized scrollable option list for small and medium selectors. */
export function SelectorList({ items, maxHeight = DEFAULT_MAX_LIST_HEIGHT, className, children }: SelectorListProps) {
  const { state, actions, meta } = useSelector()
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

  return (
    <ScrollArea
      type="auto"
      className="min-h-0 flex-1"
      viewportProps={{
        ref: setListNode,
        id: meta.listboxId,
        role: 'listbox',
        'aria-activedescendant': state.activeOptionDomId,
        tabIndex: -1,
        className: 'outline-none'
      }}
      style={{ maxHeight: typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight }}>
      <div className={cn('p-1', className)}>{children}</div>
    </ScrollArea>
  )
}

export interface SelectorVirtualListProps<T extends SelectorItemMeta> {
  items: readonly T[]
  itemHeight?: number
  overscan?: number
  maxHeight?: number | string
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
  maxHeight = DEFAULT_MAX_LIST_HEIGHT,
  onReachEnd,
  className,
  tail,
  children
}: SelectorVirtualListProps<T>) {
  const { state, actions, meta } = useSelector()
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

  return (
    <ScrollArea
      type="auto"
      className="min-h-0 flex-1"
      viewportProps={{
        ref: setListNode,
        id: meta.listboxId,
        role: 'listbox',
        'aria-activedescendant': state.activeOptionDomId,
        tabIndex: -1,
        className: 'outline-none'
      }}
      style={{ maxHeight: typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight }}>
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

export function SelectorFooter({ ref, className, children, ...rest }: SelectorFooterProps) {
  return (
    <div
      ref={ref}
      data-slot="selector-footer"
      className={cn('shrink-0 border-t border-border-subtle', className)}
      {...rest}>
      {children}
    </div>
  )
}

export const Selector = {
  Root: SelectorRoot,
  Trigger: SelectorTrigger,
  Content: SelectorContent,
  Search: SelectorSearch,
  List: SelectorList,
  VirtualList: SelectorVirtualList,
  Option: SelectorOption,
  Footer: SelectorFooter
}
