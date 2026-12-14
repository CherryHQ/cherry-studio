import { Check, CircleX, Clock, Loader2, Slash, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import type { ToolExecutionState } from '../model/toolCallView'

interface ToolStatusBadgeProps {
  phase: ToolExecutionState['phase']
  errorText?: string
  showLabel?: boolean
  size?: number
  className?: string
}

interface StatusVisual {
  label: string
  icon: ReactNode
  toneClass: string
}

/** Unified 7-state tool status indicator rendered by `ToolRowFrame` and unified frame rows. */
export function ToolStatusBadge({ phase, errorText, showLabel = false, size = 13, className }: ToolStatusBadgeProps) {
  const { t } = useTranslation()

  const visual = ((): StatusVisual => {
    switch (phase) {
      case 'streaming-input':
        return {
          label: t('message.tools.streaming', 'Streaming'),
          icon: <Loader2 aria-hidden="true" size={size} className="animate-spin" />,
          toneClass: 'text-primary'
        }
      case 'running':
        return {
          label: t('message.tools.invoking'),
          icon: <Loader2 aria-hidden="true" size={size} className="animate-spin" />,
          toneClass: 'text-primary'
        }
      case 'awaiting-approval':
        return {
          label: t('message.tools.pending', 'Awaiting Approval'),
          icon: <Clock aria-hidden="true" size={size} />,
          toneClass: 'text-warning'
        }
      case 'done':
        return {
          label: t('message.tools.completed'),
          icon: <Check aria-hidden="true" size={size} />,
          toneClass: 'text-primary'
        }
      case 'error':
        return {
          label: t('message.tools.error'),
          icon: <TriangleAlert aria-hidden="true" size={size} />,
          toneClass: 'text-muted-foreground'
        }
      case 'denied':
        return {
          label: t('agent.toolPermission.decisionDenied'),
          icon: <CircleX aria-hidden="true" size={size} />,
          toneClass: 'text-muted-foreground'
        }
      case 'aborted':
        return {
          label: t('message.tools.cancelled'),
          icon: <Slash aria-hidden="true" size={size} />,
          toneClass: 'text-muted-foreground'
        }
    }
  })()

  const badge = (
    <span
      data-phase={phase}
      data-testid={`tool-status-badge-${phase}`}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 text-[11px] font-medium leading-none',
        visual.toneClass,
        className
      )}>
      {visual.icon}
      {showLabel ? <span>{visual.label}</span> : <span className="sr-only">{visual.label}</span>}
    </span>
  )

  if (phase === 'error' && errorText) {
    return (
      <Tooltip
        content={<div className="max-w-96 whitespace-pre-wrap break-words">{errorText}</div>}
        delay={300}
        classNames={{ placeholder: 'inline-flex' }}>
        <span>{badge}</span>
      </Tooltip>
    )
  }

  return badge
}
