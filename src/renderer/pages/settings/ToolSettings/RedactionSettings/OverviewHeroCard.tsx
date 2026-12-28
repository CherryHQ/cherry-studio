import { AlertTriangle, Bot, CheckCircle2, Globe, MessageSquare, ShieldCheck } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, SegmentedControl } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type {
  RedactionOverviewStats,
  RedactionRequestSourceType,
  RedactionRetentionDays
} from '@shared/data/types/redaction'

export interface OverviewHeroCardProps {
  overview: RedactionOverviewStats | undefined
  days: RedactionRetentionDays
  onDaysChange: (days: RedactionRetentionDays) => void
  enabled: boolean
  onToggleEnabled: (enabled: boolean) => void
  flowSlot?: ReactNode
}

function formatCompactCount(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}K`
  return String(count)
}

function renderSourceIcon(sourceType: RedactionRequestSourceType) {
  if (sourceType === 'gateway') return <Globe className="size-3.5 text-muted-foreground" />
  if (sourceType === 'agent') return <Bot className="size-3.5 text-muted-foreground" />
  return <MessageSquare className="size-3.5 text-muted-foreground" />
}

export function OverviewHeroCard({
  overview,
  days,
  onDaysChange,
  enabled,
  onToggleEnabled,
  flowSlot
}: OverviewHeroCardProps) {
  const { t } = useTranslation()

  const redactedCount = overview?.redactedCount ?? 0
  const distinctValueCount = overview?.distinctValueCount ?? 0
  const checkedRequestCount = overview?.checkedRequestCount ?? 0
  const restoredCount = overview?.restoredCount ?? 0
  const unrestoredCount = overview?.unrestoredCount ?? 0
  const timeline = overview?.timeline ?? []
  const sources = overview?.sources ?? []
  const maxBar = Math.max(1, ...timeline.map((bucket) => bucket.redactedCount))

  return (
    <div className="flex flex-col gap-5 rounded-xl border border-border bg-card p-5">
      {/* Top heading + day range switcher */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className={cn('size-4', enabled ? 'text-primary' : 'text-muted-foreground')} />
            <h3 className="text-sm font-medium">{t('settings.redaction.title')}</h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {enabled ? t('settings.redaction.description') : t('settings.redaction.status.paused')}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!enabled && (
            <Button size="sm" className="h-8" onClick={() => onToggleEnabled(true)}>
              {t('settings.redaction.overview.enable_cta')}
            </Button>
          )}
          <SegmentedControl<string>
            aria-label={t('settings.redaction.hero.range_label')}
            size="sm"
            value={String(days)}
            options={[
              { value: '7', label: t('settings.redaction.reliability.retention.days_7') },
              { value: '30', label: t('settings.redaction.reliability.retention.days_30') }
            ]}
            onValueChange={(value) => onDaysChange(Number(value) as RedactionRetentionDays)}
          />
        </div>
      </div>

      {/* Main KPI + optional flow diagram */}
      <div
        className={cn('grid gap-6', flowSlot ? 'lg:grid-cols-[minmax(240px,1fr)_minmax(320px,1.4fr)]' : 'grid-cols-1')}>
        <div className="flex flex-col gap-4">
          <div>
            <div className="text-4xl font-semibold tracking-tight tabular-nums">{redactedCount.toLocaleString()}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">{t('settings.redaction.overview.stat_redacted')}</div>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
            <span className="tabular-nums">
              <strong className="font-medium text-foreground">{formatCompactCount(distinctValueCount)}</strong>{' '}
              {t('settings.redaction.overview.stat_distinct')}
            </span>
            <span className="tabular-nums">
              <strong className="font-medium text-foreground">{formatCompactCount(checkedRequestCount)}</strong>{' '}
              {t('settings.redaction.overview.stat_requests')}
            </span>
            <span className="inline-flex items-center gap-1 tabular-nums">
              <CheckCircle2 className="size-3 text-emerald-500" />
              <strong className="font-medium text-foreground">{formatCompactCount(restoredCount)}</strong>{' '}
              {t('settings.redaction.overview.stat_restored')}
            </span>
            <span
              className={cn(
                'inline-flex items-center gap-1 tabular-nums',
                unrestoredCount > 0 && 'text-amber-600 dark:text-amber-400'
              )}>
              {unrestoredCount > 0 && <AlertTriangle className="size-3" />}
              <strong className={cn('font-medium', unrestoredCount === 0 && 'text-foreground')}>
                {formatCompactCount(unrestoredCount)}
              </strong>{' '}
              {t('settings.redaction.hero.stat_unrestored')}
            </span>
          </div>

          {timeline.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div
                className="flex h-12 items-end gap-1"
                role="img"
                aria-label={t('settings.redaction.hero.sparkline_label')}>
                {timeline.map((bucket) => {
                  const pct =
                    bucket.redactedCount === 0 ? 6 : Math.max(14, Math.round((bucket.redactedCount / maxBar) * 100))
                  return (
                    <div
                      key={bucket.date}
                      title={`${bucket.date}: ${bucket.redactedCount}`}
                      data-testid="redaction-sparkline-bar"
                      className={cn(
                        'min-w-1 flex-1 rounded-sm transition-colors',
                        bucket.redactedCount > 0 ? 'bg-primary/70 hover:bg-primary' : 'bg-muted'
                      )}
                      style={{ height: `${pct}%` }}
                    />
                  )
                })}
              </div>
              <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
                <span>{timeline[0].date.slice(5)}</span>
                <span>{t('settings.redaction.hero.today')}</span>
              </div>
            </div>
          )}
        </div>

        {flowSlot && <div className="flex min-w-0 items-center">{flowSlot}</div>}
      </div>

      {/* Source breakdown strip */}
      {sources.length > 0 && (
        <div className="grid gap-2 border-t border-border/70 pt-4 sm:grid-cols-2 lg:grid-cols-4">
          {sources.map((source) => (
            <div
              key={`${source.sourceType}:${source.sourceName}`}
              className="flex flex-col gap-1 rounded-lg border border-border/60 bg-background/60 px-3 py-2">
              <div className="flex items-center gap-1.5">
                {renderSourceIcon(source.sourceType)}
                <span className="truncate text-xs font-medium">{source.sourceName}</span>
              </div>
              <div className="text-[11px] text-muted-foreground">
                {source.redactedCount > 0
                  ? t('settings.redaction.hero.source_summary_redacted', {
                      checked: formatCompactCount(source.checkedRequestCount),
                      redacted: formatCompactCount(source.redactedRequestCount),
                      ruleOnly: formatCompactCount(source.ruleOnlyCount)
                    })
                  : t('settings.redaction.hero.source_summary_clean', {
                      checked: formatCompactCount(source.checkedRequestCount)
                    })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
