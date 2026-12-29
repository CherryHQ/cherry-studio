'use client'

import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

const FLOATING_SURFACE_CLASS =
  'rounded-lg bg-popover text-popover-foreground shadow-lg ring-1 shadow-black/10 ring-border/80 dark:shadow-2xl dark:shadow-black/50'

const FLOATING_MOTION_CLASS =
  'data-[side=bottom]:slide-in-from-top-1.5 data-[side=left]:slide-in-from-right-1.5 data-[side=right]:slide-in-from-left-1.5 data-[side=top]:slide-in-from-bottom-1.5 data-[state=closed]:animate-out data-[state=closed]:duration-100 data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:duration-150 data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 motion-reduce:animate-none'

function FloatingSurface({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="floating-surface" className={cn(FLOATING_SURFACE_CLASS, className)} {...props} />
}

export { FLOATING_MOTION_CLASS, FLOATING_SURFACE_CLASS, FloatingSurface }
