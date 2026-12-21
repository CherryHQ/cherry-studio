import { Mic } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { VoiceSessionPartData } from '@shared/data/types/uiParts'

export function formatCompactDuration(durationMs: number, locale = 'en-US'): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  try {
    const listFormatter = new Intl.ListFormat(locale, { style: 'narrow', type: 'unit' })
    const formatUnit = (value: number, unit: 'hour' | 'minute' | 'second', padTwo = false) =>
      new Intl.NumberFormat(locale, {
        style: 'unit',
        unit,
        unitDisplay: 'narrow',
        minimumIntegerDigits: padTwo ? 2 : 1,
        maximumFractionDigits: 0
      }).format(value)
    if (hours > 0) return listFormatter.format([formatUnit(hours, 'hour'), formatUnit(minutes, 'minute', true)])
    if (minutes > 0) return listFormatter.format([formatUnit(minutes, 'minute'), formatUnit(seconds, 'second', true)])
    return formatUnit(seconds, 'second')
  } catch {
    if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`
    if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
    return `${seconds}s`
  }
}

function formatVoiceTime(timestamp: string | number | undefined, locale: string): string | undefined {
  if (timestamp == null) return undefined
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return undefined
  try {
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
  } catch {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
}

/** Realtime voice session timeline divider (started or stopped). */
export function VoiceSessionMarker({ data, createdAt }: { data: VoiceSessionPartData; createdAt?: string | number }) {
  const { t, i18n } = useTranslation()
  const locale = i18n?.resolvedLanguage ?? i18n?.language ?? 'en'

  if (data.status === 'stopped') {
    const stoppedLabel = t('voice.realtime.stopped_at', {
      duration: formatCompactDuration(data.durationMs, locale)
    })
    return (
      <div
        role="separator"
        aria-label={stoppedLabel}
        className="my-4 flex w-full items-center gap-3 text-xs text-muted-foreground select-none">
        <div className="h-px flex-1 bg-border-subtle" />
        <span className="shrink-0 tabular-nums">{stoppedLabel}</span>
        <div className="h-px flex-1 bg-border-subtle" />
      </div>
    )
  }

  const timeLabel = formatVoiceTime(data.startedAt ?? createdAt, locale)
  const label = timeLabel ? t('voice.realtime.started_at', { time: timeLabel }) : t('voice.realtime.call')

  return (
    <div
      role="separator"
      aria-label={label}
      className="my-4 flex w-full items-center gap-3 text-xs text-muted-foreground select-none">
      <div className="h-px flex-1 bg-border-subtle" />
      <span className="inline-flex shrink-0 items-center gap-1.5">
        <Mic aria-hidden className="size-3.5 opacity-75" />
        <span>{label}</span>
      </span>
      <div className="h-px flex-1 bg-border-subtle" />
    </div>
  )
}
