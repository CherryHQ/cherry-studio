import { Slot } from '@radix-ui/react-slot'
import type { ReactElement } from 'react'

import { Tooltip, type TooltipProps } from '@cherrystudio/ui'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'

export function OverflowTooltip({
  content,
  children,
  ...props
}: Omit<TooltipProps, 'children' | 'content' | 'title' | 'isOpen'> & {
  content: string
  children: ReactElement
}) {
  const [ref, overflowing] = useTextOverflow<HTMLElement>(content)

  return (
    <Tooltip {...props} content={content} isOpen={overflowing ? undefined : false}>
      <Slot ref={ref}>{children}</Slot>
    </Tooltip>
  )
}
