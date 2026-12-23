import { Check, ChevronRight, Circle, CircleStop, Loader2, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'

import { Button, Tooltip } from '@cherrystudio/ui'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { cn } from '@renderer/utils/style'

import { PlaceholderShimmerText } from '../../blocks/PlaceholderShimmerText'

const icons = {
  pending: Circle,
  running: Loader2,
  completed: Check,
  cancelled: CircleStop,
  failed: TriangleAlert,
  blocked: TriangleAlert
}

interface TaskStatusRowProps {
  title: string
  leading?: ReactNode
  detail?: string
  status: keyof typeof icons
  statusLabel: string
  hideStatusLabel?: boolean
  selected?: boolean
  onOpen: () => void
}

export function TaskStatusRow({
  title,
  leading,
  detail,
  status,
  statusLabel,
  hideStatusLabel,
  selected,
  onOpen
}: TaskStatusRowProps) {
  const Icon = icons[status]
  const [titleRef, titleOverflows] = useTextOverflow<HTMLSpanElement>(title)
  const working = status === 'running'
  const stopped = status === 'cancelled'
  const failed = status === 'failed'

  return (
    <Tooltip content={title} delay={600} isOpen={titleOverflows ? undefined : false} asChild>
      <Button
        type="button"
        variant="ghost"
        aria-pressed={selected}
        onClick={onOpen}
        className={cn(
          'h-8 w-full min-w-0 justify-start gap-1.5 rounded-md pr-2 pl-0 text-[13px] font-normal',
          (working || stopped) && 'text-muted-foreground',
          selected && 'bg-accent'
        )}>
        {leading ? (
          <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
            {leading}
          </span>
        ) : (
          <span
            className={cn(
              'flex size-4 shrink-0 items-center justify-center text-muted-foreground',
              failed && 'text-error',
              status === 'completed' && 'text-success',
              status === 'blocked' && 'text-warning'
            )}>
            <Icon aria-hidden="true" className={cn('size-3.5', working && 'motion-safe:animate-spin')} />
          </span>
        )}
        <span ref={titleRef} className={cn('min-w-0 flex-1 truncate text-left', working && 'text-muted-foreground')}>
          {working && !leading ? <PlaceholderShimmerText>{title}</PlaceholderShimmerText> : title}
        </span>
        {detail && (
          <span className="max-w-[55%] truncate text-xs text-muted-foreground" title={detail}>
            {detail}
          </span>
        )}
        {hideStatusLabel ? (
          <span className="sr-only">{statusLabel}</span>
        ) : (
          <span
            className={cn(
              'shrink-0 text-xs',
              failed ? 'text-error' : working ? 'text-foreground-tertiary' : 'text-muted-foreground'
            )}>
            {statusLabel}
          </span>
        )}
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </Button>
    </Tooltip>
  )
}
