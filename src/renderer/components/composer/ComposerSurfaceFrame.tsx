import type { ComponentProps } from 'react'

import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { cn } from '@renderer/utils/style'

type ComposerSurfaceFrameProps = ComponentProps<'div'> & { embedded?: boolean }

export function ComposerSurfaceFrame({ embedded, className, ...props }: ComposerSurfaceFrameProps) {
  const transparent = useMacTransparentWindow() && !embedded

  return (
    <div
      {...props}
      id="inputbar"
      data-ui="chat.composer"
      data-composer-inputbar=""
      data-composer-transparent={transparent || undefined}
      className={cn(
        'inputbar-container relative',
        !embedded && 'rounded-[20px] border-[0.5px] border-border shadow-sm',
        !embedded && (transparent ? 'bg-transparent backdrop-blur-lg' : 'bg-composer-surface'),
        className
      )}
    />
  )
}
