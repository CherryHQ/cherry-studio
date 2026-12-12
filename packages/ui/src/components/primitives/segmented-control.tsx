import * as RadioGroupPrimitive from '@radix-ui/react-radio-group'
import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

export interface SegmentedControlOption<TValue extends string = string> {
  value: TValue
  label: React.ReactNode
  disabled?: boolean
}

export interface SegmentedControlProps<TValue extends string = string> extends Omit<
  React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Root>,
  'value' | 'defaultValue' | 'onValueChange' | 'orientation'
> {
  options: readonly SegmentedControlOption<TValue>[]
  value?: TValue
  defaultValue?: TValue
  onValueChange?: (value: TValue) => void
  disabled?: boolean
  size?: 'sm' | 'default'
}

function SegmentedControl<TValue extends string = string>({
  options,
  value,
  defaultValue,
  onValueChange,
  disabled = false,
  size = 'default',
  className,
  ...props
}: SegmentedControlProps<TValue>) {
  const initialDefault = value === undefined ? (defaultValue ?? options[0]?.value) : undefined

  return (
    <RadioGroupPrimitive.Root
      data-slot="segmented-control"
      data-size={size}
      orientation="horizontal"
      value={value}
      defaultValue={initialDefault}
      disabled={disabled}
      onValueChange={(nextValue) => onValueChange?.(nextValue as TValue)}
      className={cn(
        'inline-flex items-center rounded-lg bg-foreground/[0.05] p-0.5 dark:bg-foreground/[0.06]',
        disabled && 'pointer-events-none opacity-50',
        className
      )}
      {...props}>
      {options.map((option) => (
        <RadioGroupPrimitive.Item
          key={option.value}
          value={option.value}
          disabled={disabled || option.disabled}
          className={cn(
            'inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[6px] font-medium whitespace-nowrap text-muted-foreground transition-[color,background-color,box-shadow]',
            'hover:text-foreground disabled:pointer-events-none disabled:opacity-50',
            // Segments paint in DOM order, so lift the focused one above the next segment's fill.
            'focus-visible:relative focus-visible:z-10',
            size === 'sm' ? 'h-7 gap-1.5 px-2.5 text-xs' : 'h-8 gap-1.5 px-3 text-[13px]',
            'data-[state=checked]:bg-background data-[state=checked]:text-foreground data-[state=checked]:shadow-xs',
            'dark:data-[state=checked]:bg-foreground/[0.12] dark:data-[state=checked]:text-foreground dark:data-[state=checked]:shadow-none'
          )}>
          {option.label}
        </RadioGroupPrimitive.Item>
      ))}
    </RadioGroupPrimitive.Root>
  )
}

export { SegmentedControl }
