import type { ComponentPropsWithoutRef, ReactNode } from 'react'

import { Separator } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

export interface MessageTimelineMarkerProps extends Omit<ComponentPropsWithoutRef<'div'>, 'children'> {
  children: ReactNode
  busy?: boolean
  interactive?: boolean
}

export default function MessageTimelineMarker({
  children,
  busy = false,
  interactive = false,
  className,
  role,
  ...props
}: MessageTimelineMarkerProps) {
  return (
    <div
      className={cn('my-3 flex w-full items-center gap-2 text-xs text-muted-foreground', className)}
      role={role ?? (busy ? 'status' : interactive ? 'group' : 'separator')}
      aria-live={busy ? 'polite' : undefined}
      {...props}>
      <Separator
        aria-hidden="true"
        role="presentation"
        className="h-0 min-w-6 flex-1 border-t border-dashed border-border-subtle bg-transparent"
      />
      {children}
      <Separator
        aria-hidden="true"
        role="presentation"
        className="h-0 min-w-6 flex-1 border-t border-dashed border-border-subtle bg-transparent"
      />
    </div>
  )
}
