'use client'

import { cva, type VariantProps } from 'class-variance-authority'
import { Check, ChevronDown, X } from 'lucide-react'
import * as React from 'react'

import { Button } from '@cherrystudio/ui/components/primitives/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@cherrystudio/ui/components/primitives/command'
import { Input } from '@cherrystudio/ui/components/primitives/input'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@cherrystudio/ui/components/primitives/popover'
import { cn } from '@cherrystudio/ui/lib/utils'

// ==================== Variants ====================

const comboboxTriggerVariants = cva(
  cn(
    'inline-flex items-center justify-between rounded-md border-1 text-sm font-normal transition-colors outline-none',
    'bg-muted/20',
    'text-foreground'
  ),
  {
    variants: {
      state: {
        default: 'border-border focus-visible:border-ring',
        error: 'border border-destructive!',
        disabled: 'pointer-events-none cursor-not-allowed opacity-50'
      },
      size: {
        sm: 'gap-1 px-2 text-xs',
        default: 'gap-2 px-3',
        lg: 'gap-2 px-4'
      }
    },
    defaultVariants: {
      state: 'default',
      size: 'default'
    }
  }
)

const comboboxItemVariants = cva(
  'relative flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-[color] outline-none select-none',
  {
    variants: {
      state: {
        default: 'hover:bg-accent data-[selected=true]:bg-accent',
        selected: 'bg-primary/10 text-primary',
        disabled: 'pointer-events-none cursor-not-allowed opacity-50'
      }
    },
    defaultVariants: {
      state: 'default'
    }
  }
)

const comboboxInputSizeClasses = {
  sm: 'h-8 px-2 text-xs',
  default: 'h-9 px-3 text-sm',
  lg: 'h-10 px-4 text-sm'
}

// ==================== Types ====================

export type ComboboxOption<TExtra extends object = Record<never, never>> = {
  value: string
  label: string
  group?: string
  disabled?: boolean
  icon?: React.ReactNode
  description?: string
} & TExtra

export type ComboboxSearchPlacement = 'content' | 'trigger'

interface ComboboxOptionListProps<TExtra extends object> {
  emptyText: string
  isSelected: (value: string) => boolean
  manualFilterEnabled: boolean
  multiple: boolean
  onSelect: (value: string) => void
  options: ComboboxOption<TExtra>[]
  renderOptionContent: (option: ComboboxOption<TExtra>) => React.ReactNode
  visibleOptions: ComboboxOption<TExtra>[]
}

function ComboboxOptionList<TExtra extends object>({
  emptyText,
  isSelected,
  manualFilterEnabled,
  multiple,
  onSelect,
  options,
  renderOptionContent,
  visibleOptions
}: ComboboxOptionListProps<TExtra>) {
  const renderOption = (option: ComboboxOption<TExtra>, fallbackToLabel: boolean) => (
    <CommandItem
      key={option.value}
      value={fallbackToLabel ? option.value || option.label : option.value}
      keywords={[option.label, option.description ?? '', option.group ?? '']}
      disabled={option.disabled}
      aria-checked={multiple ? isSelected(option.value) : undefined}
      onSelect={() => onSelect(option.value)}
      className={cn(comboboxItemVariants({ state: option.disabled ? 'disabled' : 'default' }))}>
      {renderOptionContent(option)}
    </CommandItem>
  )

  const renderOptionGroups = (groupOptions: ComboboxOption<TExtra>[], fallbackToLabel: boolean) => {
    const groups = new Map<string | undefined, ComboboxOption<TExtra>[]>()

    for (const option of groupOptions) {
      const optionsInGroup = groups.get(option.group) ?? []
      optionsInGroup.push(option)
      groups.set(option.group, optionsInGroup)
    }

    return Array.from(groups.entries()).map(([group, optionsInGroup], index) => (
      <CommandGroup key={`${group ?? 'ungrouped'}:${index}`} heading={group}>
        {optionsInGroup.map((option) => renderOption(option, fallbackToLabel))}
      </CommandGroup>
    ))
  }

  return (
    <CommandList aria-multiselectable={multiple || undefined}>
      {manualFilterEnabled ? (
        visibleOptions.length === 0 ? (
          <div className="py-6 text-center text-sm text-muted-foreground">{emptyText}</div>
        ) : (
          renderOptionGroups(visibleOptions, true)
        )
      ) : (
        <>
          <CommandEmpty>{emptyText}</CommandEmpty>
          {renderOptionGroups(options, false)}
        </>
      )}
    </CommandList>
  )
}

