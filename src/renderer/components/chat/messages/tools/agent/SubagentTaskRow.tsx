import { Check, ChevronRight, Circle, CircleStop, Loader2, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import type { ToolInput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'

export interface SubagentTaskRowProps {
  toolCallId?: string
  toolName?: string
  title: string
  input?: ToolInput | Record<string, unknown>
  status?: ToolStatus
  hasError?: boolean
  selected: boolean
  onOpenFlow: () => void
}

export function SubagentTaskRow({
  input,
  status,
  hasError = false,
  title,
  selected,
  onOpenFlow
}: SubagentTaskRowProps) {
  const { t } = useTranslation()
  const requestedModel =
    input && typeof input === 'object' && 'model' in input && typeof input.model === 'string' ? input.model.trim() : ''
  const running = status === 'streaming' || status === 'invoking'
  const failed = hasError || status === 'error'
  const Icon = failed
    ? TriangleAlert
    : running
      ? Loader2
      : status === 'done'
        ? Check
        : status === 'cancelled'
          ? CircleStop
          : Circle
  const label = failed
    ? t('message.tools.status.failed')
    : running
      ? t('message.tools.status.running')
      : status === 'done'
        ? t('common.completed')
        : status === 'cancelled'
          ? t('message.tools.cancelled')
          : t('message.tools.pending')

  return (
    <Tooltip content={title} delay={600} asChild>
      <Button
        variant="ghost"
        aria-pressed={selected}
        onClick={onOpenFlow}
        className={cn('h-8 w-full justify-start gap-2 rounded-md px-2 text-sm font-normal', selected && 'bg-accent')}>
        <span
          className={cn(
            'flex shrink-0 items-center',
            failed ? 'text-error' : status === 'done' ? 'text-success' : running ? 'text-info' : 'text-muted-foreground'
          )}>
          <Icon aria-hidden="true" className={cn('size-3.5', running && 'motion-safe:animate-spin')} />
        </span>
        <span className="min-w-0 flex-1 truncate text-left">{title}</span>
        {requestedModel && (
          <span className="max-w-[55%] truncate text-xs text-muted-foreground" title={requestedModel}>
            {t('message.tools.subagent.requestedModel', { model: requestedModel })}
          </span>
        )}
        {status === 'done' && !failed ? (
          <span className="sr-only">{label}</span>
        ) : (
          <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
        )}
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </Button>
    </Tooltip>
  )
}
