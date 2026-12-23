import { CircleCheck, CircleStop, CircleX, Clock3, Loader2 } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import type { TaskRunSummary } from '@shared/data/api/schemas/agents'

export const TASK_RUN_STATUS_KEYS = {
  pending: 'agent.tasks.runSummary.queued',
  delayed: 'agent.tasks.runSummary.queued',
  running: 'agent.tasks.logs.running',
  completed: 'agent.tasks.logs.completed',
  failed: 'agent.tasks.logs.failed',
  cancelled: 'agent.tasks.logs.cancelled',
  interrupted: 'agent.tasks.logs.interrupted',
  skipped: 'agent.tasks.logs.skipped',
  coalesced: 'agent.tasks.logs.coalesced',
  missed: 'agent.tasks.logs.missed'
} as const

export function formatTaskCardTime(value: string, language: string | undefined) {
  return new Date(value).toLocaleString(language, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

export const TaskRunSummaryLine: FC<{ summary: TaskRunSummary }> = ({ summary }) => {
  const { t, i18n } = useTranslation()

  if (summary.status === 'queued') {
    return (
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <Clock3 aria-hidden className="size-3" />
        {t('agent.tasks.runSummary.queued')}
      </span>
    )
  }

  if (summary.status === 'running') {
    return (
      <span className="flex items-center gap-1.5 text-foreground">
        <Loader2 aria-hidden className="size-3 shrink-0 motion-safe:animate-spin" />
        {t('agent.tasks.runSummary.running')}
      </span>
    )
  }

  const time = formatTaskCardTime(summary.finishedAt, i18n.resolvedLanguage)
  if (summary.status === 'skipped') {
    return (
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <CircleStop aria-hidden className="size-3 shrink-0" />
        {t('agent.tasks.runSummary.skipped', { time })}
      </span>
    )
  }
  if (summary.status === 'completed') {
    return (
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <CircleCheck aria-hidden className="size-3 shrink-0" />
        {t('agent.tasks.runSummary.completed', { time })}
      </span>
    )
  }
  if (summary.status === 'failed') {
    return (
      <span className="flex items-center gap-1.5 text-error-subtle-foreground">
        <CircleX aria-hidden className="size-3 shrink-0" />
        {t('agent.tasks.runSummary.failed', { time })}
      </span>
    )
  }
  return (
    <span className="flex items-center gap-1.5 text-muted-foreground">
      <CircleStop aria-hidden className="size-3 shrink-0" />
      {t('agent.tasks.runSummary.cancelled', { time })}
    </span>
  )
}
