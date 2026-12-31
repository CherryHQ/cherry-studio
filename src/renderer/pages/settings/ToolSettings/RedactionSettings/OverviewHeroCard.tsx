import { CircleDashed, Fingerprint, ListChecks, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, SegmentedControl, Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type { RedactionOverviewStats, RedactionRetentionDays } from '@shared/data/types/redaction'

import { RedactionFlowDiagram } from './RedactionFlowDiagram'

export interface OverviewHeroCardProps {
  overview: RedactionOverviewStats | undefined
  days: RedactionRetentionDays
  onDaysChange: (days: RedactionRetentionDays) => void
  enabled: boolean
  retryOnError?: () => void
}

export function OverviewHeroCard({ overview, days, onDaysChange, enabled, retryOnError }: OverviewHeroCardProps) {
  const { t } = useTranslation()
  const range = (
    <SegmentedControl
      aria-label={t('settings.redaction.hero.range_label')}
      size="sm"
      value={String(days)}
      options={[
        { value: '7', label: t('settings.redaction.reliability.retention.days_7') },
        { value: '30', label: t('settings.redaction.reliability.retention.days_30') }
      ]}
      onValueChange={(value) => onDaysChange(value === '7' ? 7 : 30)}
    />
  )

  if (retryOnError) {
    return (
      <section
        aria-label={t('settings.redaction.tabs.overview')}
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
        <div role="alert" className="flex items-center gap-2 text-[13px] text-muted-foreground">
          {t('settings.redaction.overview.load_failed')}
          <Button variant="outline" size="sm" onClick={retryOnError}>
            {t('common.retry')}
          </Button>
        </div>
        {range}
      </section>
    )
  }

  const timeline = overview?.timeline ?? []
  const maxBar = Math.max(1, ...timeline.map((bucket) => bucket.redactedCount))
  const metrics = [
    { icon: ListChecks, label: t('settings.redaction.overview.stat_requests'), count: overview?.checkedRequestCount },
    { icon: Fingerprint, label: t('settings.redaction.overview.stat_distinct'), count: overview?.distinctValueCount },
    { icon: RotateCcw, label: t('settings.redaction.overview.stat_restored'), count: overview?.restoredCount },
    {
      icon: CircleDashed,
      label: t('settings.redaction.hero.stat_unrestored'),
      count: overview?.unrestoredCount,
      warning: !!overview?.unrestoredCount
    }
  ]

  return (
    <section aria-label={t('settings.redaction.tabs.overview')} className="rounded-xl border border-border bg-card">
      <div className="grid items-center gap-4 p-4 @[520px]/redaction:grid-cols-[minmax(10rem,32%)_minmax(0,1fr)] @[640px]/redaction:gap-6 @[640px]/redaction:p-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <h2 className="text-[13px] font-medium">{t('settings.redaction.overview.stat_redacted')}</h2>
            {range}
          </div>
          <div className="mt-1 text-4xl font-semibold tracking-tight [overflow-wrap:anywhere] tabular-nums">
            {overview?.redactedCount.toLocaleString() ?? '—'}
          </div>
          <div
            role="img"
            aria-label={t('settings.redaction.hero.sparkline_label')}
            className="mt-3 flex h-9 items-end gap-0.5">
            {timeline.map(({ date, redactedCount }) => (
              <Tooltip key={date} asChild content={`${date} UTC · ${redactedCount.toLocaleString()}`}>
                <span className="flex h-full min-w-0 flex-1 items-end rounded-sm hover:bg-background-subtle">
                  <span
                    className={cn('w-full rounded-sm', redactedCount ? 'redaction-bar bg-chart-4' : 'bg-border')}
                    style={{ height: redactedCount ? `${Math.max(8, (100 * redactedCount) / maxBar)}%` : 3 }}
                  />
                </span>
              </Tooltip>
            ))}
          </div>
          <div className="mt-1.5 flex justify-between text-[11px] text-muted-foreground tabular-nums">
            <span>{timeline[0]?.date.slice(5) ?? '—'}</span>
            <span>{t('settings.redaction.hero.today')} (UTC)</span>
          </div>
        </div>
        <RedactionFlowDiagram overview={overview} enabled={enabled} />
      </div>
      <dl className="grid grid-cols-2 gap-y-3 border-t border-border-subtle py-4 @[540px]/redaction:grid-cols-4">
        {metrics.map(({ icon: Icon, label, count, warning }) => (
          <div
            key={label}
            className="flex min-w-0 flex-col justify-between gap-1 border-border-subtle px-4 even:border-l @[540px]/redaction:not-first:border-l @[640px]/redaction:px-5">
            <dt className="flex items-start gap-1.5 text-xs wrap-anywhere hyphens-auto text-muted-foreground">
              <Icon className="mt-px size-3.5 shrink-0" aria-hidden />
              {label}
            </dt>
            <dd
              className={cn(
                'text-lg font-semibold [overflow-wrap:anywhere] tabular-nums',
                warning && 'text-warning-subtle-foreground'
              )}>
              {count?.toLocaleString() ?? '—'}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
