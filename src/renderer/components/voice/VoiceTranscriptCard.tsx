import { Check, Copy, FileText, Mic, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  ScrollArea
} from '@cherrystudio/ui'
import {
  type CherryTextMeta,
  CherryTextMetaSchema,
  type VoiceSessionPartData,
  type VoiceSessionTurnData
} from '@shared/data/types/uiParts'

interface VoiceTurnGroup {
  role: 'user' | 'assistant'
  items: VoiceSessionTurnData[]
}

function groupConsecutiveTurns(turns: readonly VoiceSessionTurnData[]): VoiceTurnGroup[] {
  const groups: VoiceTurnGroup[] = []
  for (const turn of turns) {
    const previous = groups.at(-1)
    if (previous && previous.role === turn.role) {
      previous.items.push(turn)
    } else {
      groups.push({ role: turn.role, items: [turn] })
    }
  }
  return groups
}

type LegacyTranscript = NonNullable<CherryTextMeta['voiceTranscript']>

export function isValidVoiceTranscript(text: string, voiceTranscript: LegacyTranscript): boolean {
  if (!CherryTextMetaSchema.safeParse({ voiceTranscript }).success) return false
  const { turns } = voiceTranscript
  return (
    turns.length > 0 &&
    turns.every(
      ({ start, end }, index) =>
        end <= text.length && (!index || start >= turns[index - 1].end) && text.slice(start, end).isWellFormed()
    )
  )
}

export function formatCallDuration(seconds: number): string {
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60]
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600))
  return parts.map((part) => String(part).padStart(2, '0')).join(':')
}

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

