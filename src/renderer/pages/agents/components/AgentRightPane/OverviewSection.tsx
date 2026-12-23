import type { ReactNode } from 'react'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import { useOverviewDisclosure } from '@renderer/components/chat/agent/useOverviewDisclosure'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { cn } from '@renderer/utils/style'

export function OverviewSection({
  id,
  autoExpand,
  warning,
  collapsedSummary,
  title,
  icon,
  count,
  badge,
  action,
  children
}: {
  title: string
  icon?: ReactNode
  count?: ReactNode
  badge?: ReactNode
  action?: ReactNode
  children: ReactNode
  id: string
  autoExpand?: boolean
  warning?: boolean
  collapsedSummary?: ReactNode
}) {
  const { open, onOpenChange } = useOverviewDisclosure(id, autoExpand)
  const summary = (!open ? collapsedSummary : undefined) ?? badge ?? count
  return (
    <section aria-label={title} className="px-3">
      <Accordion type="single" collapsible value={open ? 'body' : ''} onValueChange={(value) => onOpenChange(!!value)}>
        <AccordionItem value="body" className="border-0 first:border-t-0">
          <div className="relative flex items-center [&>h3]:min-w-0 [&>h3]:flex-1">
            <AccordionTrigger className="min-h-7 min-w-0 cursor-pointer gap-2 py-1 text-[13px] leading-5 font-normal text-foreground [&>svg]:me-px [&>svg]:size-3.5 [&>svg]:-rotate-90 [&[data-state=open]>svg]:rotate-0">
              {icon && (
                <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-3.5 [&_svg]:stroke-[1.5]">
                  {icon}
                </span>
              )}
              <OverflowTitle title={title}>
                <span className="min-w-0 flex-1 truncate">{title}</span>
              </OverflowTitle>
              {summary != null && (
                <span
                  className={cn(
                    'max-w-1/2 truncate text-[11px] tabular-nums',
                    warning ? 'text-error' : 'text-muted-foreground'
                  )}>
                  {summary}
                </span>
              )}
              {/* Reserve space before the chevron while keeping the action outside the trigger button. */}
              {action && <span aria-hidden className="w-6 shrink-0" />}
            </AccordionTrigger>
            {action && <div className="absolute end-6 flex items-center">{action}</div>}
          </div>
          <AccordionContent className="pt-0 pb-1 ps-5.5 text-xs font-normal text-foreground/80">
            {children}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  )
}