export interface ComboboxProps<TExtra extends object = Record<never, never>> extends Omit<
  VariantProps<typeof comboboxTriggerVariants>,
  'state'
> {
  // Data source
  options: ComboboxOption<TExtra>[]
  /**
   * In multiple mode, a non-empty scalar selects one item and an empty scalar selects none.
   * Single mode uses the first array entry.
   */
  value?: string | string[]
  /** Initial uncontrolled selection, with the same conventions as value. */
  defaultValue?: string | string[]
  /** Emits a scalar in single mode and an array in multiple mode. */
  onChange?: (value: string | string[]) => void

  // Mode
  multiple?: boolean

  // Custom rendering
  renderOption?: (option: ComboboxOption<TExtra>) => React.ReactNode
  renderValue?: (value: string | string[], options: ComboboxOption<TExtra>[]) => React.ReactNode

  // Search
  searchable?: boolean
  searchPlacement?: ComboboxSearchPlacement
  searchPlaceholder?: string
  emptyText?: string
  /** Aria-label for the remove tag button. Receives the selected option label. */
  getRemoveTagAriaLabel?: (optionLabel: string) => string
  onSearch?: (search: string) => void
  filterOption?: (option: ComboboxOption<TExtra>, search: string) => boolean

  // State
  error?: boolean
  disabled?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void

  // Styling
  placeholder?: string
  className?: string
  popoverClassName?: string
  popoverAlign?: React.ComponentProps<typeof PopoverContent>['align']
  portalContainer?: React.ComponentProps<typeof PopoverContent>['portalContainer']
  triggerStyle?: React.CSSProperties
  width?: string | number
  'aria-label'?: React.AriaAttributes['aria-label']

  // Other
  name?: string
  'aria-labelledby'?: React.AriaAttributes['aria-labelledby']
}

// ==================== Component ====================

function toSelectedValues(value: string | string[] | undefined): string[] {
  if (typeof value === 'string') return value.length > 0 ? [value] : []

  return value ?? []
}

