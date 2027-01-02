import { TriangleAlert } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Switch } from '@cherrystudio/ui'
import { type CaptionSession, isToldGap, useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import { chosenTexts } from '@renderer/components/interpretation/transcript'
import {
  KEEPING_TEXTS,
  type TranscriptKeeping,
  useTranscriptKeeping
} from '@renderer/components/interpretation/useTranscriptKeeping'
import type { InterpretationSessionState, InterpretationTranscriptItem } from '@shared/ai/interpretation'

import { KeptTranscript, KeptTranscripts } from './KeptTranscripts'
import { Setting } from './Setting'
import { TranscriptView } from './TranscriptView'
import { isActive } from './useInterpreterSetup'
import { useKeptTranscripts } from './useKeptTranscripts'

/** Whether transcripts are kept, the text that is only in memory, and every kept transcript. */
export function TranscriptTopic() {
  const { t } = useTranslation()
  const page = useRef<HTMLDivElement>(null)
  const session = useCaptionSession()
  const state = session && session.state.phase !== 'idle' ? session.state : undefined
  const keeping = useTranscriptKeeping(state?.sessionId)
  const { items, failed } = useKeptTranscripts()
  const [openId, setOpenId] = useState<string>()
  const [lastOpened, setLastOpened] = useState<string>()
  const open = items?.find((item) => item.sessionId === openId)

  const live = state !== undefined && isActive(state)
  // Text that someone has followed here stays when its session ends, although it is in the list then.
  const [followed, setFollowed] = useState<string>()
  if (live && followed !== state.sessionId) setFollowed(state.sessionId)
  const hasEntries =
    session !== undefined &&
    (session.segments.some((segment) => chosenTexts(segment).length > 0) || session.gaps.some(isToldGap))
  const isOfSession = (item: InterpretationTranscriptItem) => item.sessionId === state?.sessionId
  const isKept = !keeping.saveFailed && (items?.some(isOfSession) ?? !failed)
  const showsSession = live || (hasEntries && (!isKept || followed === state?.sessionId))
  // What an earlier save has left is not the whole text, which is shown above the list.
  const listed = showsSession && keeping.saveFailed ? items?.filter((item) => !isOfSession(item)) : items

  // What had the focus is gone with the text.
  const focusPage = () => page.current?.focus()

  if (open && !('unreadable' in open)) {
    return (
      <div ref={page} tabIndex={-1} className="outline-none">
        <KeptTranscript
          key={open.sessionId}
          head={open}
          onClose={() => {
            setLastOpened(openId)
            setOpenId(undefined)
          }}
          onDeleted={focusPage}
        />
      </div>
    )
  }

  return (
    <div ref={page} tabIndex={-1} className="space-y-3 outline-none">
      <KeepSetting keeping={keeping} />
      {session && state && showsSession && (
        <SessionTranscript session={session} state={state} live={live} keeping={keeping} onDeleted={focusPage} />
      )}
      {failed && (
        <p role="alert" className="flex items-center gap-2 px-4 text-sm">
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
          {t('interpretation.settings.transcript.list_failed')}
        </p>
      )}
      {listed && (listed.length > 0 || !showsSession) && (
        <KeptTranscripts
          items={listed}
          empty={t('interpretation.settings.transcript.empty')}
          lastOpened={lastOpened}
          onOpen={setOpenId}
          onDeleted={focusPage}
        />
      )}
    </div>
  )
}

function KeepSetting({ keeping: { on, choose } }: { readonly keeping: TranscriptKeeping }) {
  const { t } = useTranslation()
  const label = t('interpretation.settings.transcript.keep')
  return (
    <section aria-label={label} className="rounded-xl border border-border-subtle px-4 py-1.5">
      <Setting label={label} hint={t('interpretation.settings.transcript.keep_hint')}>
        <Switch size="sm" aria-label={label} checked={on} onCheckedChange={choose} />
      </Setting>
    </section>
  )
}

interface SessionProps {
  readonly session: CaptionSession
  readonly state: Exclude<InterpretationSessionState, { phase: 'idle' }>
  readonly live: boolean
  readonly keeping: TranscriptKeeping
  readonly onDeleted: () => void
}

/** The running session, or the last one while its text is only in memory. */
function SessionTranscript({ session, state, live, keeping, onDeleted }: SessionProps) {
  const { t } = useTranslation()
  const { status, retry, retrying } = keeping
  const problem = status && status !== 'ask' && status !== 'not-kept' && status !== 'kept' ? status : undefined

  return (
    <TranscriptView
      key={state.sessionId}
      title={live ? t('interpretation.settings.transcript.live') : t('interpretation.settings.transcript.last')}
      hint={status === 'ask' || status === 'not-kept' ? t('interpretation.settings.transcript.hint') : undefined}
      details={live ? [] : [formatDuration(session.clock.elapsedMs)]}
      sessionId={state.sessionId}
      startedAt={state.startedAt}
      durationMs={session.clock.elapsedMs}
      recognizedHere={state.engine.kind === 'local'}
      text={session}
      live={live}
      notice={
        problem && (
          <div role="alert" className="flex items-center gap-2 px-4 pb-3 text-sm">
            <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
            <span className="min-w-0 flex-1">{t(KEEPING_TEXTS[problem])}</span>
            <Button variant="outline" size="sm" loading={retrying} onClick={() => void retry()}>
              {t('common.retry')}
            </Button>
          </div>
        )
      }
      empty={live ? t('interpretation.caption.notice.listening') : undefined}
      onDeleted={live ? undefined : onDeleted}
    />
  )
}
