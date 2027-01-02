import { isEqual } from 'es-toolkit'
import { ArrowLeft, Trash2 } from 'lucide-react'
import {
  type ComponentProps,
  memo,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, InfoTooltip, ScrollArea, Tabs, TabsContent, TabsList, TabsTrigger } from '@cherrystudio/ui'
import { SPEAKER_DOTS } from '@renderer/components/interpretation/CaptionFlow'
import { gapText } from '@renderer/components/interpretation/captionLabels'
import { type ListedSpeaker, listSpeakers, speakerName } from '@renderer/components/interpretation/captionSpeakers'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import { type TranscriptEntry, transcriptEntries } from '@renderer/components/interpretation/transcript'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { CaptionSegment, CaptionText, InterpretationGap } from '@shared/ai/interpretation'

import { ClickableIconTooltip } from '../ClickableIconTooltip'
import { MinutesPanel } from './minutes/MinutesPanel'
import { useSessionMinutes } from './minutes/useMinutes'
import { CopyTranscript, ExportTranscript } from './TranscriptActions'
import { askToDelete } from './useKeptTranscripts'

const textOf = ({ settled, tentative }: CaptionText) => settled + tentative

const NOTHING = { segments: [], gaps: [] }

interface Props {
  readonly title: string
  /** Behind an icon beside the title. */
  readonly hint?: string
  readonly headingRef?: Ref<HTMLHeadingElement>
  /** Stands before the title. */
  readonly back?: ReactNode
  /** Below the title, before the number of sentences. */
  readonly details: readonly string[]
  readonly sessionId: string
  readonly startedAt: number
  readonly durationMs: number
  /** The speech was recognized on this computer. */
  readonly recognizedHere: boolean
  /** Absent while it is read, and when it cannot be. */
  readonly text?: { readonly segments: readonly CaptionSegment[]; readonly gaps: readonly InterpretationGap[] }
  /** More may follow. Until then it can only be copied. */
  readonly live?: boolean
  /** Between the title and the text. */
  readonly notice?: ReactNode
  /** In place of the text while there is none. */
  readonly empty?: string
  readonly onDeleted?: () => void
}

type Tab = 'minutes' | 'transcript'

