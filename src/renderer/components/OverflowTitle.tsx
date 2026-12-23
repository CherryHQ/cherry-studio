import { Slot } from '@radix-ui/react-slot'
import type { ReactElement } from 'react'

import { useTextOverflow } from '@renderer/hooks/useTextOverflow'

/** Shows the full text via a native title when the rendered text is clipped. */
export function OverflowTitle({ title, children }: { title: string | null | undefined; children: ReactElement }) {
  const [ref, overflowing] = useTextOverflow<HTMLElement>(title ?? '')

  return (
    <Slot ref={ref} title={overflowing ? (title ?? undefined) : undefined}>
      {children}
    </Slot>
  )
}
