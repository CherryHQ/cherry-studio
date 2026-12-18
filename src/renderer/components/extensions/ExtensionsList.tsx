import type { ComponentProps } from 'react'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

/** Two columns once the list is wide enough; needs an `@container` ancestor. */
export const extensionsListGridClassName = 'grid grid-cols-1 gap-x-12 gap-y-2 @[640px]:grid-cols-2'

/** Borderless row that bleeds 12px so its content lines up with the page title. */
export const extensionsListRowClassName =
  'group -mx-3 cursor-pointer rounded-[14px] px-3 py-2.5 transition-colors hover:bg-accent'

/** Overflow menus stay out of the way until their row is hovered or focused. */
export const extensionsRowMoreClassName =
  'size-7 rounded-full text-muted-foreground opacity-0 hover:bg-foreground/12 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100'

/** Tabs that look like the Discover category pills. */
export const extensionsPillTabsListClassName = 'h-auto shrink-0 justify-start gap-1 border-0 bg-transparent p-0'
export const extensionsPillTabClassName =
  'h-7 flex-none rounded-full px-3 py-0 text-[13px] font-normal text-muted-foreground shadow-none after:hidden hover:bg-accent/60 hover:text-foreground data-[state=active]:bg-accent data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:shadow-none dark:data-[state=active]:bg-accent'

/** Splits a list into pairs so a row virtualizer can lay them out in two columns. */
export function pairRows<T>(items: readonly T[]): T[][] {
  const rows: T[][] = []
  for (let index = 0; index < items.length; index += 2) rows.push(items.slice(index, index + 2))
  return rows
}

/** Round icon-only row action; the label is its tooltip and accessible name. */
export function ExtensionsRowAction({
  label,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof Button>, 'aria-label'> & { label: string; 'aria-label'?: string }) {
  return (
    <Tooltip content={label} asChild>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={props['aria-label'] ?? label}
        className={cn(
          'size-7 min-h-0 shrink-0 rounded-full bg-foreground/7 p-0 text-muted-foreground shadow-none hover:bg-foreground/12 hover:text-foreground [&_svg]:size-3.5',
          className
        )}
        {...props}>
        {children}
      </Button>
    </Tooltip>
  )
}
