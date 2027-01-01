import { isEqual } from 'es-toolkit'
import { Check, Copy, Trash2 } from 'lucide-react'
import { type ComponentProps, memo, useEffect, useEffectEvent, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, InfoTooltip, ScrollArea } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { SPEAKER_DOTS } from '@renderer/components/interpretation/CaptionFlow'
import { gapText } from '@renderer/components/interpretation/captionLabels'
import { type CaptionSession, useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { type ListedSpeaker, listSpeakers, speakerName } from '@renderer/components/interpretation/captionSpeakers'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import { type TranscriptEntry, transcriptEntries, transcriptText } from '@renderer/components/interpretation/transcript'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { CaptionText } from '@shared/ai/interpretation'

import { ClickableIconTooltip } from '../ClickableIconTooltip'
import { isActive } from './interpreterSetup'

const logger = loggerService.withContext('LiveInterpreterTranscript')

const textOf = ({ settled, tentative }: CaptionText) => settled + tentative

/** What was said in the running session, or in the last one. */
export function TranscriptTopic() {
  const session = useCaptionSession()
  if (!session) return null
  return <Transcript session={session} live={isActive(session.state)} />
}

function Transcript({ session, live }: { readonly session: CaptionSession; readonly live: boolean }) {
  const { t } = useTranslation()
  const heading = useRef<HTMLHeadingElement>(null)
  const followEnd = useFollowEnd(live)
  const { segments, gaps, state, clock } = session
  const entries = useMemo(() => transcriptEntries({ segments, gaps, state }), [segments, gaps, state])
  const speakers = useMemo(() => listSpeakers(segments), [segments])
  const changes = useMemo(() => speakerChanges(entries), [entries])
  const title = live ? t('interpretation.settings.transcript.live') : t('interpretation.settings.transcript.last')

  return (
    <section aria-label={title} className="min-w-0 rounded-xl border border-border-subtle">
      <div className="flex min-h-16 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <div className="min-w-0">
          <h2 ref={heading} tabIndex={-1} className="flex items-center gap-1.5 text-sm font-medium outline-none">
            {title}
            <ClickableIconTooltip icon={InfoTooltip} content={t('interpretation.settings.transcript.hint')} />
          </h2>
          {entries.length > 0 && (
            <p className="text-xs text-muted-foreground tabular-nums">
              {[
                !live && formatDuration(clock.elapsedMs),
                t('interpretation.settings.transcript.sentences', {
                  count: entries.filter((entry) => 'segment' in entry).length
                })
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </div>
        {entries.length > 0 && (
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <CopyTranscript entries={entries} speakers={speakers} />
            {!live &&
              state.phase !== 'idle' && (
                // The button is gone with the text, so the focus needs another place.
                <ClearTranscript sessionId={state.sessionId} onCleared={() => heading.current?.focus()} />
              )}
          </div>
        )}
      </div>
      {entries.length > 0 ? (
        <ScrollArea
          className="max-h-[min(36rem,60vh)] border-t border-border-subtle"
          viewportProps={{
            ...followEnd,
            role: 'region',
            'aria-label': t('interpretation.settings.topic_transcript'),
            tabIndex: 0
          }}>
          <ol className="space-y-3 px-4 py-3">
            {entries.map((entry) => (
              <Entry key={entry.key} entry={entry} speaker={speakers.get(changes.get(entry.key) ?? '')} />
            ))}
          </ol>
        </ScrollArea>
      ) : (
        <p className="border-t border-border-subtle px-4 py-10 text-center text-sm text-muted-foreground">
          {live ? t('interpretation.caption.notice.listening') : t('interpretation.settings.transcript.empty')}
        </p>
      )}
    </section>
  )
}

/** Where another person begins to speak, and who. */
function speakerChanges(entries: readonly TranscriptEntry[]): ReadonlyMap<string, string> {
  const changes = new Map<string, string>()
  let last: string | undefined
  for (const entry of entries) {
    if ('gap' in entry) continue
    const id = entry.segment.speaker?.id
    if (id && id !== last) changes.set(entry.key, id)
    last = id
  }
  return changes
}

/** Stays at the end while new text arrives, until someone scrolls up. */
function useFollowEnd(live: boolean): ComponentProps<'div'> {
  const ref = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const follow = useEffectEvent(() => {
    const { current: viewport } = ref
    if (live && viewport && atEnd.current) viewport.scrollTop = viewport.scrollHeight
  })
  // The first text brings the list with it, so every render looks again.
  useEffect(() => follow())
  return {
    ref,
    onScroll: ({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
      atEnd.current = scrollHeight - scrollTop - clientHeight < 32
    }
  }
}

const Entry = memo(
  function Entry({ entry, speaker }: { readonly entry: TranscriptEntry; readonly speaker?: ListedSpeaker }) {
    const { t } = useTranslation()
    if ('gap' in entry) {
      return (
        <li className="flex gap-3 text-xs leading-6 text-muted-foreground">
          <Moment ms={entry.gap.fromMs} />
          {gapText(t, entry.gap)}
        </li>
      )
    }
    const { segment } = entry
    const translation = textOf(segment.translation)
    return (
      <li className="flex gap-3 text-sm leading-6 [contain-intrinsic-size:auto_3rem] [content-visibility:auto]">
        <Moment ms={segment.startMs} />
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {speaker && (
            <p className="flex items-center gap-1.5 text-xs leading-6 text-muted-foreground">
              <span
                aria-hidden
                className={cn('size-1.5 rounded-full', SPEAKER_DOTS[(speaker.number - 1) % SPEAKER_DOTS.length])}
              />
              {speakerName(t, speaker)}
            </p>
          )}
          {translation && <p lang={segment.translation.lang}>{translation}</p>}
          <p lang={segment.source.lang} className={cn(translation && 'text-muted-foreground')}>
            {textOf(segment.source)}
          </p>
        </div>
      </li>
    )
  },
  // The list is made anew with every caption, and nearly all of it stays the same.
  (before, after) => {
    const { entry: was } = before
    const { entry: is } = after
    if ('gap' in was || 'gap' in is) return 'gap' in was && 'gap' in is && was.gap === is.gap
    return was.segment === is.segment && isEqual(before.speaker, after.speaker)
  }
)

function Moment({ ms }: { readonly ms: number }) {
  return (
    <span className="min-w-10 shrink-0 text-xs leading-6 text-muted-foreground tabular-nums">{formatDuration(ms)}</span>
  )
}

interface CopyTranscriptProps {
  readonly entries: readonly TranscriptEntry[]
  readonly speakers: ReadonlyMap<string, ListedSpeaker>
}

function CopyTranscript({ entries, speakers }: CopyTranscriptProps) {
  const { t } = useTranslation()
  const [copied, setCopied] = useTemporaryValue(false)
  const Icon = copied ? Check : Copy

  const copy = async () => {
    try {
      const text = transcriptText(entries, {
        speaker: ({ speaker }) => {
          const listed = speaker && speakers.get(speaker.id)
          return listed && speakerName(t, listed)
        },
        gap: (gap) => gapText(t, gap)
      })
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch (error) {
      logger.error('Failed to copy the transcript', error as Error)
      toast.error(t('message.copy.failed'))
    }
  }

  return (
    <Button variant="outline" size="sm" onClick={() => void copy()}>
      <Icon aria-hidden className="size-3.5" />
      {copied ? t('common.copied') : t('common.copy')}
    </Button>
  )
}

interface ClearTranscriptProps {
  readonly sessionId: string
  readonly onCleared: () => void
}

/** Only for a session that has ended. The page empties itself when the main process says so. */
function ClearTranscript({ sessionId, onCleared }: ClearTranscriptProps) {
  const { t } = useTranslation()

  const clear = async () => {
    const confirmed = await popup.confirm({
      title: t('interpretation.settings.transcript.clear_title'),
      content: t('interpretation.settings.transcript.clear_description'),
      okText: t('common.clear'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      centered: true
    })
    if (!confirmed) return
    try {
      await ipcApi.request('ai.interpretation.session.clear_transcript', { sessionId })
      onCleared()
    } catch (error) {
      logger.error('Failed to clear the transcript', error as Error)
      toast.error(t('common.delete_failed'))
    }
  }

  return (
    <Button variant="outline" size="sm" onClick={() => void clear()}>
      <Trash2 aria-hidden className="size-3.5" />
      {t('common.clear')}
    </Button>
  )
}
