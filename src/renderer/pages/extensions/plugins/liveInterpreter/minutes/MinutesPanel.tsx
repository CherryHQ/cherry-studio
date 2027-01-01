import { FileText, type LucideIcon, Sparkles, TriangleAlert, X } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Progress } from '@cherrystudio/ui'
import { type ListedSpeaker, speakerName } from '@renderer/components/interpretation/captionSpeakers'
import { cn } from '@renderer/utils/style'
import type { CaptionSegment, InterpretationGap } from '@shared/ai/interpretation'
import { MINUTES_MIN_SENTENCES } from '@shared/ai/interpretationMinutes'

import { KeptMinutesView } from './KeptMinutesView'
import { MinutesModelPicker, ReceiverLine, useMinutesOptions, writtenBy } from './MinutesChoices'
import { MinutesDocument, Warning } from './MinutesDocument'
import { MinutesForm } from './MinutesForm'
import type { MinutesSession } from './MinutesPoint'
import { failureText } from './minutesProblems'
import { speakerNames } from './minutesText'
import { minutesWarnings } from './minutesWarnings'
import { type MinutesRun, type ReceiverAnswer, type SessionMinutesAnswer, useMinutesReceiver } from './useMinutes'
import { useMinutesRequests } from './useMinutesRequests'

interface Props {
  readonly sessionId: string
  readonly startedAt: number
  readonly durationMs: number
  /** The speech was recognized on this computer. */
  readonly recognizedHere: boolean
  readonly segments: readonly CaptionSegment[]
  readonly gaps: readonly InterpretationGap[]
  readonly speakers: ReadonlyMap<string, ListedSpeaker>
  /** How many were said. */
  readonly sentences: number
  readonly minutes: SessionMinutesAnswer
  /** Leads to the original wording of a sentence. */
  readonly onShowSource: (segmentId: string) => void
}

/** The minutes of one session: what is asked first, what is being written, and what came of it. */
export function MinutesPanel({ minutes: { run, kept, problem }, sentences, segments, onShowSource, ...props }: Props) {
  const { sessionId, recognizedHere, gaps, speakers } = props
  const { t } = useTranslation()
  const answer = useMinutesReceiver()
  const requests = useMinutesRequests(sessionId, answer)
  const [options] = useMinutesOptions()
  const [insists, setInsists] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const session = useMemo<MinutesSession>(
    () => ({
      segments: new Map(segments.map((segment) => [segment.id, segment])),
      speakers: [...speakers.values()].map((speaker) => ({ id: speaker.id, name: speakerName(t, speaker) })),
      nameOf: speakerNames(t, speakers),
      onShowSource
    }),
    [segments, speakers, t, onShowSource]
  )

  const active = run?.phase === 'writing' || run?.phase === 'merging' ? run : undefined
  if (active && dismissed) setDismissed(false)
  // Who cancels knows it. Only what was finished until then is worth a word.
  const broken =
    !dismissed && (run?.phase === 'failed' || (run?.phase === 'cancelled' && run.minutes && !kept)) ? run : undefined
  const partial = kept ? undefined : broken?.minutes
  const isShort = sentences < MINUTES_MIN_SENTENCES && !insists
  const view = active ? 'active' : kept ? 'kept' : broken ? 'broken' : isShort ? 'short' : 'form'
  const region = useKeptFocus(`${view} ${broken?.phase}`)

  const notice = broken && (
    <Broken
      run={broken}
      answer={answer}
      compact={Boolean(kept ?? partial)}
      onRetry={requests.retry}
      onDismiss={() => setDismissed(true)}
    />
  )

  return (
    <div
      ref={region}
      role="group"
      aria-label={t('interpretation.minutes.title')}
      tabIndex={-1}
      className="outline-none">
      {active ? (
        <Writing run={active} onCancel={() => void requests.cancel()} />
      ) : kept ? (
        <KeptMinutesView {...props} kept={kept} session={session} answer={answer} requests={requests} notice={notice} />
      ) : broken ? (
        <>
          {notice}
          {partial && (
            <MinutesDocument minutes={partial} session={session} warnings={minutesWarnings(t, partial, gaps)} />
          )}
        </>
      ) : isShort ? (
        <Message icon={FileText} title={t('interpretation.minutes.short_title', { count: sentences })}>
          <p className="text-muted-foreground">{t('interpretation.minutes.short_description')}</p>
          <Button variant="outline" size="sm" className="mt-2" onClick={() => setInsists(true)}>
            {t('interpretation.minutes.short_write')}
          </Button>
        </Message>
      ) : (
        <div className="border-t border-border-subtle px-4 py-3">
          <MinutesForm
            answer={answer}
            recognizedHere={recognizedHere}
            notice={problem && <Warning>{t('interpretation.minutes.unreadable')}</Warning>}
            onWrite={() => requests.start(options, insists)}
          />
        </div>
      )}
    </div>
  )
}

