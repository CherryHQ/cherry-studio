import { Check, ChevronDown } from 'lucide-react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { getNodeText } from '@renderer/utils/reactNodeText'

interface SelectorOption<V = string | number> {
  label: string | ReactNode
  value: V
  type?: 'group'
  options?: SelectorOption<V>[]
  disabled?: boolean
}

interface BaseSelectorProps<V = string | number> {
  'aria-label'?: string
  options: SelectorOption<V>[]
  placeholder?: string
  placement?: 'topLeft' | 'topCenter' | 'topRight' | 'bottomLeft' | 'bottomCenter' | 'bottomRight' | 'top' | 'bottom'
  style?: CSSProperties
  /** 字体大小 */
  size?: number
  /** 是否禁用 */
  disabled?: boolean
}

interface SingleSelectorProps<V> extends BaseSelectorProps<V> {
  multiple?: false
  value?: V
  onChange: (value: V) => void
}

interface MultipleSelectorProps<V> extends BaseSelectorProps<V> {
  multiple: true
  value?: V[]
  onChange: (value: V[]) => void
}

export type SelectorProps<V = string | number> = SingleSelectorProps<V> | MultipleSelectorProps<V>

const placementMap: Record<
  NonNullable<BaseSelectorProps['placement']>,
  {
    side: 'top' | 'bottom'
    align: 'start' | 'center' | 'end'
  }
> = {
  topLeft: { side: 'top', align: 'start' },
  topCenter: { side: 'top', align: 'center' },
  topRight: { side: 'top', align: 'end' },
  bottomLeft: { side: 'bottom', align: 'start' },
  bottomCenter: { side: 'bottom', align: 'center' },
  bottomRight: { side: 'bottom', align: 'end' },
  top: { side: 'top', align: 'center' },
  bottom: { side: 'bottom', align: 'center' }
}

const isSameValue = <V extends string | number>(left: V, right: V) => left === right || String(left) === String(right)

