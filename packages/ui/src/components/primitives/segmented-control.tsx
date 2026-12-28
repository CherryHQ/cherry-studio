import * as RadioGroupPrimitive from '@radix-ui/react-radio-group'
import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

import { useSlidingIndicator } from '../../hooks/use-sliding-indicator'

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

const FALLBACK_OPTION_WIDTH_PX = 60
const FALLBACK_PADDING_LEFT_PX = 2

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
  const [uncontrolledValue, setUncontrolledValue] = React.useState<TValue | undefined>(initialDefault)
  const activeValue = value !== undefined ? value : uncontrolledValue
  const itemsKey = options.map((option) => option.value).join('\0')

  const { containerRef, registerItem, indicator, animate } = useSlidingIndicator<HTMLDivElement, HTMLButtonElement>({
    axis: 'x',
    activeKey: activeValue,
    itemsKey,
    getFallback: (activeIndex) => ({
      offset: FALLBACK_PADDING_LEFT_PX + activeIndex * FALLBACK_OPTION_WIDTH_PX,
      size: FALLBACK_OPTION_WIDTH_PX
    })
  })

  return (
    <RadioGroupPrimitive.Root
      ref={containerRef}
      data-slot="segmented-control"
      data-size={size}
      orientation="horizontal"
      value={value}
      defaultValue={initialDefault}
      disabled={disabled}
      onValueChange={(nextValue) => {
        if (value === undefined) {
          setUncontrolledValue(nextValue as TValue)
        }
        onValueChange?.(nextValue as TValue)
      }}
      className={cn(
        'relative inline-flex items-center rounded-lg bg-foreground/[0.05] p-0.5 dark:bg-foreground/[0.06]',
        disabled && 'pointer-events-none opacity-50',
        className
      )}
      {...props}>
      {indicator ? (
        <span
          aria-hidden="true"
          data-slot="segmented-control-indicator"
          className={cn(
            'pointer-events-none absolute top-0.5 bottom-0.5 left-0 z-0 rounded-[6px] bg-background shadow-xs will-change-transform dark:bg-foreground/[0.12] dark:shadow-none',
            animate
              ? 'transition-[transform,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
              : 'transition-none'
          )}
          style={{
            width: `${indicator.size}px`,
            transform: `translateX(${indicator.offset}px)`
          }}
        />
      ) : null}
      {options.map((option) => (
        <RadioGroupPrimitive.Item
          key={option.value}
          ref={(el) => registerItem(option.value, el)}
          value={option.value}
          disabled={disabled || option.disabled}
          className={cn(
            'relative z-10 inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[6px] font-medium whitespace-nowrap text-muted-foreground transition-[color,background-color,box-shadow]',
            'hover:text-foreground disabled:pointer-events-none disabled:opacity-50',
            // Segments paint in DOM order, so lift the focused one above the indicator and adjacent segments.
            'focus-visible:z-20',
            size === 'sm' ? 'h-7 gap-1.5 px-2.5 text-xs' : 'h-8 gap-1.5 px-3 text-[13px]',
            'data-[state=checked]:text-foreground',
            !indicator &&
              'data-[state=checked]:bg-background data-[state=checked]:shadow-xs dark:data-[state=checked]:bg-foreground/[0.12] dark:data-[state=checked]:shadow-none'
          )}>
          {option.label}
        </RadioGroupPrimitive.Item>
      ))}
    </RadioGroupPrimitive.Root>
  )
}

export { SegmentedControl }
