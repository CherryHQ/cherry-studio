import { CheckCircle, Circle, CircleStop, Loader2, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'

import type { AgentStatusTask, AgentRunTask } from '../model/agentTaskStatus'

export function TaskStatusIcon({
  status,
  compact
}: {
  compact?: boolean
  status: AgentStatusTask['status'] | AgentRunTask['status']
}) {
  const { t } = useTranslation()
  const label = {
    pending: t('message.tools.pending'),
    in_progress: t('message.tools.status.running'),
    completed: t('common.completed'),
    error: t('message.tools.status.error'),
    stopped: t('message.tools.cancelled')
  }[status]
  let icon

  switch (status) {
    case 'completed':
      icon = <CheckCircle className="size-3.5" />
      break
    case 'in_progress':
      icon = <Loader2 className="size-3.5 animate-spin" />
      break
    case 'error':
      icon = compact ? <TriangleAlert className="size-3.5 text-error" /> : <Circle className="size-3.5" />
      break
    case 'stopped':
      icon = <CircleStop className="size-3.5" />
      break
    case 'pending':
    default:
      icon = <Circle className="size-3.5" />
  }

  return (
    <span
      role="img"
      aria-label={label}
      className={cn(
        'flex size-5 shrink-0 items-center justify-center',
        compact && 'w-3.5',
        {
          completed: 'text-success',
          in_progress: 'text-info',
          error: 'text-error',
          pending: 'text-muted-foreground',
          stopped: 'text-muted-foreground'
        }[status]
      )}>
      {icon}
    </span>
  )
}
