import { Bot, ChevronRight, Globe, MessageSquare } from 'lucide-react'
import { type ReactNode, type Ref, useEffect, useState } from 'react'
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
  onOpenConfig: () => void
  configButtonRef?: Ref<HTMLButtonElement>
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

const EMPTY_SPARKLINE_TICKS = Array.from({ length: 14 }, (_, idx) => idx)

function useAnimatedCount(target: number): number {
  const skipAnimation =
    Boolean(import.meta.env.VITEST) ||
    target === 0 ||
    typeof window === 'undefined' ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

  const [display, setDisplay] = useState(skipAnimation ? target : 0)

  useEffect(() => {
    if (skipAnimation) {
      setDisplay(target)
      return
    }
    const start = performance.now()
    const duration = 620
    let rafId = 0

    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / duration)
      const eased = 1 - Math.pow(1 - progress, 3)
      setDisplay(Math.round(target * eased))
      if (progress < 1) {
        rafId = requestAnimationFrame(tick)
      }
    }

    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [target, skipAnimation])

  return display
}

export function OverviewHeroCard({
  overview,
  days,
  onDaysChange,
  enabled,
  onToggleEnabled,
  onOpenConfig,
  configButtonRef,
  flowSlot
}: OverviewHeroCardProps) {
  const { t } = useTranslation()

  const redactedCount = overview?.redactedCount ?? 0
  const animatedRedactedCount = useAnimatedCount(redactedCount)
  const distinctValueCount = overview?.distinctValueCount ?? 0
  const checkedRequestCount = overview?.checkedRequestCount ?? 0
  const restoredCount = overview?.restoredCount ?? 0
  const unrestoredCount = overview?.unrestoredCount ?? 0
  const timeline = overview?.timeline ?? []
  const sources = overview?.sources ?? []
  const maxBar = Math.max(1, ...timeline.map((bucket) => bucket.redactedCount))

  return (
    <section className="cherry-redaction-fade-up rounded-2xl border border-border/60 bg-card px-6 py-5">
      {/* Top heading + config link + toggle + day range switcher */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold tracking-tight text-foreground">{t('settings.redaction.title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {enabled ? t('settings.redaction.description') : t('settings.redaction.status.paused')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            ref={configButtonRef}
            onClick={onOpenConfig}
            className="inline-flex cursor-pointer items-center gap-0.5 text-xs font-medium text-link transition-opacity hover:opacity-80">
            <span>{t('settings.redaction.tabs.config')}</span>
            <ChevronRight className="size-3.5" />
          </button>

          {enabled ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 rounded-md px-3 text-xs font-normal"
              onClick={() => onToggleEnabled(false)}>
              {t('settings.redaction.hero.pause_action')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="default"
              size="sm"
              className="h-7 rounded-md px-3 text-xs"
              onClick={() => onToggleEnabled(true)}>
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

      {/* Main KPI + flow ribbon canvas */}
      <div
        className={cn('mt-6 grid items-center gap-8', flowSlot ? 'lg:grid-cols-[248px_minmax(0,1fr)]' : 'grid-cols-1')}>
        <div className="flex flex-col">
          <div className="text-[44px] leading-none font-bold tracking-tight text-foreground tabular-nums">
            {animatedRedactedCount.toLocaleString()}
          </div>
          <div className="mt-1.5 text-xs text-muted-foreground">{t('settings.redaction.overview.stat_redacted')}</div>

          <div className="mt-4 flex flex-col gap-1 text-xs text-muted-foreground tabular-nums">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                <strong className="font-semibold text-foreground">{formatCompactCount(distinctValueCount)}</strong>{' '}
                {t('settings.redaction.overview.stat_distinct')}
              </span>
              <span>
                <strong className="font-semibold text-foreground">{formatCompactCount(checkedRequestCount)}</strong>{' '}
                {t('settings.redaction.overview.stat_requests')}
              </span>
              <span>
                <strong className="font-semibold text-foreground">{formatCompactCount(restoredCount)}</strong>{' '}
                {t('settings.redaction.overview.stat_restored')}
              </span>
            </div>
            <div className={cn(unrestoredCount > 0 && 'text-warning-subtle-foreground')}>
              <strong className={cn('font-semibold', unrestoredCount === 0 && 'text-foreground')}>
                {formatCompactCount(unrestoredCount)}
              </strong>{' '}
              {t('settings.redaction.hero.stat_unrestored')}
            </div>
          </div>

          <div className="mt-6 w-full max-w-[232px]">
            <div
              className="flex h-10 items-end gap-[3px]"
              role="img"
              aria-label={t('settings.redaction.hero.sparkline_label')}>
              {timeline.length > 0
                ? timeline.map((bucket, idx) => {
                    const isZero = bucket.redactedCount === 0
                    const pct = isZero ? 0 : Math.max(18, Math.round((bucket.redactedCount / maxBar) * 100))
                    return (
                      <div
                        key={`${days}-${bucket.date}`}
                        title={`${bucket.date}: ${bucket.redactedCount}`}
                        data-testid="redaction-sparkline-bar"
                        className={cn(
                          'min-w-[3px] flex-1 transition-colors',
                          isZero
                            ? 'h-[2px] rounded-full bg-border'
                            : 'cherry-redaction-bar-rise rounded-t-[2px] bg-muted-foreground/45 hover:bg-primary'
                        )}
                        style={
                          isZero
                            ? undefined
                            : { height: `${pct}%`, animationDelay: `${180 + Math.min(idx, 20) * 20}ms` }
                        }
                      />
                    )
                  })
                : EMPTY_SPARKLINE_TICKS.map((idx) => (
                    <div key={idx} className="h-[2px] min-w-[3px] flex-1 rounded-full bg-border/80" />
                  ))}
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
              <span>{timeline.length > 0 ? timeline[0].date.slice(5) : '—'}</span>
              <span className="text-link">{t('settings.redaction.hero.today')}</span>
            </div>
          </div>
        </div>

        {flowSlot && <div className="flex min-w-0 items-center">{flowSlot}</div>}
      </div>

      {/* Borderless source breakdown strip */}
      {sources.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-x-8 gap-y-3 border-t border-border/50 pt-4">
          {sources.map((source, idx) => (
            <div
              key={`${source.sourceType}:${source.sourceName}`}
              className="cherry-redaction-fade-up flex items-center gap-2.5"
              style={{ animationDelay: `${260 + idx * 55}ms` }}>
              <div className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
                {renderSourceIcon(source.sourceType)}
              </div>
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-xs font-medium text-foreground">{source.sourceName}</span>
                <span className="text-[11px] text-muted-foreground">
                  {source.redactedCount > 0
                    ? t('settings.redaction.hero.source_summary_redacted', {
                        checked: formatCompactCount(source.checkedRequestCount),
                        redacted: formatCompactCount(source.redactedRequestCount),
                        ruleOnly: formatCompactCount(source.ruleOnlyCount)
                      })
                    : t('settings.redaction.hero.source_summary_clean', {
                        checked: formatCompactCount(source.checkedRequestCount)
                      })}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
