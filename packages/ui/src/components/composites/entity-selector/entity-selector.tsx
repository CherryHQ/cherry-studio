import { useVirtualizer } from '@tanstack/react-virtual'
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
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

import { Header } from './parts/header'
import { ItemContextMenu, useItemContextMenu } from './parts/item-context-menu'
import { MultiSelectBar } from './parts/multi-select-bar'
import type { EntityItemBase, EntitySelectorProps } from './types'

const DEFAULT_MAX_LIST_HEIGHT = 320
const DEFAULT_WIDTH = 320
const DEFAULT_ITEM_HEIGHT = 36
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

export function EntitySelector<T extends EntityItemBase>(props: EntitySelectorProps<T>) {
  const {
    open: openProp,
    onOpenChange,
    trigger,
    mode,
    value,
    onChange,
    renderItem,
    search,
    autoFocusSearch,
    filterPanel,
    filterActive,
    multiSelect,
    renderItemContextMenu,
    contextMenuViewportMargin,
    footer,
    listFooter,
    listClassName,
    maxListHeight = DEFAULT_MAX_LIST_HEIGHT,
    virtualize = false,
    itemHeight = DEFAULT_ITEM_HEIGHT,
    overscan = DEFAULT_OVERSCAN,
    onReachEnd,
    emptyState,
    loading,
    loadingState,
    width = DEFAULT_WIDTH,
    className,
    popoverContentProps
  } = props
  const itemsProp = 'items' in props ? props.items : undefined
  const sectionsProp = 'sections' in props ? props.sections : undefined
  const isVirtualized = Boolean(virtualize && !sectionsProp)

  // Flatten `sections` to a single array for selection/keyboard traversal. Pre-compute each
  // section's offset into the flat list so the render loop can map (sectionIdx, itemIdx) → flat.
  const { flatItems, sectionOffsets } = useMemo(() => {
    if (sectionsProp) {
      const offsets: number[] = []
      const flat: T[] = []
      for (const section of sectionsProp) {
        offsets.push(flat.length)
        flat.push(...section.items)
      }
      return { flatItems: flat, sectionOffsets: offsets }
    }
    return { flatItems: itemsProp ?? [], sectionOffsets: [] }
  }, [sectionsProp, itemsProp])
  const [internalOpen, setInternalOpen] = useState(false)
  const open = openProp ?? internalOpen
  const setOpen = useCallback(
    (next: boolean) => {
      if (openProp === undefined) setInternalOpen(next)
      onOpenChange?.(next)
    },
    [openProp, onOpenChange]
  )

  const [filterOpen, setFilterOpen] = useState(false)
  const ctxMenu = useItemContextMenu()
  const closeContextMenu = ctxMenu.close
  const listboxId = useId()
  const listRef = useRef<HTMLDivElement | null>(null)
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null)
  const setListNode = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node
    setListElement(node)
  }, [])
  useModalPopoverWheel(listElement)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const hasSearch = Boolean(search)

  // Reset transient panel/menu state when popover closes.
  useEffect(() => {
    if (!open) {
      setFilterOpen(false)
      closeContextMenu()
    }
  }, [open, closeContextMenu])

  const isMultiMode = mode === 'multi' && !!multiSelect?.enabled
  const showFilterButton = !!filterPanel

  const selectedSet = useMemo(() => {
    if (mode === 'multi') return new Set(Array.isArray(value) ? value : [])
    return new Set(value && typeof value === 'string' ? [value] : [])
  }, [mode, value])

  // ── Keyboard navigation ────────────────────────────────────────────────
  const firstEnabledIndex = useMemo(() => flatItems.findIndex((it) => !it.disabled), [flatItems])
  const [activeIndex, setActiveIndex] = useState<number>(-1)
  const activeItemIdRef = useRef<string | undefined>(undefined)
  activeItemIdRef.current = activeIndex >= 0 ? flatItems[activeIndex]?.id : undefined
  const wasOpenRef = useRef(false)
  const shouldScrollActiveRef = useRef(false)

  // When the popover opens or the previously active item disappears (e.g. search filtering),
  // reset activeIndex. Keep it stable when new pages append so scroll position isn't yanked.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      shouldScrollActiveRef.current = false
      setActiveIndex(-1)
      return
    }
    const justOpened = !wasOpenRef.current
    wasOpenRef.current = true
    if (!justOpened && activeItemIdRef.current !== undefined) {
      const existingIdx = flatItems.findIndex((it) => it.id === activeItemIdRef.current && !it.disabled)
      if (existingIdx >= 0) {
        setActiveIndex(existingIdx)
        return
      }
    }
    const selectedIdx = flatItems.findIndex((it) => selectedSet.has(it.id) && !it.disabled)
    if (justOpened && selectedIdx >= 0) shouldScrollActiveRef.current = true
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : firstEnabledIndex)
  }, [open, flatItems, firstEnabledIndex, selectedSet])

  const virtualizer = useVirtualizer({
    count: isVirtualized ? flatItems.length : 0,
    getScrollElement: () => listElement,
    estimateSize: () => itemHeight,
    overscan,
    enabled: open && isVirtualized
  })

  const virtualItems = isVirtualized ? virtualizer.getVirtualItems() : []
  const atVirtualEnd =
    isVirtualized && flatItems.length > 0 && (virtualItems.at(-1)?.index ?? -1) >= flatItems.length - 1
  const onReachEndRef = useRef(onReachEnd)
  onReachEndRef.current = onReachEnd
  useEffect(() => {
    if (open && atVirtualEnd) {
      onReachEndRef.current?.()
    }
  }, [open, atVirtualEnd, flatItems.length])

  const step = useCallback(
    (from: number, direction: 1 | -1): number => {
      if (flatItems.length === 0) return -1
      const total = flatItems.length
      let i = from
      for (let n = 0; n < total; n++) {
        i = (i + direction + total) % total
        if (!flatItems[i]?.disabled) return i
      }
      return -1
    },
    [flatItems]
  )

  const handleSelectItem = useCallback(
    (item: T) => {
      if (item.disabled) return
      // `mode` fixes the onChange payload shape (string vs string[]); the toolbar's enabled flag
      // only affects interaction semantics within multi mode (checkbox toggle vs radio-in-array).
      if (mode === 'multi') {
        if (isMultiMode) {
          const current = new Set(Array.isArray(value) ? value : [])
          if (current.has(item.id)) current.delete(item.id)
          else current.add(item.id)
          onChange(Array.from(current))
        } else {
          // Toolbar off / not provided → replace to honor the multi-array contract, then close.
          onChange([item.id])
          setOpen(false)
        }
      } else {
        onChange(item.id)
        setOpen(false)
      }
    },
    [mode, isMultiMode, onChange, setOpen, value]
  )

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      // IME composing: keydown still fires while the user is selecting candidates in CJK input
      // methods. Without this guard, pressing Enter to confirm a candidate would also commit the
      // currently highlighted row and close the popover. `keyCode === 229` is the legacy fallback
      // for browsers that don't expose `isComposing` on the native event.
      // oxlint-disable-next-line no-deprecated
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      switch (event.key) {
        case 'ArrowDown': {
          event.preventDefault()
          shouldScrollActiveRef.current = true
          setActiveIndex((i) => step(i < 0 ? -1 : i, 1))
          return
        }
        case 'ArrowUp': {
          event.preventDefault()
          shouldScrollActiveRef.current = true
          setActiveIndex((i) => step(i < 0 ? flatItems.length : i, -1))
          return
        }
        case 'Home': {
          if (flatItems.length === 0) return
          event.preventDefault()
          shouldScrollActiveRef.current = true
          setActiveIndex(step(-1, 1))
          return
        }
        case 'End': {
          if (flatItems.length === 0) return
          event.preventDefault()
          shouldScrollActiveRef.current = true
          setActiveIndex(step(0, -1))
          return
        }
        case 'Enter': {
          if (activeIndex < 0) return
          const item = flatItems[activeIndex]
          if (!item || item.disabled) return
          event.preventDefault()
          handleSelectItem(item)
          return
        }
      }
    },
    [activeIndex, handleSelectItem, flatItems, step]
  )

  // Keep the active row scrolled into view when keyboard navigation or initial open moves it.
  useEffect(() => {
    if (!shouldScrollActiveRef.current || activeIndex < 0) return
    shouldScrollActiveRef.current = false
    if (isVirtualized) {
      virtualizer.scrollToIndex(activeIndex, { align: 'auto' })
      return
    }
    const item = flatItems[activeIndex]
    if (!item) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-option-id="${CSS.escape(item.id)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, flatItems, isVirtualized, virtualizer])

  const activeOptionDomId =
    activeIndex >= 0 && flatItems[activeIndex] ? `${listboxId}-opt-${flatItems[activeIndex].id}` : undefined

  const ctxMenuNode = useMemo(() => {
    if (!renderItemContextMenu || !ctxMenu.position) return null
    const target = flatItems.find((it) => it.id === ctxMenu.position!.itemId)
    if (!target) return null
    return renderItemContextMenu(target, { close: ctxMenu.close })
  }, [renderItemContextMenu, ctxMenu.position, ctxMenu.close, flatItems])

  // Popover content props: compose with our overrides without clobbering caller intent.
  const {
    align: userAlign,
    sideOffset: userSideOffset,
    className: userPopoverClassName,
    onInteractOutside: userOnInteractOutside,
    onKeyDown: userOnKeyDown,
    onEscapeKeyDown: userOnEscapeKeyDown,
    onOpenAutoFocus: userOnOpenAutoFocus,
    style: userStyle,
    ...restPopoverContentProps
  } = popoverContentProps ?? {}

  // Closure-based row renderer — used by flat, virtualized, and `sections` branches so option-row
  // plumbing (id, role, keyboard/mouse active state, ctx) stays in one place.
  const renderOptionRow = (item: T, flatIndex: number, wrapperStyle?: CSSProperties, wrapperClassName?: string) => {
    const isSelected = selectedSet.has(item.id)
    const isActive = flatIndex === activeIndex
    return (
      <div
        key={item.id}
        id={`${listboxId}-opt-${item.id}`}
        role="option"
        aria-selected={isSelected}
        aria-disabled={item.disabled || undefined}
        data-option-id={item.id}
        data-active={isActive || undefined}
        style={wrapperStyle}
        className={wrapperClassName}
        onMouseEnter={() => {
          if (!item.disabled) setActiveIndex(flatIndex)
        }}>
        {renderItem(item, {
          isSelected,
          isMultiMode,
          isActive,
          onSelect: () => handleSelectItem(item),
          onContextMenu: renderItemContextMenu ? (e) => ctxMenu.open(e, item.id) : undefined
        })}
      </div>
    )
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          align={userAlign ?? 'start'}
          sideOffset={userSideOffset ?? 6}
          {...restPopoverContentProps}
          style={{ width: typeof width === 'number' ? `${width}px` : width, ...userStyle }}
          // Right-click menu is rendered in a body portal (see ItemContextMenu), so Radix treats
          // clicks inside it as outside-popover. Veto the dismiss when the interaction originates
          // from within our context-menu marker — Radix CustomEvents expose the real DOM target
          // on `detail.originalEvent`. Then delegate to the caller.
          onInteractOutside={(event) => {
            const originalTarget = (event.detail?.originalEvent?.target ?? event.target) as Element | null
            if (originalTarget?.closest?.('[data-entity-context-menu-root]')) {
              event.preventDefault()
            }
            userOnInteractOutside?.(event)
          }}
          onKeyDown={(event) => {
            handleKeyDown(event)
            userOnKeyDown?.(event)
          }}
          // Radix dispatches Escape before React bubbles the synthetic keydown. Intercept here so
          // an open filter panel can be closed by Escape without dismissing the popover itself.
          onEscapeKeyDown={(event) => {
            if (filterOpen) {
              event.preventDefault()
              setFilterOpen(false)
              return
            }
            userOnEscapeKeyDown?.(event)
          }}
          // Radix auto-focuses the first focusable on Content mount. When search exists, block the
          // default path and focus the search input exactly once while Content is mounted.
          onOpenAutoFocus={(event) => {
            if (autoFocusSearch === false) {
              event.preventDefault()
            } else if (hasSearch) {
              event.preventDefault()
              searchInputRef.current?.focus()
            }
            userOnOpenAutoFocus?.(event)
          }}
          className={cn(
            'flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden p-0',
            userPopoverClassName,
            className
          )}>
          <Header
            search={search}
            searchInputRef={searchInputRef}
            showFilterButton={showFilterButton}
            filterActive={!!filterActive}
            filterOpen={filterOpen}
            onToggleFilter={() => setFilterOpen((prev) => !prev)}
          />

          {filterOpen && filterPanel ? (
            <div className="border-b border-border-subtle px-3 py-2">{filterPanel}</div>
          ) : null}

          {multiSelect ? (
            <MultiSelectBar
              enabled={multiSelect.enabled}
              onEnabledChange={multiSelect.onEnabledChange}
              label={multiSelect.label}
              hint={multiSelect.hint}
              disabled={multiSelect.disabled}
            />
          ) : null}

          <ScrollArea
            type="auto"
            className="min-h-0 flex-1"
            viewportProps={{
              ref: setListNode,
              id: listboxId,
              role: 'listbox',
              'aria-multiselectable': isMultiMode,
              'aria-activedescendant': activeOptionDomId,
              tabIndex: -1,
              className: 'outline-none',
              onScroll:
                !isVirtualized && onReachEnd
                  ? (e) => {
                      const target = e.currentTarget
                      if (target.scrollTop + target.clientHeight >= target.scrollHeight - 16) {
                        onReachEndRef.current?.()
                      }
                    }
                  : undefined
            }}
            style={{ maxHeight: typeof maxListHeight === 'number' ? `${maxListHeight}px` : maxListHeight }}>
            <div className={listClassName}>
              {loading ? (
                (loadingState ?? null)
              ) : flatItems.length === 0 ? (
                (emptyState ?? null)
              ) : isVirtualized ? (
                <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
                  {virtualItems.map(({ index, start, size: height }) => {
                    const item = flatItems[index]
                    if (!item) return null
                    return renderOptionRow(
                      item,
                      index,
                      { height, transform: `translateY(${start}px)` },
                      'absolute top-0 left-0 w-full'
                    )
                  })}
                </div>
              ) : sectionsProp ? (
                sectionsProp.map((section, sIdx) => {
                  if (section.items.length === 0) return null
                  const offset = sectionOffsets[sIdx] ?? 0
                  return (
                    <div key={section.key} role="group">
                      {section.header != null ? (
                        <div role="presentation" data-entity-section-header={section.key}>
                          {section.header}
                        </div>
                      ) : null}
                      {section.items.map((it, itemIdx) => renderOptionRow(it, offset + itemIdx))}
                    </div>
                  )
                })
              ) : (
                flatItems.map((it, idx) => renderOptionRow(it, idx))
              )}
              {listFooter ?? null}
            </div>
          </ScrollArea>

          {footer ?? null}
        </PopoverContent>
      </Popover>

      {ctxMenu.position && ctxMenuNode ? (
        <ItemContextMenu position={ctxMenu.position} onClose={ctxMenu.close} viewportMargin={contextMenuViewportMargin}>
          {ctxMenuNode}
        </ItemContextMenu>
      ) : null}
    </>
  )
}
