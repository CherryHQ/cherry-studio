import { Slot } from '@radix-ui/react-slot'
import type { ReactElement } from 'react'

import { Tooltip, type TooltipProps } from '@cherrystudio/ui'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'

export function OverflowTooltip({
  content,
  children,
  focusableWhenOverflowing = false,
  ...props
}: Omit<TooltipProps, 'children' | 'content' | 'title' | 'isOpen'> & {
  content: string
  children: ReactElement
  focusableWhenOverflowing?: boolean
}) {
  const [ref, overflowing] = useTextOverflow<HTMLElement>(content)

  return (
    <Tooltip
      {...props}
      asChild={focusableWhenOverflowing || props.asChild}
      content={content}
      isOpen={overflowing ? undefined : false}>
      <Slot ref={ref} tabIndex={focusableWhenOverflowing && overflowing ? 0 : undefined}>
        {children}
      </Slot>
    </Tooltip>
  )
}
