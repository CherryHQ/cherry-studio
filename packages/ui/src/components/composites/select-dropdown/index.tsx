import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, X } from 'lucide-react'
import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'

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
  onRemove?: (id: string) => void
  removeLabel?: string
  placeholder?: string
  /** Accessible name for the options list; falls back to the placeholder. */
  listboxLabel?: string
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
  renderRow
}: {
  items: T[]
  itemHeight: number
  maxHeight: number
  overscan: number
  renderRow: (item: T) => ReactNode
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  useModalPopoverWheel(scrollerRef)
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => itemHeight,
    overscan
  })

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
              {renderRow(item)}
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
  onRemove,
  removeLabel,
  placeholder,
  listboxLabel,
  emptyText,
  maxHeight = 240,
  virtualize = false,
  itemHeight = 36,
  overscan = 12,
  triggerClassName
}: SelectDropdownProps<T>) {
  const [open, setOpen] = useState(false)
  const selected = items.find((i) => i.id === selectedId)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const observerRef = useRef<MutationObserver | null>(null)

  const getOptions = useCallback(
    () => Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []),
    []
  )

  const focusInitialOption = useCallback(() => {
    const options = getOptions()
    const target = options.find((el) => el.getAttribute('aria-selected') === 'true') ?? options[0]
    if (!target) return false
    target.focus({ preventScroll: true })
    requestAnimationFrame(() => target.scrollIntoView?.({ block: 'nearest' }))
    return true
  }, [getOptions])

  // Runs on mount and whenever `open` toggles (including reopens on a retained exiting node),
  // but stays stable across ordinary rerenders while open so focus never jumps back.
  /**
   * @quirk radix-popover-reopen-focus-race: Bind listbox ref to open state and cancel Radix onCloseAutoFocus
   * @why Radix Presence reuses the exiting listbox node for 100ms while FocusScope restores trigger focus via setTimeout(0), racing quick reopen
   * @revisit When Radix Popover cancels pending close autofocus on reopen and signals re-entry cleanly
   */
  const setListNode = useCallback(
    (node: HTMLDivElement | null) => {
      observerRef.current?.disconnect()
      observerRef.current = null
      listRef.current = node
      if (!node || !open || focusInitialOption()) return
      const observer = new MutationObserver(() => {
        if (focusInitialOption()) {
          observer.disconnect()
          observerRef.current = null
        }
      })
      observer.observe(node, { childList: true, subtree: true })
      observerRef.current = observer
    },
    [focusInitialOption, open]
  )

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const options = getOptions()
    if (options.length === 0) return
    const current = options.indexOf(document.activeElement as HTMLElement)
    let next: number
    switch (event.key) {
      case 'ArrowDown':
        next = current < 0 ? 0 : Math.min(current + 1, options.length - 1)
        break
      case 'ArrowUp':
        next = current < 0 ? options.length - 1 : Math.max(current - 1, 0)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = options.length - 1
        break
      case 'Delete':
      case 'Backspace': {
        // Removal is a keyboard action on the option itself, so the remove buttons need not be tab stops.
        const id = options[current]?.dataset.id
        if (onRemove && id !== undefined) {
          event.preventDefault()
          onRemove(id)
        }
        return
      }
      default:
        return
    }
    event.preventDefault()
    options[next]?.focus({ preventScroll: true })
    options[next]?.scrollIntoView?.({ block: 'nearest' })
  }

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setOpen(true)
    }
  }

  const selectOption = (id: string) => {
    triggerRef.current?.focus({ preventScroll: true })
    setOpen(false)
    onSelect(id)
  }

  const renderRow = (item: T) => {
    const isSelected = selectedId === item.id
    if (onRemove) {
      return (
        <div
          className={cn(
            'flex items-center gap-1 rounded-md pr-1 transition-[color]',
            isSelected && 'bg-primary/10 text-primary'
          )}>
          <button
            type="button"
            role="option"
            data-id={item.id}
            aria-selected={isSelected}
            tabIndex={-1}
            onClick={() => selectOption(item.id)}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:bg-accent focus-visible:outline-hidden">
            {renderItem(item, isSelected)}
          </button>
          <button
            type="button"
            aria-label={removeLabel}
            tabIndex={-1}
            onClick={() => onRemove(item.id)}
            className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
            <X size={10} />
          </button>
        </div>
      )
    }
    return (
      <button
        type="button"
        role="option"
        data-id={item.id}
        aria-selected={isSelected}
        tabIndex={-1}
        onClick={() => selectOption(item.id)}
        className={cn(
          'w-full rounded-md px-2.5 py-1.5 text-left text-sm transition-[color] focus-visible:bg-accent focus-visible:outline-hidden',
          isSelected ? 'bg-primary/10 text-primary' : 'text-foreground hover:bg-muted'
        )}>
        {renderItem(item, isSelected)}
      </button>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          onKeyDown={handleTriggerKeyDown}
          className={cn(
            'flex h-9 w-full items-center justify-between rounded-md border bg-transparent px-3 text-sm transition-colors hover:bg-muted/30 focus-visible:border-ring',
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
        onEscapeKeyDown={() => {
          if (open) triggerRef.current?.focus({ preventScroll: true })
        }}
        // Focus returns synchronously on Escape and selection; suppress Radix's deferred
        // unmount autofocus so a queued setTimeout(0) cannot steal focus after a quick reopen.
        onCloseAutoFocus={(event) => event.preventDefault()}
        style={{ width: 'var(--radix-popover-trigger-width)' }}
        className="p-1">
        <div ref={setListNode} role="listbox" aria-label={listboxLabel ?? placeholder} onKeyDown={handleListKeyDown}>
          {items.length === 0 && emptyText ? (
            <div className="px-2.5 py-3 text-sm text-muted-foreground/45">{emptyText}</div>
          ) : virtualize ? (
            <VirtualRows
              items={items}
              itemHeight={itemHeight}
              maxHeight={maxHeight}
              overscan={overscan}
              renderRow={renderRow}
            />
          ) : (
            <ScrollContainer className={cn(onRemove && 'space-y-1')} maxHeight={maxHeight}>
              {items.map((item) => (
                <div key={item.id}>{renderRow(item)}</div>
              ))}
            </ScrollContainer>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
