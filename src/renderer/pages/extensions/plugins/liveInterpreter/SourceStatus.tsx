import { TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'

import { cn } from '@renderer/utils/style'

interface Props {
  readonly children: ReactNode
  /** Opposite the text, or below it where both do not fit. */
  readonly action?: ReactNode
}

/** What stands in the way of hearing a source, with the way out. */
export function SourceProblem({ children, action }: Props) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <span className="flex items-center gap-2">
        <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
        {children}
      </span>
      {action}
    </div>
  )
}

/** Where a source stands. `allowed` only once the system has said so. */
export function SourceStatus({ allowed, children, action }: Props & { readonly allowed?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
      <span className="flex items-center gap-2">
        <span
          aria-hidden
          className={cn('size-1.5 shrink-0 rounded-full', allowed ? 'bg-success' : 'bg-muted-foreground')}
        />
        {children}
      </span>
      {action}
    </div>
  )
}
