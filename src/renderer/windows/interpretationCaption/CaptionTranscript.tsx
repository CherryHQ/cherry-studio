import { Check, Copy, TriangleAlert, X } from 'lucide-react'
import { type FC, memo, type UIEvent, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { gapText } from '@renderer/components/interpretation/captionLabels'
import type { CaptionSession } from '@renderer/components/interpretation/captionSession'
import { listSpeakers, speakerName } from '@renderer/components/interpretation/captionSpeakers'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import { transcriptEntries, transcriptText } from '@renderer/components/interpretation/transcript'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import type { CaptionSegment, CaptionText } from '@shared/ai/interpretation'

import { TOOLTIP_DELAY_MS } from './toolbarStyle'

const logger = loggerService.withContext('InterpretationCaption')

/** How close to its end the list still counts as being at the end. */
const END_TOLERANCE = 40
const COPY_ICONS = { idle: Copy, copied: Check, failed: TriangleAlert }

interface CaptionTranscriptProps {
  readonly session: CaptionSession
  readonly onClose: () => void
}

/** What was said in this session so far. Unlike a menu, it stays open while people work in other windows. */
export const CaptionTranscript: FC<CaptionTranscriptProps> = ({ session, onClose }) => {
  const { t } = useTranslation()
  const { segments, gaps, state } = session
  const ended = state.phase === 'stopped' || state.phase === 'failed'
  const entries = useMemo(() => transcriptEntries({ segments, gaps, ended }), [segments, gaps, ended])
  const speakers = useMemo(() => listSpeakers(segments), [segments])
  const nameOf = ({ speaker }: CaptionSegment) => {
    const listed = speaker && speakers.get(speaker.id)
    return listed && speakerName(t, listed)
  }
  const { viewport, content, onScroll } = useFollowEnd()
  const [copy, setCopy] = useTemporaryValue<keyof typeof COPY_ICONS>('idle')
  const CopyIcon = COPY_ICONS[copy]

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(transcriptText(entries, { speaker: nameOf, gap: (gap) => gapText(t, gap) }))
      setCopy('copied')
    } catch (error) {
      logger.warn('Failed to copy the transcript', error as Error)
      setCopy('failed')
    }
  }

  return (
    <section
      aria-label={t('interpretation.caption.transcript.title')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose()
      }}
      className="flex min-h-0 w-full max-w-140 flex-col rounded-xl border border-border bg-popover text-foreground shadow-md">
      <header className="flex h-10 shrink-0 items-center gap-0.5 border-b border-border pr-1 pl-3 text-xs">
        <h2 className="text-sm font-medium">{t('interpretation.caption.transcript.title')}</h2>
        <p role="status" className="min-w-0 flex-1 truncate px-2 text-muted-foreground">
          {copy === 'copied' && t('common.copied')}
          {copy === 'failed' && t('common.copy_failed')}
        </p>
        <Tooltip content={t('interpretation.caption.transcript.copy')} delay={TOOLTIP_DELAY_MS} asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('interpretation.caption.transcript.copy')}
            disabled={entries.length === 0}
            onClick={copyAll}>
            <CopyIcon />
          </Button>
        </Tooltip>
        <Tooltip content={t('common.close')} delay={TOOLTIP_DELAY_MS} asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t('common.close')} onClick={onClose}>
            <X />
          </Button>
        </Tooltip>
      </header>
      <ScrollArea
        className="flex-1"
        viewportProps={{
          ref: viewport,
          onScroll,
          // Scrolls with the keyboard as well.
          tabIndex: 0,
          className: 'overscroll-contain'
        }}
        contentProps={{ ref: content }}>
        {entries.length === 0 && (
          <p className="px-3 py-2.5 text-xs text-muted-foreground">{t('interpretation.caption.transcript.empty')}</p>
        )}
        <ol className="cursor-auto space-y-3 px-3 py-2.5 select-text empty:hidden">
          {entries.map((entry) =>
            'gap' in entry ? (
              <li key={entry.key} className="text-xs text-muted-foreground">
                {formatDuration(entry.atMs)} {gapText(t, entry.gap)}
              </li>
            ) : (
              <Utterance key={entry.key} segment={entry.segment} speaker={nameOf(entry.segment)} />
            )
          )}
        </ol>
      </ScrollArea>
    </section>
  )
}

/** Drawn once: a long session has about a thousand of them, and events arrive several times a second. */
const Utterance = memo<{ segment: CaptionSegment; speaker?: string }>(({ segment, speaker }) => (
  <li>
    <p className="mb-0.5 text-xs text-muted-foreground tabular-nums">
      {formatDuration(segment.startMs)} {speaker}
    </p>
    <Line text={segment.source} className="text-xs" />
    <Line text={segment.translation} className="text-sm font-medium" />
  </li>
))
Utterance.displayName = 'Utterance'

const Line: FC<{ text: CaptionText; className: string }> = ({ text: { lang, settled, tentative }, className }) =>
  settled || tentative ? (
    <p lang={lang} className={className}>
      {settled}
      {tentative}
    </p>
  ) : null

/** Keeps the end of the list in view, unless someone has scrolled away from it. */
function useFollowEnd() {
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const following = useRef(true)

  useEffect(() => {
    const element = viewport.current!
    // New entries make the content larger; moving the captions can make the panel smaller.
    const observer = new ResizeObserver(() => {
      if (following.current) element.scrollTop = element.scrollHeight
    })
    observer.observe(element)
    observer.observe(content.current!)
    return () => observer.disconnect()
  }, [])

  return {
    viewport,
    content,
    onScroll: ({ currentTarget }: UIEvent<HTMLElement>) => {
      const { scrollHeight, scrollTop, clientHeight } = currentTarget
      following.current = scrollHeight - scrollTop - clientHeight < END_TOLERANCE
    }
  }
}