/** What was said in one session with its minutes, and what can be done with both. */
export function TranscriptView({
  title,
  hint,
  headingRef,
  back,
  details,
  sessionId,
  startedAt,
  durationMs,
  recognizedHere,
  text,
  live = false,
  notice,
  empty,
  onDeleted
}: Props) {
  const { t } = useTranslation()
  const followEnd = useFollowEnd(live)
  const { segments, gaps } = text ?? NOTHING
  const entries = useMemo(() => transcriptEntries({ segments, gaps, ended: !live }), [segments, gaps, live])
  const speakers = useMemo(() => listSpeakers(segments), [segments])
  const changes = useMemo(() => speakerChanges(entries), [entries])
  const sentences = entries.filter((entry) => 'segment' in entry).length

  const remove = async () => {
    const deleted = await askToDelete(t, t('interpretation.settings.transcript.delete_title'), () =>
      ipcApi.request('ai.interpretation.transcript.delete', { sessionId })
    )
    if (deleted) onDeleted?.()
  }

  const ended = !live && entries.length > 0
  const minutes = useSessionMinutes(ended ? sessionId : undefined)
  const list = useRef<HTMLOListElement>(null)
  const { tab, open, source, showSource, leaveSource } = useTabs(list)
  // Decided once, so that a run that begins later takes nobody away from what they read.
  if (!tab && minutes) {
    open(minutes.kept || (minutes.run && minutes.run.phase !== 'done') ? 'minutes' : 'transcript')
  }

  const actions = (
    <>
      {entries.length > 0 && <CopyTranscript entries={entries} speakers={speakers} />}
      {ended && <ExportTranscript startedAt={startedAt} entries={entries} speakers={speakers} />}
      {onDeleted && (
        <Button variant="outline" size="sm" onClick={() => void remove()}>
          <Trash2 aria-hidden className="size-3.5" />
          {t('common.delete')}
        </Button>
      )}
    </>
  )
  const transcript = (
    <ScrollArea
      className="max-h-[min(36rem,60vh)] border-t border-border-subtle"
      viewportProps={{
        ...followEnd,
        role: 'region',
        'aria-label': t('interpretation.settings.topic_transcript'),
        tabIndex: 0
      }}>
      <ol ref={list} className="space-y-3 px-4 py-3">
        {entries.map((entry) => (
          <Entry
            key={entry.key}
            entry={entry}
            speaker={speakers.get(changes.get(entry.key) ?? '')}
            marked={entry.key === source?.segmentId}
          />
        ))}
      </ol>
    </ScrollArea>
  )

  return (
    <section aria-label={title} className="min-w-0 rounded-xl border border-border-subtle">
      <Tabs className="gap-0" value={tab ?? 'transcript'} onValueChange={(next) => open(next as Tab)}>
        <div className="flex min-h-16 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          {back}
          <div className="min-w-0">
            <h2 ref={headingRef} tabIndex={-1} className="flex items-center gap-1.5 text-sm font-medium outline-none">
              {title}
              {hint && <ClickableIconTooltip icon={InfoTooltip} content={hint} />}
            </h2>
            {(details.length > 0 || sentences > 0) && (
              <p className="text-xs text-muted-foreground tabular-nums">
                {[...details, sentences > 0 && t('interpretation.settings.transcript.sentences', { count: sentences })]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
          </div>
          <div className="ml-auto flex flex-wrap justify-end gap-2 empty:hidden">
            {ended ? (
              <TabsList>
                <TabsTrigger value="minutes">{t('interpretation.minutes.tab')}</TabsTrigger>
                <TabsTrigger value="transcript">{t('interpretation.minutes.tab_transcript')}</TabsTrigger>
              </TabsList>
            ) : (
              actions
            )}
          </div>
        </div>
        {notice}
        {ended && minutes && (
          <>
            {/* Both stay, so that each is where it was when someone comes back to it. */}
            <TabsContent value="minutes" forceMount hidden={tab !== 'minutes'}>
              <MinutesPanel
                sessionId={sessionId}
                startedAt={startedAt}
                durationMs={durationMs}
                recognizedHere={recognizedHere}
                segments={segments}
                gaps={gaps}
                speakers={speakers}
                sentences={sentences}
                minutes={minutes}
                onShowSource={showSource}
              />
            </TabsContent>
            <TabsContent value="transcript" forceMount hidden={tab !== 'transcript'}>
              <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle px-4 py-2">
                {source && (
                  <Button variant="outline" size="sm" onClick={leaveSource}>
                    <ArrowLeft aria-hidden className="size-3.5" />
                    {t('interpretation.minutes.back')}
                  </Button>
                )}
                <div className="ml-auto flex flex-wrap justify-end gap-2">{actions}</div>
              </div>
              {transcript}
            </TabsContent>
          </>
        )}
        {live && entries.length > 0 && transcript}
        {entries.length === 0 && empty && (
          <p className="border-t border-border-subtle px-4 py-10 text-center text-sm text-muted-foreground">{empty}</p>
        )}
      </Tabs>
    </section>
  )
}

/** What is open, and the way from the minutes to a sentence and back to where someone was. */
function useTabs(list: RefObject<HTMLOListElement | null>) {
  const [tab, setTab] = useState<Tab>()
  const [source, setSource] = useState<{ readonly segmentId: string }>()
  const origin = useRef<Element>(null)
  const returns = useRef(false)

  // A sentence can be scrolled to, and a button focused, only once its tab is visible.
  useEffect(() => {
    if (!source) return
    const entry = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-entry]') ?? []).find(
      (item) => item.dataset.entry === source.segmentId
    )
    entry?.focus({ preventScroll: true })
    entry?.scrollIntoView({ block: 'center' })
  }, [source, list])
  useEffect(() => {
    if (tab !== 'minutes' || !returns.current) return
    returns.current = false
    if (origin.current instanceof HTMLElement) origin.current.focus()
  }, [tab])

  const open = (next: Tab) => {
    setSource(undefined)
    setTab(next)
  }
  return {
    tab,
    open,
    source,
    showSource: useCallback((segmentId: string) => {
      origin.current = document.activeElement
      setSource({ segmentId })
      setTab('transcript')
    }, []),
    leaveSource: () => {
      returns.current = true
      open('minutes')
    }
  }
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

interface EntryProps {
  readonly entry: TranscriptEntry
  readonly speaker?: ListedSpeaker
  /** Someone came here from the minutes. */
  readonly marked: boolean
}

const Entry = memo(
  function Entry({ entry, speaker, marked }: EntryProps) {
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
      <li
        data-entry={entry.key}
        tabIndex={-1}
        aria-current={marked || undefined}
        className={cn(
          '-mx-2 flex gap-3 rounded-md px-2 text-sm leading-6 outline-none [contain-intrinsic-size:auto_3rem] [content-visibility:auto]',
          marked && 'bg-accent'
        )}>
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
    return was.segment === is.segment && before.marked === after.marked && isEqual(before.speaker, after.speaker)
  }
)

function Moment({ ms }: { readonly ms: number }) {
  return (
    <span className="min-w-10 shrink-0 text-xs leading-6 text-muted-foreground tabular-nums">{formatDuration(ms)}</span>
  )
}
