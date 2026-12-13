import * as TabsPrimitive from '@radix-ui/react-tabs'
import { cva } from 'class-variance-authority'
import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

const TabsContext = React.createContext<{
  variant?: 'default' | 'line' | 'underline' | 'workflow'
  orientation?: 'horizontal' | 'vertical'
}>({
  variant: 'default',
  orientation: 'horizontal'
})

function Tabs({
  className,
  variant = 'default',
  orientation = 'horizontal',
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root> & {
  variant?: 'default' | 'line' | 'underline' | 'workflow'
}) {
  return (
    <TabsContext value={{ variant, orientation }}>
      <TabsPrimitive.Root
        data-slot="tabs"
        orientation={orientation}
        className={cn('flex flex-col gap-2', orientation === 'vertical' && 'flex-row', className)}
        {...props}
      />
    </TabsContext>
  )
}

const tabsListVariants = cva('inline-flex items-center justify-center', {
  variants: {
    variant: {
      default: 'h-8 w-fit rounded-lg bg-foreground/[0.05] p-0.5 text-muted-foreground dark:bg-foreground/[0.06]',
      line: 'justify-start gap-5 border-b-0 bg-transparent p-0',
      underline: 'justify-start gap-1 border-b-0 bg-transparent p-0',
      workflow: 'justify-start gap-3 border-b-0 bg-transparent p-0'
    },
    orientation: {
      horizontal: 'flex-row',
      vertical: 'h-fit flex-col'
    }
  },
  compoundVariants: [
    {
      variant: 'default',
      orientation: 'vertical',
      class: 'h-fit w-fit flex-col'
    },
    {
      variant: 'line',
      orientation: 'vertical',
      class: 'flex-col items-stretch gap-1 pb-0'
    }
  ],
  defaultVariants: {
    variant: 'default',
    orientation: 'horizontal'
  }
})

function TabsList({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  const { variant, orientation } = React.use(TabsContext)
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(tabsListVariants({ variant, orientation }), className)}
      {...props}
    />
  )
}

const tabsTriggerVariants = cva(
  [
    'inline-flex cursor-pointer items-center justify-center text-[13px] font-medium whitespace-nowrap',
    'disabled:pointer-events-none disabled:opacity-50',
    'transition-[color,background-color,box-shadow]',
    '[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*="size-"])]:size-4'
  ],
  {
    variants: {
      variant: {
        default: [
          'h-full flex-1 gap-1.5 rounded-[6px] px-2.5',
          'text-muted-foreground hover:text-foreground',
          'data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-xs',
          'dark:data-[state=active]:bg-foreground/[0.12] dark:data-[state=active]:text-foreground dark:data-[state=active]:shadow-none'
        ],
        line: [
          'relative gap-1.5 px-0.5 py-2',
          'font-normal text-muted-foreground hover:text-foreground',
          'rounded-sm focus-visible:text-foreground focus-visible:underline focus-visible:underline-offset-4',
          'data-[state=active]:font-medium data-[state=active]:text-foreground',
          'after:absolute after:rounded-full after:bg-transparent after:transition-colors',
          'data-[state=active]:after:bg-foreground'
        ],
        underline: [
          'relative gap-1.5 px-2.5 py-2',
          'font-normal text-muted-foreground hover:text-foreground',
          'rounded-sm focus-visible:text-foreground focus-visible:underline focus-visible:underline-offset-4',
          'data-[state=active]:font-medium data-[state=active]:text-foreground',
          'after:absolute after:rounded-full after:bg-transparent after:transition-colors',
          'data-[state=active]:after:bg-foreground'
        ],
        workflow: [
          'relative gap-1.5 px-1 py-1.5 text-sm font-normal',
          'text-muted-foreground hover:text-foreground',
          'rounded-sm focus-visible:text-foreground focus-visible:underline focus-visible:underline-offset-4',
          'data-[state=active]:font-semibold data-[state=active]:text-foreground',
          'data-[state=active]:underline data-[state=active]:decoration-1 data-[state=active]:underline-offset-4',
          "[&:not(:first-child)]:before:content-['›']",
          '[&:not(:first-child)]:before:mr-3 [&:not(:first-child)]:before:text-base',
          '[&:not(:first-child)]:before:font-normal [&:not(:first-child)]:before:no-underline',
          '[&:not(:first-child)]:before:text-muted-foreground'
        ]
      },
      orientation: {
        horizontal: '',
        vertical: 'rounded-md'
      }
    },
    compoundVariants: [
      {
        variant: 'line',
        orientation: 'horizontal',
        class: 'after:inset-x-0 after:bottom-0 after:h-[2px]'
      },
      {
        variant: 'line',
        orientation: 'vertical',
        class: [
          'justify-start px-2.5 py-1.5 after:inset-y-1.5 after:left-0 after:w-[2px]',
          'hover:bg-muted/50 data-[state=active]:bg-muted/60'
        ]
      },
      {
        variant: 'underline',
        orientation: 'horizontal',
        class: 'after:inset-x-0 after:bottom-0 after:h-[2px]'
      }
    ],
    defaultVariants: {
      variant: 'default',
      orientation: 'horizontal'
    }
  }
)

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  const { variant, orientation } = React.use(TabsContext)
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(tabsTriggerVariants({ variant, orientation }), className)}
      {...props}
    />
  )
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  // Without a tabindex the browser makes a panel a Tab stop only when it scrolls with nothing focusable
  // inside, and a click no longer parks focus on a panel that cannot scroll; the radius shapes that halo.
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      tabIndex={undefined}
      className={cn('flex-1 rounded-lg', className)}
      {...props}
    />
  )
}

export { Tabs, TabsContent, TabsList, TabsTrigger }