export function Combobox<TExtra extends object = Record<never, never>>({
  options,
  value: controlledValue,
  defaultValue,
  onChange,
  multiple = false,
  renderOption,
  renderValue,
  searchable = true,
  searchPlacement = 'content',
  searchPlaceholder = 'Search...',
  emptyText = 'No results found.',
  getRemoveTagAriaLabel = (optionLabel) => `Remove ${optionLabel}`,
  onSearch,
  filterOption,
  error = false,
  disabled = false,
  open: controlledOpen,
  onOpenChange,
  placeholder = 'Please Select',
  className,
  popoverClassName,
  popoverAlign,
  portalContainer,
  triggerStyle,
  width,
  size,
  'aria-label': ariaLabel,
  name,
  'aria-labelledby': ariaLabelledBy
}: ComboboxProps<TExtra>) {
  // ==================== State ====================
  const [internalOpen, setInternalOpen] = React.useState(false)
  const [internalValues, setInternalValues] = React.useState(() => toSelectedValues(defaultValue))
  const [triggerSearch, setTriggerSearch] = React.useState('')
  const [contentSearch, setContentSearch] = React.useState('')
  const [activeValue, setActiveValue] = React.useState('')
  const triggerInputRef = React.useRef<HTMLInputElement>(null)
  const defaultValueLabelId = React.useId()
  const defaultTriggerLabelledBy = ariaLabelledBy ? `${ariaLabelledBy} ${defaultValueLabelId}` : undefined

  const open = controlledOpen ?? internalOpen

  const setOpen = React.useCallback(
    (nextOpen: boolean) => {
      if (onOpenChange) {
        onOpenChange(nextOpen)
      } else {
        setInternalOpen(nextOpen)
      }
    },
    [onOpenChange]
  )

  const selectedValues = toSelectedValues(controlledValue ?? internalValues)
  const singleValue = selectedValues[0] ?? ''

  const setValue = (newValue: string | string[]) => {
    if (controlledValue === undefined) {
      setInternalValues(toSelectedValues(newValue))
    }

    onChange?.(newValue)
  }

  const selectedOption = !multiple ? options.find((opt) => opt.value === singleValue) : undefined

  // Seed cmdk's active (highlighted) descendant to the current selection each
  // time the list opens. Without this, cmdk defaults the highlight to the first
  // option, making it look selected even when another option is the real value.
  React.useEffect(() => {
    if (open && !multiple) {
      setActiveValue(singleValue)
    }
  }, [open, multiple, singleValue])

  const triggerSearchEnabled = searchable && searchPlacement === 'trigger' && !multiple
  const contentSearchEnabled = searchable && !triggerSearchEnabled
  const manualFilterEnabled = triggerSearchEnabled || (contentSearchEnabled && Boolean(filterOption))
  const activeSearch = triggerSearchEnabled ? triggerSearch : contentSearch
  const normalizedSearch = activeSearch.trim().toLowerCase()

  const visibleOptions = React.useMemo(() => {
    if (!manualFilterEnabled || !normalizedSearch) {
      return options
    }

    return options.filter((option) => {
      if (filterOption) {
        return filterOption(option, activeSearch)
      }

      return [option.label, option.value, option.description, option.group]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(normalizedSearch)
    })
  }, [activeSearch, filterOption, manualFilterEnabled, normalizedSearch, options])

  // ==================== Handlers ====================

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)

    if (!nextOpen) {
      if (triggerSearch || contentSearch) {
        onSearch?.('')
      }

      setTriggerSearch('')
      setContentSearch('')

      return
    }

    if (triggerSearchEnabled) {
      setTriggerSearch('')
    }
  }

  const handleSelect = (selectedValue: string) => {
    if (multiple) {
      const newValues = selectedValues.includes(selectedValue)
        ? selectedValues.filter((v) => v !== selectedValue)
        : [...selectedValues, selectedValue]

      setValue(newValues)
    } else {
      if (selectedValue !== singleValue) {
        setValue(selectedValue)
      }

      handleOpenChange(false)
    }
  }

  const handleRemoveTag = (tagValue: string, e: React.MouseEvent | React.KeyboardEvent): void => {
    e.preventDefault()
    e.stopPropagation()

    if (multiple) {
      setValue(selectedValues.filter((v) => v !== tagValue))
    }
  }

  const handleRemoveTagKeyDown = (tagValue: string, e: React.KeyboardEvent): void => {
    if (e.key === 'Enter' || e.key === ' ') {
      handleRemoveTag(tagValue, e)
    }
  }

  const isSelected = (optionValue: string): boolean => {
    if (multiple) {
      return selectedValues.includes(optionValue)
    }

    return singleValue === optionValue
  }

  const handleTriggerInputFocus = (event: React.FocusEvent<HTMLInputElement>) => {
    if (!triggerSearchEnabled) {
      return
    }

    if (!open) {
      handleOpenChange(true)
    }

    event.currentTarget.select()
  }

  const handleTriggerInputMouseDown = () => {
    if (!triggerSearchEnabled || open) {
      return
    }

    handleOpenChange(true)
  }

  const handleTriggerInputClick = (event: React.MouseEvent<HTMLInputElement>) => {
    if (!triggerSearchEnabled) {
      return
    }

    event.preventDefault()
    event.currentTarget.focus()

    if (!open) {
      handleOpenChange(true)
    }
  }

  const handleTriggerInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const nextSearch = event.target.value
    setTriggerSearch(nextSearch)
    onSearch?.(nextSearch)

    if (!open) {
      setOpen(true)
    }
  }

  const handleTriggerInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!triggerSearchEnabled) {
      return
    }

    if (event.key === 'Escape') {
      handleOpenChange(false)

      return
    }

    if (event.key === 'Enter') {
      if (!normalizedSearch) {
        event.preventDefault()
        handleOpenChange(false)

        return
      }

      const firstEnabledOption = visibleOptions.find((option) => !option.disabled)

      if (firstEnabledOption) {
        event.preventDefault()
        handleSelect(firstEnabledOption.value)
      }

      return
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault()

      if (!open) {
        handleOpenChange(true)
      }
    }
  }

  const handleContentSearchChange = (nextSearch: string) => {
    setContentSearch(nextSearch)
    onSearch?.(nextSearch)
  }

  // ==================== Render Helpers ====================

  const renderTriggerContent = () => {
    if (renderValue) {
      return renderValue(multiple ? selectedValues : singleValue, options)
    }

    if (multiple) {
      if (selectedValues.length === 0) {
        return <span className="text-muted-foreground">{placeholder}</span>
      }

      const selectedOptions = options.filter((opt) => selectedValues.includes(opt.value))

      return (
        <div className="flex min-w-0 flex-1 flex-wrap gap-1">
          {selectedOptions.map((option) => (
            <span
              key={option.value}
              className={cn(
                'bg-primary/10 text-primary',
                'gap-1 px-2 py-0.5',
                'inline-flex items-center rounded',
                'text-xs'
              )}>
              {option.label}
              <button
                type="button"
                aria-label={getRemoveTagAriaLabel(option.label)}
                className="inline-flex size-3 cursor-pointer items-center justify-center opacity-70 hover:text-foreground hover:opacity-100"
                onClick={(e) => handleRemoveTag(option.value, e)}
                onKeyDown={(e) => handleRemoveTagKeyDown(option.value, e)}>
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )
    }

    const selectedOption = options.find((opt) => opt.value === singleValue)

    if (selectedOption) {
      return (
        <div className="flex min-w-0 flex-1 items-center gap-2 truncate">
          {selectedOption.icon}
          <span className="truncate">{selectedOption.label}</span>
        </div>
      )
    }

    return <span className="text-muted-foreground">{placeholder}</span>
  }

  const renderTriggerInput = () => {
    const triggerInputValue = open ? triggerSearch : (selectedOption?.label ?? '')
    const triggerInputPlaceholder = open ? (selectedOption?.label ?? placeholder) : placeholder
    const inputSize = size ?? 'default'

    return (
      <PopoverAnchor asChild>
        <div className="relative" style={{ width: triggerWidth }}>
          <PopoverTrigger asChild>
            <Input
              ref={triggerInputRef}
              type="text"
              value={triggerInputValue}
              placeholder={triggerInputPlaceholder}
              disabled={disabled}
              aria-label={ariaLabel}
              aria-labelledby={ariaLabelledBy}
              aria-expanded={open}
              aria-invalid={error}
              role="combobox"
              autoComplete="off"
              spellCheck={false}
              onFocus={handleTriggerInputFocus}
              onMouseDown={handleTriggerInputMouseDown}
              onClick={handleTriggerInputClick}
              onChange={handleTriggerInputChange}
              onKeyDown={handleTriggerInputKeyDown}
              style={triggerStyle}
              className={cn(
                'w-full rounded-md border-1 bg-muted/20 pr-8 shadow-none transition-colors',
                'focus-visible:border-ring',
                error && 'border-destructive!',
                disabled && 'cursor-not-allowed opacity-50',
                comboboxInputSizeClasses[inputSize],
                className
              )}
            />
          </PopoverTrigger>
          <ChevronDown
            className={cn(
              'pointer-events-none absolute top-1/2 right-3 size-4 shrink-0 -translate-y-1/2 opacity-50 transition-transform',
              open && 'rotate-180'
            )}
          />
        </div>
      </PopoverAnchor>
    )
  }

  const renderMultiTrigger = () => {
    const inputSize = size ?? 'default'

    return (
      <PopoverTrigger asChild>
        <div
          role="combobox"
          tabIndex={disabled ? -1 : 0}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-expanded={open}
          aria-invalid={error}
          aria-disabled={disabled}
          style={{ width: triggerWidth, ...triggerStyle }}
          className={cn(
            comboboxTriggerVariants({ state, size }),
            comboboxInputSizeClasses[inputSize],
            'cursor-pointer',
            className
          )}
          onKeyDown={(event) => {
            if (disabled) return

            if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') {
              event.preventDefault()
              handleOpenChange(true)
            }
          }}>
          {renderTriggerContent()}
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </div>
      </PopoverTrigger>
    )
  }

  const renderOptionContent = (option: ComboboxOption<TExtra>) => {
    if (renderOption) {
      return renderOption(option)
    }

    return (
      <>
        {option.icon && <span className="shrink-0">{option.icon}</span>}
        <div className="min-w-0 flex-1">
          <div className="truncate">{option.label}</div>
          {option.description && <div className="truncate text-xs text-muted-foreground">{option.description}</div>}
        </div>
        {isSelected(option.value) && <Check className="size-4 shrink-0 text-primary" />}
      </>
    )
  }

  // ==================== Render ====================

  const state = disabled ? 'disabled' : error ? 'error' : 'default'
  const triggerWidth = width ? (typeof width === 'number' ? `${width}px` : width) : undefined

  const popoverWidth =
    typeof triggerWidth === 'string' && triggerWidth.trim().endsWith('%')
      ? 'var(--radix-popover-trigger-width)'
      : triggerWidth

  const commandProps: Pick<React.ComponentProps<typeof Command>, 'value' | 'onValueChange'> = {}

  if (!multiple) {
    commandProps.value = activeValue
    commandProps.onValueChange = setActiveValue
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      {triggerSearchEnabled ? (
        renderTriggerInput()
      ) : multiple ? (
        renderMultiTrigger()
      ) : (
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size={size}
            disabled={disabled}
            style={{ width: triggerWidth, ...triggerStyle }}
            className={cn(comboboxTriggerVariants({ state, size }), className)}
            aria-label={ariaLabel}
            aria-labelledby={defaultTriggerLabelledBy}
            aria-expanded={open}
            aria-invalid={error}>
            <span id={defaultValueLabelId} className="contents">
              {renderTriggerContent()}
            </span>
            <ChevronDown className="size-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
      )}
      <PopoverContent
        className={cn('rounded-md p-0', popoverClassName)}
        align={popoverAlign}
        portalContainer={portalContainer}
        style={{ width: popoverWidth }}
        onOpenAutoFocus={(event) => {
          if (!triggerSearchEnabled) {
            return
          }

          event.preventDefault()
          triggerInputRef.current?.focus()
        }}>
        <Command shouldFilter={!manualFilterEnabled} {...commandProps}>
          {contentSearchEnabled && (
            <CommandInput
              placeholder={searchPlaceholder}
              className="h-9 rounded-none"
              onValueChange={handleContentSearchChange}
            />
          )}
          <ComboboxOptionList
            emptyText={emptyText}
            isSelected={isSelected}
            manualFilterEnabled={manualFilterEnabled}
            multiple={multiple}
            onSelect={handleSelect}
            options={options}
            renderOptionContent={renderOptionContent}
            visibleOptions={visibleOptions}
          />
        </Command>
      </PopoverContent>
      {name && <input type="hidden" name={name} value={multiple ? JSON.stringify(selectedValues) : singleValue} />}
    </Popover>
  )
}