const Selector = <V extends string | number>({
  'aria-label': ariaLabel,
  options,
  value,
  onChange,
  placement = 'bottomRight',
  size = 13,
  placeholder,
  style,
  disabled = false,
  multiple = false
}: SelectorProps<V>) => {
  const [open, setOpen] = useState(false)
  const { t } = useTranslation()
  const popoverPlacement = placementMap[placement]
  const listboxId = useId()
  const optionElementsRef = useRef(new Map<number, HTMLElement>())
  const typeaheadRef = useRef({ text: '', at: 0 })

  const selectedValues = useMemo(() => {
    if (multiple) {
      return (value as V[]) || []
    }
    return value !== undefined ? [value as V] : []
  }, [value, multiple])

  const label = useMemo(() => {
    if (selectedValues.length > 0) {
      const findLabels = (opts: SelectorOption<V>[]): (string | ReactNode)[] => {
        const labels: (string | ReactNode)[] = []
        for (const opt of opts) {
          if (selectedValues.some((v) => isSameValue(v, opt.value))) {
            labels.push(opt.label)
          }
          if (opt.options) {
            labels.push(...findLabels(opt.options))
          }
        }
        return labels
      }
      const labels = findLabels(options)
      if (labels.length === 0) return placeholder
      if (labels.length === 1) return labels[0]
      return t('common.selectedItems', { count: labels.length })
    }
    return placeholder
  }, [selectedValues, placeholder, options, t])

  const handleOpenChange = (nextOpen: boolean) => {
    if (disabled) return
    setOpen(nextOpen)
  }

  // Flattened selectable options in render order (group headers are not options).
  const flatOptions = useMemo(() => {
    const flat: SelectorOption<V>[] = []
    const walk = (opts: SelectorOption<V>[]) => {
      for (const opt of opts) {
        if (opt.type === 'group' || Boolean(opt.options?.length)) {
          walk(opt.options || [])
        } else {
          flat.push(opt)
        }
      }
    }
    walk(options)
    return flat
  }, [options])
  const optionIndexMap = useMemo(() => new Map(flatOptions.map((opt, index) => [opt, index])), [flatOptions])
  const optionId = useCallback((index: number) => `${listboxId}-option-${index}`, [listboxId])

  const isEnabledIndex = useCallback((index: number) => !flatOptions[index]?.disabled, [flatOptions])
  const findEnabledIndex = useCallback(
    (from: number, step: 1 | -1) => {
      if (flatOptions.length === 0) return -1
      let index = from
      for (let count = 0; count < flatOptions.length; count += 1) {
        index = (index + step + flatOptions.length) % flatOptions.length
        if (isEnabledIndex(index)) return index
      }
      return -1
    },
    [flatOptions.length, isEnabledIndex]
  )

  const [activeIndex, setActiveIndex] = useState(-1)

  // Opening the popup marks the selected (else first enabled) option active.
  // DOM focus stays on the combobox trigger, which drives the listbox via aria-activedescendant.
  // Initialized only when the popup opens: a selection change while open must
  // not reset the active option (e.g. toggling one multi-select entry).
  const openInitializedRef = useRef(false)
  useEffect(() => {
    if (!open) {
      openInitializedRef.current = false
      setActiveIndex(-1)
      typeaheadRef.current = { text: '', at: 0 }
      return
    }
    if (openInitializedRef.current) {
      if (activeIndex >= flatOptions.length) setActiveIndex(findEnabledIndex(-1, 1))
      return
    }
    openInitializedRef.current = true
    const selectedIndex = flatOptions.findIndex((opt) =>
      selectedValues.some((selectedValue) => isSameValue(selectedValue, opt.value))
    )
    const initialIndex = selectedIndex >= 0 && isEnabledIndex(selectedIndex) ? selectedIndex : findEnabledIndex(-1, 1)
    setActiveIndex(initialIndex)
  }, [open, flatOptions, selectedValues, isEnabledIndex, findEnabledIndex, activeIndex])

  useEffect(() => {
    if (activeIndex < 0) return
    optionElementsRef.current.get(activeIndex)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (!open) {
      // Combobox pattern: ArrowDown/ArrowUp (or Enter/Space) on the closed trigger open the popup.
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setOpen(true)
      }
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((current) => findEnabledIndex(current, 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((current) => findEnabledIndex(current, -1))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setActiveIndex(findEnabledIndex(-1, 1))
    } else if (event.key === 'End') {
      event.preventDefault()
      setActiveIndex(findEnabledIndex(0, -1))
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (activeIndex >= 0) {
        event.preventDefault()
        handleOptionSelect(flatOptions[activeIndex])
      }
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
    } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const now = Date.now()
      const buffer = now - typeaheadRef.current.at < 1000 ? typeaheadRef.current.text + event.key : event.key
      typeaheadRef.current = { text: buffer, at: now }
      const lower = buffer.toLowerCase()
      for (let step = 1; step <= flatOptions.length; step += 1) {
        const index = (activeIndex + step) % flatOptions.length
        const opt = flatOptions[index]
        if (
          opt &&
          isEnabledIndex(index) &&
          getNodeText(opt.label)
            .replace(/^[^\p{L}\p{N}]+/u, '')
            .toLowerCase()
            .startsWith(lower)
        ) {
          setActiveIndex(index)
          break
        }
      }
    }
  }

  const handleOptionSelect = (option: SelectorOption<V>) => {
    if (disabled || option.disabled) return

    if (multiple) {
      const isSelected = selectedValues.some((selectedValue) => isSameValue(selectedValue, option.value))
      const newValues = isSelected
        ? selectedValues.filter((selectedValue) => !isSameValue(selectedValue, option.value))
        : [...selectedValues, option.value]
      ;(onChange as MultipleSelectorProps<V>['onChange'])(newValues)
      return
    }

    ;(onChange as SingleSelectorProps<V>['onChange'])(option.value)
    setOpen(false)
  }

  const renderOptions = (opts: SelectorOption<V>[], level = 0) =>
    opts.map((option) => {
      const isGroup = option.type === 'group' || Boolean(option.options?.length)
      const isSelected = selectedValues.some((selectedValue) => isSameValue(selectedValue, option.value))

      if (isGroup) {
        return (
          <div key={String(option.value)} className="py-1">
            <div className="px-2 py-1 font-medium text-muted-foreground text-xs">{option.label}</div>
            <div className={cn(level > 0 && 'pl-2')}>{renderOptions(option.options || [], level + 1)}</div>
          </div>
        )
      }

      const optionIndex = optionIndexMap.get(option) ?? -1
      return (
        <button
          key={String(option.value)}
          id={optionIndex >= 0 ? optionId(optionIndex) : undefined}
          type="button"
          role="option"
          aria-selected={isSelected}
          data-active={optionIndex === activeIndex ? 'true' : undefined}
          ref={(element) => {
            if (element && optionIndex >= 0) optionElementsRef.current.set(optionIndex, element)
            else if (optionIndex >= 0) optionElementsRef.current.delete(optionIndex)
          }}
          disabled={disabled || option.disabled}
          tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()}
          className={cn(
            'flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-hidden transition-[color]',
            'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground',
            'data-active:bg-accent data-active:text-accent-foreground',
            'disabled:pointer-events-none disabled:opacity-50',
            level > 0 && 'pl-4'
          )}
          onClick={() => {
            // The clicked row becomes active, so the next Enter/Space acts on it rather than on the row
            // keyboard navigation left active.
            if (optionIndex >= 0) setActiveIndex(optionIndex)
            handleOptionSelect(option)
          }}>
          <span className="min-w-0 flex-1 truncate">{option.label}</span>
          <span className="flex w-5 shrink-0 items-center justify-end">{isSelected && <Check size={14} />}</span>
        </button>
      )
    })

  const isPlaceholder = Boolean(placeholder && label === placeholder)
  const accessibleLabel = getNodeText(label)

  return (
    <Popover open={open && !disabled} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          role="combobox"
          aria-haspopup="listbox"
          aria-controls={listboxId}
          aria-label={ariaLabel || accessibleLabel || undefined}
          aria-expanded={open && !disabled}
          aria-activedescendant={open && !disabled && activeIndex >= 0 ? optionId(activeIndex) : undefined}
          aria-disabled={disabled || undefined}
          tabIndex={disabled ? -1 : 0}
          className={cn(
            'min-w-0 text-left leading-none',
            open && !disabled && 'bg-secondary-active',
            disabled && 'cursor-not-allowed opacity-60',
            isPlaceholder && 'text-muted-foreground'
          )}
          onKeyDown={handleTriggerKeyDown}
          style={{ fontSize: size, ...style }}>
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align={popoverPlacement.align}
        side={popoverPlacement.side}
        // DOM focus stays on the combobox trigger.
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="w-auto min-w-(--radix-popover-trigger-width) p-1">
        <ScrollArea
          type="auto"
          className="max-h-[min(20rem,calc(var(--radix-popover-content-available-height)-0.5rem))]"
          viewportProps={{
            id: listboxId,
            role: 'listbox',
            tabIndex: -1,
            'aria-multiselectable': multiple || undefined
          }}>
          {renderOptions(options)}
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

export default Selector
