import { Check, ChevronRight, Circle, CircleStop, Loader2, TriangleAlert } from 'lucide-react'

import { Button, Tooltip } from '@cherrystudio/ui'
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
  detail?: string
  status: keyof typeof icons
  statusLabel: string
  hideStatusLabel?: boolean
  selected?: boolean
  onOpen: () => void
}

export function TaskStatusRow({
  title,
  detail,
  status,
  statusLabel,
  hideStatusLabel,
  selected,
  onOpen
}: TaskStatusRowProps) {
  const Icon = icons[status]
  const working = status === 'running'
  const stopped = status === 'cancelled'
  const failed = status === 'failed'

  return (
    <Tooltip content={title} delay={600} asChild>
      <Button
        type="button"
        variant="ghost"
        aria-pressed={selected}
        onClick={onOpen}
        className={cn(
          'h-8 min-w-0 w-full justify-start gap-2 rounded-md px-2 text-sm font-normal',
          (working || stopped) && 'text-muted-foreground',
          selected && 'bg-accent'
        )}>
        <span
          className={cn(
            'flex shrink-0 items-center text-muted-foreground',
            failed && 'text-error',
            status === 'completed' && 'text-success',
            status === 'blocked' && 'text-warning'
          )}>
          <Icon aria-hidden="true" className={cn('size-3.5', working && 'motion-safe:animate-spin')} />
        </span>
        {working ? (
          <PlaceholderShimmerText className="min-w-0 flex-1 truncate text-left text-muted-foreground">
            {title}
          </PlaceholderShimmerText>
        ) : (
          <span className="min-w-0 flex-1 truncate text-left">{title}</span>
        )}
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