/** The keyboard stays in the panel when what it was on goes away with the last `view`. */
function useKeptFocus(view: string) {
  const region = useRef<HTMLDivElement>(null)
  const shown = useRef(view)
  useEffect(() => {
    if (shown.current === view) return
    shown.current = view
    if (document.activeElement === document.body) region.current?.focus({ preventScroll: true })
  }, [view])
  return region
}

interface MessageProps {
  readonly icon: LucideIcon
  readonly title: string
  readonly role?: 'alert' | 'status'
  readonly children: ReactNode
}

function Message({ icon: Icon, title, role, children }: MessageProps) {
  return (
    <div className="border-t border-border-subtle px-4 py-8">
      <div role={role} className="mx-auto flex max-w-sm flex-col items-center gap-1.5 text-center text-sm">
        <Icon aria-hidden className={cn('size-5 text-muted-foreground', role === 'alert' && 'text-warning')} />
        <p className="font-medium">{title}</p>
        {children}
      </div>
    </div>
  )
}

interface WritingProps {
  readonly run: Extract<MinutesRun, { part: number }>
  readonly onCancel: () => void
}

function Writing({ run: { phase, part, parts, receiver }, onCancel }: WritingProps) {
  const { t } = useTranslation()
  const long = parts > 1
  const merging = phase === 'merging'
  const title = long ? t('interpretation.minutes.writing_long', { count: parts }) : t('interpretation.minutes.writing')
  const step = merging
    ? t('interpretation.minutes.writing_merging')
    : long && t('interpretation.minutes.writing_part', { part, parts })

  return (
    <Message icon={Sparkles} title={title} role="status">
      <p className="text-muted-foreground">{[step, writtenBy(t, receiver)].filter(Boolean).join(' ')}</p>
      {/* One part has no steps to count. The merge is the last one. */}
      <Progress
        aria-label={title}
        className="mt-2 w-56"
        max={parts + 1}
        {...(long && { value: merging ? parts : part - 1 })}
      />
      <Button variant="outline" size="sm" className="mt-2" onClick={onCancel}>
        {t('common.cancel')}
      </Button>
    </Message>
  )
}

interface BrokenProps {
  readonly run: Extract<MinutesRun, { phase: 'failed' | 'cancelled' }>
  readonly answer?: ReceiverAnswer
  /** There are minutes to read below it. */
  readonly compact: boolean
  readonly onRetry: () => Promise<boolean>
  readonly onDismiss: () => void
}

/** Why minutes were not finished. Another model is the person's choice and never Cherry Studio's. */
function Broken({ run, answer, compact, onRetry, onDismiss }: BrokenProps) {
  const { t } = useTranslation()
  const [starting, setStarting] = useState(false)
  const receiver = answer?.receiver
  const reason = failureText(t, run.phase === 'failed' ? run.reason : 'cancelled', run.receiver.serviceName)
  const again = run.minutes ? t('interpretation.minutes.continue') : t('common.retry')

  const retry = async () => {
    setStarting(true)
    await onRetry().finally(() => setStarting(false))
  }

  const choices = (
    <div className={cn('flex flex-wrap items-center gap-2', !compact && 'mt-2 justify-center')}>
      <MinutesModelPicker label={t('common.model')} onChange={() => answer?.refresh()} />
      <Button size="sm" disabled={!receiver} loading={starting} onClick={() => void retry()}>
        {receiver && !receiver.confirmed
          ? t('interpretation.minutes.continue_with', { service: receiver.serviceName })
          : again}
      </Button>
      {!compact && (
        <Button variant="outline" size="sm" onClick={onDismiss}>
          {t('interpretation.minutes.start_over')}
        </Button>
      )}
    </div>
  )
  // Where the text goes matters once it is another place than before.
  const receiverLine = answer && !receiver?.confirmed && <ReceiverLine answer={answer} />

  if (!compact) {
    return (
      <Message icon={TriangleAlert} title={reason} role="alert">
        <p className="text-muted-foreground">{t('interpretation.minutes.failed_description')}</p>
        {choices}
        {receiverLine}
      </Message>
    )
  }
  return (
    <div role="alert" className="space-y-2 border-t border-border-subtle bg-accent/50 px-4 py-3 text-sm">
      <div className="flex items-start gap-2">
        <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <p className="min-w-0 flex-1">{reason}</p>
        <Button
          variant="ghost"
          size="icon-sm"
          className="-my-1 text-muted-foreground hover:text-foreground"
          aria-label={t('common.close')}
          title={t('common.close')}
          onClick={onDismiss}>
          <X className="size-3.5" />
        </Button>
      </div>
      {choices}
      {receiverLine}
    </div>
  )
}
