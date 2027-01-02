import { cva, type VariantProps } from 'class-variance-authority'
import * as ToggleGroupPrimitive from 'radix-ui/toggle-group'
import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

type ToggleGroupVariant = 'default' | 'outline' | 'pills'
type ToggleGroupSize = 'sm' | 'default'

const ToggleGroupContext = React.createContext<{
  variant: ToggleGroupVariant
  size: ToggleGroupSize
}>({
  variant: 'default',
  size: 'default'
})

const toggleGroupVariants = cva('group/toggle-group', {
  variants: {
    variant: {
      default: 'inline-flex items-center gap-1',
      outline: 'inline-flex items-center rounded-lg border border-border/60 bg-transparent p-0.5',
      pills: 'flex flex-wrap items-center gap-1.5'
    }
  },
  defaultVariants: {
    variant: 'default'
  }
})

const toggleGroupItemVariants = cva(
  [
    'inline-flex shrink-0 cursor-pointer items-center justify-center font-medium whitespace-nowrap',
    'transition-colors',
    'forced-colors:data-[state=on]:bg-[Highlight] forced-colors:data-[state=on]:text-[HighlightText] forced-colors:data-[state=on]:forced-color-adjust-none',
    'forced-colors:data-[state=on]:focus-visible:outline-[CanvasText]',
    'disabled:pointer-events-none disabled:opacity-50',
    '[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*="size-"])]:size-3.5'
  ],
  {
    variants: {
      variant: {
        default: [
          'rounded-md bg-transparent text-muted-foreground',
          'hover:bg-muted/60 hover:text-foreground',
          'data-[state=on]:bg-muted data-[state=on]:text-foreground'
        ],
        outline: [
          'rounded-[6px] bg-transparent text-muted-foreground',
          'hover:text-foreground',
          'data-[state=on]:bg-muted data-[state=on]:text-foreground'
        ],
        pills: [
          'rounded-full text-muted-foreground',
          'data-[state=off]:bg-foreground/[0.06] data-[state=off]:hover:bg-foreground/[0.11] data-[state=off]:hover:text-foreground',
          'dark:data-[state=off]:bg-foreground/[0.07] dark:data-[state=off]:hover:bg-foreground/[0.13]',
          'data-[state=on]:bg-foreground data-[state=on]:text-background',
          'not-forced-colors:data-[state=on]:hover:bg-foreground/90 not-forced-colors:data-[state=on]:hover:text-background'
        ]
      },
      size: {
        sm: 'h-7 gap-1.5 px-2.5 text-xs',
        default: 'h-8 gap-1.5 px-3 text-[13px]'
      }
    },
    compoundVariants: [
      { variant: 'pills', size: 'sm', className: 'px-3' },
      { variant: 'pills', size: 'default', className: 'px-3.5' }
    ],
    defaultVariants: {
      variant: 'default',
      size: 'default'
    }
  }
)

export type ToggleGroupProps = React.ComponentProps<typeof ToggleGroupPrimitive.Root> &
  VariantProps<typeof toggleGroupVariants> & {
    size?: ToggleGroupSize
  }

function ToggleGroup({ className, variant = 'default', size = 'default', children, ...props }: ToggleGroupProps) {
  const resolvedVariant: ToggleGroupVariant = variant ?? 'default'
  const contextValue = React.useMemo(() => ({ variant: resolvedVariant, size }), [resolvedVariant, size])

  return (
    <ToggleGroupContext value={contextValue}>
      <ToggleGroupPrimitive.Root
        data-slot="toggle-group"
        data-variant={resolvedVariant}
        data-size={size}
        className={cn(toggleGroupVariants({ variant: resolvedVariant }), className)}
        {...props}>
        {children}
      </ToggleGroupPrimitive.Root>
    </ToggleGroupContext>
  )
}

export type ToggleGroupItemProps = React.ComponentProps<typeof ToggleGroupPrimitive.Item> &
  VariantProps<typeof toggleGroupItemVariants>

function ToggleGroupItem({ className, variant, size, children, ...props }: ToggleGroupItemProps) {
  const context = React.use(ToggleGroupContext)
  const resolvedVariant = variant ?? context.variant
  const resolvedSize = size ?? context.size

  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      data-variant={resolvedVariant}
      data-size={resolvedSize}
      className={cn(toggleGroupItemVariants({ variant: resolvedVariant, size: resolvedSize }), className)}
      {...props}>
      {children}
    </ToggleGroupPrimitive.Item>
  )
}

export { ToggleGroup, ToggleGroupItem, toggleGroupItemVariants, toggleGroupVariants }
