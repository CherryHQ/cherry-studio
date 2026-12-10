import { Check, ChevronDown } from 'lucide-react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { useCallback, useMemo, useRef, useState } from 'react'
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
  const listboxRef = useRef<HTMLDivElement | null>(null)
  const { t } = useTranslation()
  const popoverPlacement = placementMap[placement]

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

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      setOpen((currentOpen) => !currentOpen)
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setOpen(true)
    }
  }

  const getEnabledOptions = useCallback(
    () => Array.from(listboxRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)') ?? []),
    []
  )

  const handleOpenAutoFocus = useCallback(
    (event: Event) => {
      const enabled = getEnabledOptions()
      const target = enabled.find((el) => el.getAttribute('aria-selected') === 'true') ?? enabled[0]
      if (!target) return
      event.preventDefault()
      target.focus({ preventScroll: true })
      // The popover is still being positioned on mount, so reveal the row once layout has settled.
      requestAnimationFrame(() => target.scrollIntoView?.({ block: 'nearest' }))
    },
    [getEnabledOptions]
  )

  const handleContentKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      setOpen(false)
    }
  }

  const handleListboxKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = getEnabledOptions()
    if (enabled.length === 0) return
    const current = enabled.indexOf(document.activeElement as HTMLElement)
    let next: number
    switch (event.key) {
      case 'ArrowDown':
        next = current < 0 ? 0 : Math.min(current + 1, enabled.length - 1)
        break
      case 'ArrowUp':
        next = current < 0 ? enabled.length - 1 : Math.max(current - 1, 0)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = enabled.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    enabled[next]?.focus()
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

      return (
        <button
          key={String(option.value)}
          type="button"
          role="option"
          aria-selected={isSelected}
          tabIndex={-1}
          disabled={disabled || option.disabled}
          className={cn(
            'flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-hidden transition-[color]',
            'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground',
            'disabled:pointer-events-none disabled:opacity-50',
            level > 0 && 'pl-4'
          )}
          onClick={() => handleOptionSelect(option)}>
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
          aria-label={ariaLabel || accessibleLabel || undefined}
          aria-expanded={open && !disabled}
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
        className="w-auto min-w-(--radix-popover-trigger-width) p-1"
        onOpenAutoFocus={handleOpenAutoFocus}
        onKeyDown={handleContentKeyDown}>
        <ScrollArea
          type="auto"
          className="max-h-[min(20rem,calc(var(--radix-popover-content-available-height)-0.5rem))]"
          viewportProps={{
            ref: listboxRef,
            role: 'listbox',
            'aria-multiselectable': multiple || undefined,
            onKeyDown: handleListboxKeyDown
          }}>
          {renderOptions(options)}
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

export default Selector
