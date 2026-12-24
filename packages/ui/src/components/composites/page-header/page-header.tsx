import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

type PageHeaderProps = Omit<React.ComponentProps<'div'>, 'title'> & {
  title: React.ReactNode
  titleClassName?: string
  action?: React.ReactNode
  bordered?: boolean
}

function PageHeader({ title, titleClassName, action, bordered, className, ...props }: PageHeaderProps) {
  return (
    <div
      data-slot="page-header"
      className={cn(
        'mt-2 mb-2 flex h-8 shrink-0 items-center justify-between gap-2 pr-3 pl-5',
        bordered && 'border-b-[0.5px] border-border',
        className
      )}
      {...props}>
      <h2
        // Truncates like `truncate`; the clip margin keeps the halo of a control in the title visible.
        className={cn(
          'min-w-0 flex-1 overflow-clip text-sm/(--line-height-body-sm) font-medium text-ellipsis whitespace-nowrap text-foreground [overflow-clip-margin:3px]',
          titleClassName
        )}>
        {title}
      </h2>
      {action}
    </div>
  )
}

PageHeader.displayName = 'PageHeader'

export { PageHeader }
export type { PageHeaderProps }