export function formatVoiceTime(timestamp: string | number | undefined, locale: string): string | undefined {
  if (timestamp == null) return undefined
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return undefined
  try {
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
  } catch {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
}

function summarizeLegacyTurns(turns: readonly VoiceSessionTurnData[]): string | undefined {
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim()
  const truncate = (value: string, max = 160) => (value.length > max ? `${value.slice(0, max - 1)}…` : value)
  const substantive = turns
    .map((turn) => ({ role: turn.role, text: clean(turn.text) }))
    .filter(({ text }) => text.length >= 8)
  const best =
    substantive.filter((t) => t.role === 'assistant').sort((a, b) => b.text.length - a.text.length)[0] ??
    substantive.sort((a, b) => b.text.length - a.text.length)[0] ??
    turns.map((turn) => ({ role: turn.role, text: clean(turn.text) })).find(({ text }) => text.length > 0)
  return best ? truncate(best.text) : undefined
}

function VoiceStoppedCard({
  startedAt,
  durationMs,
  summary,
  modelName,
  turns
}: {
  startedAt?: string | number
  durationMs: number
  summary?: string
  modelName?: string
  turns?: readonly VoiceSessionTurnData[]
}) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(copyTimerRef.current), [])
  const locale = i18n?.resolvedLanguage ?? i18n?.language ?? 'en'
  const durationLabel = formatCompactDuration(durationMs, locale)
  const startTimeLabel = formatVoiceTime(startedAt, locale)
  const stoppedLabel = t('voice.realtime.stopped_at', { duration: durationLabel })
  const hasTurns = Boolean(turns && turns.length > 0)
  const displaySummary = summary || (turns?.length ? summarizeLegacyTurns(turns) : undefined)
  const metaLine = [startTimeLabel, durationLabel].filter(Boolean).join(' · ')
  const turnGroups = useMemo(() => (turns?.length ? groupConsecutiveTurns(turns) : []), [turns])

  const plainTranscript = useMemo(() => {
    if (!turns?.length) return ''
    return turns
      .map((turn) => {
        const speaker = t(turn.role === 'user' ? 'voice.realtime.speaker.user' : 'voice.realtime.speaker.assistant')
        const suffix = turn.interrupted ? ` (${t('voice.realtime.phase.interrupted')})` : ''
        return `${speaker}${suffix}: ${turn.text}`
      })
      .join('\n\n')
  }, [t, turns])

  return (
    <div className="my-4 w-full min-w-0">
      <div
        role="separator"
        aria-label={stoppedLabel}
        className="flex w-full items-center gap-3 text-xs text-muted-foreground select-none">
        <div className="h-px flex-1 bg-border-subtle" />
        <span className="shrink-0 tabular-nums">{stoppedLabel}</span>
        <div className="h-px flex-1 bg-border-subtle" />
      </div>

      {hasTurns && (
        <Dialog open={open} onOpenChange={setOpen}>
          <div className="mt-3 max-w-2xl overflow-hidden rounded-2xl border border-border/75 bg-card text-foreground">
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/75 text-muted-foreground">
                  <FileText aria-hidden className="size-4" />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-foreground">
                    {t('voice.realtime.transcript_title')}
                  </div>
                  {metaLine && <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">{metaLine}</div>}
                </div>
              </div>
              <DialogTrigger asChild>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="h-8 shrink-0 rounded-lg px-3.5 text-xs font-medium">
                  {t('common.open')}
                </Button>
              </DialogTrigger>
            </div>

            {displaySummary && (
              <div className="border-t border-border/50 px-4 py-3.5">
                <p className="line-clamp-3 text-[14px] leading-relaxed font-medium text-foreground [overflow-wrap:anywhere]">
                  {displaySummary}
                </p>
              </div>
            )}
          </div>

          <DialogContent
            size="lg"
            showCloseButton={false}
            className="flex max-h-[78vh] flex-col gap-0 overflow-hidden rounded-2xl p-0">
            <DialogHeader className="flex flex-row items-center justify-between gap-3 border-b border-border/55 px-5 py-4">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/75 text-muted-foreground">
                  <Mic aria-hidden className="size-4" />
                </div>
                <div className="min-w-0">
                  <DialogTitle className="truncate text-[15px] font-semibold tracking-[-0.01em] text-foreground">
                    {t('voice.realtime.transcript_title')}
                  </DialogTitle>
                  {(metaLine || modelName) && (
                    <DialogDescription className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                      {metaLine && <span>{metaLine}</span>}
                      {modelName && (
                        <span className="rounded-md bg-muted/75 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {modelName}
                        </span>
                      )}
                    </DialogDescription>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {plainTranscript && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={t(copied ? 'common.copied' : 'common.copy')}
                    className="h-8 gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      void navigator.clipboard?.writeText(plainTranscript).then(() => {
                        setCopied(true)
                        window.clearTimeout(copyTimerRef.current)
                        copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500)
                      })
                    }}>
                    {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    <span>{t(copied ? 'common.copied' : 'common.copy')}</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('common.close')}
                  className="size-8 rounded-lg text-muted-foreground hover:text-foreground"
                  onClick={() => setOpen(false)}>
                  <X className="size-4" />
                </Button>
              </div>
            </DialogHeader>

            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-5 px-6 py-5">
                {turnGroups.map((group, groupIndex) =>
                  group.role === 'user' ? (
                    <div key={`${groupIndex}-user`} className="flex flex-col items-end gap-1.5">
                      <span className="sr-only">{t('voice.realtime.speaker.user')}</span>
                      {group.items.map((turn, itemIndex) => (
                        <div
                          key={`${groupIndex}-u-${itemIndex}`}
                          className="max-w-[82%] rounded-2xl rounded-tr-md bg-muted/80 px-4 py-2.5 text-[14px] leading-relaxed whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                          <span>{turn.text}</span>
                          {turn.interrupted && (
                            <span className="ml-1.5 inline-flex align-middle rounded-full bg-background/80 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                              {t('voice.realtime.phase.interrupted')}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div key={`${groupIndex}-assistant`} className="flex max-w-[92%] flex-col gap-1.5">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <span aria-hidden className="size-1.5 rounded-full bg-info" />
                        <span>{t('voice.realtime.speaker.assistant')}</span>
                      </div>
                      <div className="flex flex-col gap-2.5 pl-3">
                        {group.items.map((turn, itemIndex) => (
                          <p
                            key={`${groupIndex}-a-${itemIndex}`}
                            className="text-[14px] leading-[1.7] whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                            <span>{turn.text}</span>
                            {turn.interrupted && (
                              <span className="ml-1.5 inline-flex align-middle rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                                {t('voice.realtime.phase.interrupted')}
                              </span>
                            )}
                          </p>
                        ))}
                      </div>
                    </div>
                  )
                )}
              </div>
            </ScrollArea>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

/** Voice session timeline entry (started divider or stopped divider; legacy calls may also include turns). */
export function VoiceSessionMarker({ data, createdAt }: { data: VoiceSessionPartData; createdAt?: string | number }) {
  const { t, i18n } = useTranslation()

  if (data.status === 'stopped') {
    return (
      <VoiceStoppedCard
        startedAt={data.startedAt ?? createdAt}
        durationMs={data.durationMs}
        summary={data.summary}
        modelName={data.modelName}
        turns={data.turns}
      />
    )
  }

  const timeLabel = formatVoiceTime(data.startedAt ?? createdAt, i18n?.resolvedLanguage ?? i18n?.language ?? 'en')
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

/** Legacy voice transcript rows render as a stopped divider with an expandable transcript dialog. */
export function VoiceTranscriptCard({
  text,
  transcript,
  createdAt
}: {
  text: string
  transcript: LegacyTranscript
  createdAt?: string | number
}) {
  const turns = useMemo<VoiceSessionTurnData[]>(
    () =>
      transcript.turns.map(({ role, start, end, interrupted }) => ({
        role,
        text: text.slice(start, end),
        ...(interrupted && { interrupted })
      })),
    [text, transcript.turns]
  )

  return (
    <VoiceStoppedCard
      startedAt={createdAt}
      durationMs={transcript.durationMs}
      modelName={transcript.modelName}
      turns={turns}
    />
  )
}
