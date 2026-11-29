import type { Range } from '@tanstack/react-virtual'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, X } from 'lucide-react'
import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'

import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui/components/primitives/popover'
import { ScrollArea } from '@cherrystudio/ui/components/primitives/scroll-area'
import { cn } from '@cherrystudio/ui/lib/utils'

export interface SelectDropdownProps<T extends { id: string }> {
  items: T[]
  selectedId: string | null | undefined
  onSelect: (id: string) => void
  renderSelected: (item: T) => ReactNode
  renderItem: (item: T, isSelected: boolean) => ReactNode
  renderTriggerLeading?: ReactNode
  /** DOM-independent label used for typeahead; required for virtualized lists (unmounted rows have no DOM text). */
  getItemLabel?: (item: T) => string
  onRemove?: (id: string) => void
  removeLabel?: string
  placeholder?: string
  emptyText?: string
  maxHeight?: number
  virtualize?: boolean
  itemHeight?: number
  /** Pre-rendered rows outside visible area; raise this if you see blank frames during fast scroll. */
  overscan?: number
  /**
   * Extra classes appended to the trigger button.
   * Use `data-[state=open]:*` selectors to override the open-state border/ring
   * (defaults follow `--color-primary`, which tracks the user theme color).
   */
  triggerClassName?: string
}

function getWheelDeltaY(event: WheelEvent, el: HTMLElement) {
  if (event.deltaMode === 1) {
    return event.deltaY * 16
  }
  if (event.deltaMode === 2) {
    return event.deltaY * el.clientHeight
  }
  return event.deltaY
}

function useModalPopoverWheel(ref: RefObject<HTMLDivElement | null>) {
  // 当 Popover Portal 到 body 而外层是 Radix modal Dialog 时，body 的 react-remove-scroll
  // 会吞掉 portal'd 内容上的 wheel 事件。手动处理 wheel，绕过外层拦截。
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const handleWheel = (e: WheelEvent) => {
      if (el.scrollHeight <= el.clientHeight) return
      e.preventDefault()
      e.stopPropagation()
      el.scrollTop += getWheelDeltaY(e, el)
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [ref])
}

function ScrollContainer({
  children,
  className,
  maxHeight
}: {
  children: ReactNode
  className?: string
  maxHeight: number
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  useModalPopoverWheel(scrollerRef)

  return (
    <ScrollArea type="auto" style={{ maxHeight }} viewportProps={{ ref: scrollerRef }} contentProps={{ className }}>
      {children}
    </ScrollArea>
  )
}

function VirtualRows<T extends { id: string }>({
  items,
  itemHeight,
  maxHeight,
  overscan,
  activeIndex,
  renderRow
}: {
  items: T[]
  itemHeight: number
  maxHeight: number
  overscan: number
  activeIndex: number
  renderRow: (item: T, index: number) => ReactNode
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  useModalPopoverWheel(scrollerRef)
  // Always render the active row: aria-activedescendant must keep resolving
  // even after the user wheel-scrolls it outside the overscan window.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const next = new Set(defaultRangeExtractor(range))
      if (activeIndex >= 0 && activeIndex < items.length) next.add(activeIndex)
      return Array.from(next).sort((a, b) => a - b)
    },
    [activeIndex, items.length]
  )
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => itemHeight,
    overscan,
    rangeExtractor
  })

  useEffect(() => {
    if (activeIndex >= 0) {
      virtualizer.scrollToIndex(activeIndex, { align: 'auto' })
    }
  }, [activeIndex, virtualizer])

  return (
    <ScrollArea type="auto" style={{ maxHeight }} viewportProps={{ ref: scrollerRef }}>
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((vItem) => {
          const item = items[vItem.index]
          return (
            <div
              key={item.id}
              className="absolute top-0 left-0 w-full"
              style={{ height: vItem.size, transform: `translateY(${vItem.start}px)` }}>
              {renderRow(item, vItem.index)}
            </div>
          )
        })}
      </div>
    </ScrollArea>
  )
}

