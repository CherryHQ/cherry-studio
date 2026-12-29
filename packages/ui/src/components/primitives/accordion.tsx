import * as AccordionPrimitive from '@radix-ui/react-accordion'
import { ChevronDownIcon } from 'lucide-react'
import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

function Accordion({ ...props }: React.ComponentProps<typeof AccordionPrimitive.Root>) {
  return <AccordionPrimitive.Root data-slot="accordion" {...props} />
}

function AccordionItem({ className, ...props }: React.ComponentProps<typeof AccordionPrimitive.Item>) {
  return (
    <AccordionPrimitive.Item
      data-slot="accordion-item"
      className={cn('border-b border-border/60 first:border-t last:border-b-0', className)}
      {...props}
    />
  )
}

function AccordionTrigger({ className, children, ...props }: React.ComponentProps<typeof AccordionPrimitive.Trigger>) {
  return (
    <AccordionPrimitive.Header className="flex">
      <AccordionPrimitive.Trigger
        data-slot="accordion-trigger"
        className={cn(
          'flex flex-1 items-center justify-between gap-4 rounded-md py-4 text-left text-sm leading-4 font-semibold text-foreground/90',
          'transition-colors',
          'focus-visible:bg-accent/50',
          'disabled:pointer-events-none disabled:opacity-50',
          '[&[data-state=open]>svg]:rotate-180',
          className
        )}
        {...props}>
        {children}
        <ChevronDownIcon className="pointer-events-none size-4 shrink-0 text-foreground/60 transition-transform duration-200" />
      </AccordionPrimitive.Trigger>
    </AccordionPrimitive.Header>
  )
}

type AccordionContentProps = React.ComponentProps<typeof AccordionPrimitive.Content> & {
  contentClassName?: string
}

/**
 * @quirk radix-collapsible-defer-hidden-measure: Rely on patched @radix-ui/react-collapsible and react-presence to skip closed-panel layout reads
 * @why Unpatched Radix Collapsible and Presence synchronously measure hidden closed panels and animation styles on mount, causing layout thrash in message lists
 * @revisit When upstream @radix-ui/react-collapsible and @radix-ui/react-presence defer measurement until open
 */
function AccordionContent({ className, contentClassName, children, ...props }: AccordionContentProps) {
  return (
    <AccordionPrimitive.Content
      data-slot="accordion-content"
      // The clip only serves the height animation; its margin keeps halos of flush children visible.
      className={cn(
        'overflow-clip text-sm leading-5 text-foreground/60 [overflow-clip-margin:3px] data-[state=closed]:animate-accordion-up data-[state=open]:animate-accordion-down',
        contentClassName
      )}
      {...props}>
      <div className={cn('pt-2 pb-4', className)}>{children}</div>
    </AccordionPrimitive.Content>
  )
}

export { Accordion, AccordionContent, AccordionItem, AccordionTrigger }
