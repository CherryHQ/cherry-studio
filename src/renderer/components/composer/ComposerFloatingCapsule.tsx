import type { ComponentPropsWithRef } from 'react'

import { cn } from '@renderer/utils/style'

export default function ComposerFloatingCapsule({ children, className, ref, ...props }: ComponentPropsWithRef<'div'>) {
  return (
    <div
      ref={ref}
      className={cn(
        'pointer-events-auto flex h-9 cursor-default items-center gap-2 rounded-full border border-border-subtle bg-popover px-3 text-popover-foreground text-sm shadow-sm transition-[border-color,box-shadow] hover:border-border focus-visible:border-ring',
        className
      )}
      {...props}>
      {children}
    </div>
  )
}