export function SelectDropdown<T extends { id: string }>({
  items,
  selectedId,
  onSelect,
  renderSelected,
  renderItem,
  renderTriggerLeading,
  getItemLabel,
  onRemove,
  removeLabel,
  placeholder,
  emptyText,
  maxHeight = 240,
  virtualize = false,
  itemHeight = 36,
  overscan = 12,
  triggerClassName
}: SelectDropdownProps<T>) {
  const [open, setOpen] = useState(false)
  const selected = items.find((i) => i.id === selectedId)
  const listboxId = useId()
  const [activeIndex, setActiveIndex] = useState(-1)
  const optionElementsRef = useRef(new Map<number, HTMLElement>())
  const typeaheadRef = useRef({ text: '', at: 0 })

  const optionId = (index: number) => `${listboxId}-option-${index}`

  // Initialize the active row once per open. A new `items` reference while open (for example after a
  // removal) must not jump the highlight back to the selected row.
  const openInitializedRef = useRef(false)
  useEffect(() => {
    if (!open) {
      openInitializedRef.current = false
      setActiveIndex(-1)
      typeaheadRef.current = { text: '', at: 0 }
      return
    }
    if (openInitializedRef.current) {
      setActiveIndex((current) => Math.min(current, items.length - 1))
      return
    }
    openInitializedRef.current = true
    const selectedIndex = items.findIndex((item) => item.id === selectedId)
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : items.length > 0 ? 0 : -1)
  }, [open, items, selectedId])

  useEffect(() => {
    if (activeIndex < 0) return
    const activeElement = optionElementsRef.current.get(activeIndex)
    activeElement?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!open) {
      // Combobox pattern: ArrowDown/ArrowUp on the closed trigger open the popup.
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setOpen(true)
      }
      return
    }
    if (items.length === 0) return
    const move = (next: number) => {
      event.preventDefault()
      setActiveIndex(next)
    }
    switch (event.key) {
      case 'ArrowDown':
        move(Math.min(activeIndex + 1, items.length - 1))
        return
      case 'ArrowUp':
        move(Math.max(activeIndex - 1, 0))
        return
      case 'Home':
        move(0)
        return
      case 'End':
        move(items.length - 1)
        return
      case 'Delete':
      case 'Backspace':
        // Keyboard path for the row's Remove affordance, which is mouse-only (the listbox can only
        // contain options).
        if (onRemove && activeIndex >= 0 && items[activeIndex]) {
          event.preventDefault()
          onRemove(items[activeIndex].id)
        }
        return
      case 'Enter':
      case ' ':
        event.preventDefault()
        if (activeIndex >= 0 && items[activeIndex]) {
          onSelect(items[activeIndex].id)
          setOpen(false)
        }
        return
      default:
        break
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const now = Date.now()
      const buffer = now - typeaheadRef.current.at < 1000 ? typeaheadRef.current.text + event.key : event.key
      typeaheadRef.current = { text: buffer, at: now }
      const needle = buffer.toLowerCase()
      for (let step = 1; step <= items.length; step++) {
        const index = (activeIndex + step) % items.length
        const item = items[index]
        const text = (
          (item && getItemLabel?.(item)) ??
          optionElementsRef.current.get(index)?.textContent?.trim() ??
          item?.id ??
          ''
        ).toLowerCase()
        if (text.startsWith(needle)) {
          setActiveIndex(index)
          break
        }
      }
    }
  }

  const renderRow = (item: T, index: number) => {
    const isSelected = selectedId === item.id
    const optionProps = {
      id: optionId(index),
      role: 'option',
      'aria-selected': isSelected,
      tabIndex: -1,
      ref: (el: HTMLElement | null) => {
        if (el) {
          optionElementsRef.current.set(index, el)
        } else {
          optionElementsRef.current.delete(index)
        }
      }
    }
    if (onRemove) {
      // The Remove button is a sibling of the option, never a descendant, and is hidden from assistive
      // technology: a listbox may only contain options. Keyboard users remove the active option with
      // Delete or Backspace. The button keeps focus on the combobox when clicked, so removing a row never
      // drops focus to the body.
      return (
        <div className="flex items-center gap-1 rounded-md pr-1">
          <div
            {...optionProps}
            onClick={() => {
              onSelect(item.id)
              setOpen(false)
            }}
            className={cn(
              'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-[color] hover:bg-muted',
              isSelected && 'bg-primary/10 text-primary',
              index === activeIndex && 'bg-muted'
            )}>
            {renderItem(item, isSelected)}
          </div>
          <button
            type="button"
            aria-label={removeLabel}
            aria-hidden="true"
            tabIndex={-1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onRemove(item.id)}
            className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
            <X size={10} />
          </button>
        </div>
      )
    }
    return (
      <button
        {...optionProps}
        type="button"
        onClick={() => {
          onSelect(item.id)
          setOpen(false)
        }}
        className={cn(
          'w-full rounded-md px-2.5 py-1.5 text-left text-sm transition-[color]',
          isSelected ? 'bg-primary/10 text-primary' : 'text-foreground hover:bg-muted',
          index === activeIndex && 'bg-muted'
        )}>
        {renderItem(item, isSelected)}
      </button>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
          onKeyDown={handleTriggerKeyDown}
          className={cn(
            'flex h-9 w-full items-center justify-between rounded-md border bg-transparent px-3 text-sm transition-colors hover:bg-muted/30',
            open ? 'border-primary/40 ring-1 ring-primary/15' : 'border-border-subtle',
            triggerClassName
          )}>
          <div className="flex min-w-0 flex-1 items-center gap-2 text-left">
            {renderTriggerLeading}
            {selected ? (
              renderSelected(selected)
            ) : (
              <span className="truncate text-muted-foreground/50">{placeholder || '...'}</span>
            )}
          </div>
          <ChevronDown
            size={12}
            className={cn('ml-2 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        role="listbox"
        id={listboxId}
        tabIndex={-1}
        // DOM focus stays on the combobox trigger; the listbox is driven via aria-activedescendant.
        onOpenAutoFocus={(event) => event.preventDefault()}
        style={{ width: 'var(--radix-popover-trigger-width)' }}
        className="rounded-md border border-border-subtle bg-popover p-1 shadow-lg">
        {items.length === 0 && emptyText ? (
          <div className="px-2.5 py-3 text-sm text-muted-foreground/45">{emptyText}</div>
        ) : virtualize ? (
          <VirtualRows
            items={items}
            itemHeight={itemHeight}
            maxHeight={maxHeight}
            overscan={overscan}
            activeIndex={activeIndex}
            renderRow={renderRow}
          />
        ) : (
          <ScrollContainer className={cn(onRemove && 'space-y-1')} maxHeight={maxHeight}>
            {items.map((item, index) => (
              <div key={item.id}>{renderRow(item, index)}</div>
            ))}
          </ScrollContainer>
        )}
      </PopoverContent>
    </Popover>
  )
}
