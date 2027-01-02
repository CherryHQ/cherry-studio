import { type FC, type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { AudioMark } from '@renderer/components/interpretation/AudioMark'
import { refusalReason } from '@renderer/components/interpretation/captionErrors'
import { CaptionFlow } from '@renderer/components/interpretation/CaptionFlow'
import { type CaptionSession, useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { hasText } from '@renderer/components/interpretation/captionStage'
import { captionMetrics, captionStyle } from '@renderer/components/interpretation/captionStyle'
import { chosenTexts } from '@renderer/components/interpretation/transcript'
import { useCaptionLook } from '@renderer/components/interpretation/useCaptionLook'
import { useTranscriptKeeping } from '@renderer/components/interpretation/useTranscriptKeeping'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { isLinux } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import type { CaptionSegment, CaptionSpeaker, InterpretationSessionState } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'
import { pairOf } from '@shared/utils/interpretationSetup'

import { CaptionEndCard } from './CaptionEndCard'
import { CaptionNoticeBar, useCaptionMessage } from './CaptionNoticeBar'
import { type CaptionPanel, CaptionToolbar } from './CaptionToolbar'
import { CaptionTranscript } from './CaptionTranscript'
import { SpeakerNameBar } from './SpeakerNameBar'
import { useCaptionPlacement } from './useCaptionPlacement'
import { SEE_THROUGH, useClickThrough } from './useClickThrough'
import { useToolbarVisible } from './useToolbarVisible'
import { useWindowMove } from './useWindowMove'

const logger = loggerService.withContext('InterpretationCaption')

const STRIP_HEIGHT = 48
/** Room for the largest menu, beyond the strip. */
const PANEL_ROOM = 356
/** Room for a tooltip of two lines. */
const TOOLTIP_ROOM = 56
/** A closing menu still fades. */
const PANEL_CLOSE_MS = 200
/** Room for the transcript, beyond the strip. */
const TRANSCRIPT_ROOM = 400
/** Of the closing card, and of the transcript. */
const CARD_WIDTH = 560
const REFUSAL_MS = 6_000

type ActiveState = Exclude<InterpretationSessionState, { phase: 'idle' }>

const CaptionWindow: FC = () => {
  const session = useCaptionSession()
  if (!session || session.state.phase === 'idle') return null
  return <CaptionWindowContent key={session.state.sessionId} session={session} state={session.state} />
}

const CaptionWindowContent: FC<{ session: CaptionSession; state: ActiveState }> = ({ session, state }) => {
  const { t } = useTranslation()
  const { sessionId, engine } = state
  const providerId = engine.kind === 'cloud' ? engine.providerId : undefined
  const ended = state.phase === 'stopped' || state.phase === 'failed'
  const content = useRef<HTMLDivElement>(null)
  const { panel, setPanel, needsRoom } = useCaptionPanel()
  const toolbar = useToolbarVisible()
  const transcript = useTranscriptPanel(content)
  const naming = useSpeakerNaming(content)
  const showsToolbar = toolbar.visible || panel !== undefined || transcript.open || state.phase === 'paused'
  // Set once someone reaches the toolbar, so that the window is large enough before a tooltip opens.
  const [reached, setReached] = useState(false)
  if (reached && !showsToolbar) setReached(false)
  const panelRoom = Math.max(needsRoom ? PANEL_ROOM : 0, transcript.open ? TRANSCRIPT_ROOM : 0)
  // Linux would not report the pointer any more. There the window becomes as narrow as the transcript instead.
  const passesClicks = !isLinux
  // With a menu open, a click beside it closes the menu.
  useClickThrough(passesClicks && panel === undefined)
  const placement = useCaptionPlacement(content, {
    width: ended || (transcript.open && !passesClicks) ? CARD_WIDTH : undefined,
    stripHeight: ended
      ? transcript.open
        ? TRANSCRIPT_ROOM
        : 0
      : STRIP_HEIGHT + (panelRoom || (reached ? TOOLTIP_ROOM : 0))
  })
  // Nothing opens in the room of a tooltip.
  const hasPanelRoom = placement !== undefined && placement.stripHeight > STRIP_HEIGHT + TOOLTIP_ROOM
  const controls = useCaptionLook()
  const { look } = controls
  const [, saveLanguages] = usePreference('feature.interpretation.languages')
  const style = useMemo(() => captionStyle(look), [look])
  const metrics = useMemo(() => captionMetrics(look, placement?.maxCaptionHeight), [look, placement?.maxCaptionHeight])
  const move = useWindowMove()
  const [refusal, setRefusal] = useRefusal()
  const hasCaptions = session.segments.some((segment) => hasText(segment, metrics))
  const message = useCaptionMessage(session, hasCaptions, refusal)
  const keeping = useTranscriptKeeping(sessionId)
  const hasTranscript = ended && session.segments.some((segment) => chosenTexts(segment).length > 0)

  // The focused button went away with the toolbar, or with the question that it answered.
  useEffect(() => {
    if (ended && document.hasFocus() && document.activeElement === document.body) content.current?.focus()
  }, [ended, keeping.status])

  const ignore = (error: unknown) => logger.warn('The session changed before a command reached it', error as Error)
  const refuse = (error: unknown) => setRefusal(refusalReason(error))

  const strip = naming.speaker ? (
    <SpeakerNameBar
      key={naming.speaker.id}
      speaker={naming.speaker}
      onSave={(name) => {
        naming.close()
        const input = { sessionId, speakerId: naming.speaker!.id, name }
        void ipcApi.request('ai.interpretation.session.rename_speaker', input).catch(ignore)
      }}
      onClose={naming.close}
    />
  ) : showsToolbar ? (
    <CaptionToolbar
      session={session}
      state={state}
      message={message}
      look={controls}
      openPanel={hasPanelRoom ? panel : undefined}
      onPanelChange={setPanel}
      panelSide={placement?.stripSide === 'below' ? 'bottom' : 'top'}
      onReach={() => setReached(true)}
      transcriptOpen={transcript.open}
      onTranscript={transcript.toggle}
      onPause={() => void ipcApi.request('ai.interpretation.session.pause', { sessionId }).catch(ignore)}
      onResume={() => void ipcApi.request('ai.interpretation.session.resume', { sessionId }).catch(ignore)}
      onStop={() => void ipcApi.request('ai.interpretation.session.stop', { sessionId }).catch(ignore)}
      onDirections={(directions) => {
        setRefusal(undefined)
        void ipcApi
          .request('ai.interpretation.session.set_directions', { sessionId, directions: [...directions] })
          // The next session starts with the languages chosen last.
          .then(() => void saveLanguages(pairOf(directions)).catch(ignore), refuse)
      }}
    />
  ) : (
    message && <CaptionNoticeBar message={message} />
  )

  return (
    <div
      {...SEE_THROUGH}
      {...toolbar.handlers}
      className={cn(
        'flex h-screen w-screen',
        placement?.stripSide === 'below' ? 'flex-col' : 'flex-col-reverse',
        // Until the main process has made room, the window has the wrong size.
        !placement && 'invisible'
      )}>
      <div
        ref={content}
        role="group"
        // The arrow keys move the window from here.
        tabIndex={0}
        aria-label={t('interpretation.caption.window')}
        aria-description={t('interpretation.caption.move_hint')}
        className="w-full shrink-0 cursor-grab rounded-xl active:cursor-grabbing"
        {...move}>
        {ended ? (
          <CaptionEndCard
            session={session}
            problem={refusal ?? (state.phase === 'failed' ? state.reason : undefined)}
            keeping={hasTranscript ? keeping : undefined}
            transcriptOpen={transcript.open}
            onTranscript={transcript.toggle}
            onRestart={() => {
              setRefusal(undefined)
              const input = { engineId: engine.id, directions: [...state.directions] }
              void ipcApi.request('ai.interpretation.session.start', input).catch(refuse)
            }}
            onOpenMicrophoneSettings={() =>
              void ipcApi.request('ai.interpretation.microphone.open_settings').catch(ignore)
            }
            onOpenProviderSettings={providerId ? () => openRoute('/settings/provider', { id: providerId }) : undefined}
            onClose={() => void ipcApi.request('window.close')}
          />
        ) : (
          <div
            className="rounded-xl"
            style={{ background: style.background, padding: `${metrics.paddingY}px ${metrics.paddingX}px` }}>
            <CaptionFlow
              segments={session.segments}
              style={style}
              metrics={metrics}
              onNameSpeaker={(speaker) => {
                setPanel(undefined)
                naming.open(speaker)
              }}
            />
          </div>
        )}
      </div>
      {!ended && (
        <div
          {...SEE_THROUGH}
          className={cn(
            'flex shrink-0 items-center justify-center px-2',
            // The mark keeps its width, and the toolbar gives way.
            engine.kind === 'cloud' &&
              '@container grid grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(min-content,1fr)] gap-2'
          )}
          style={{ height: STRIP_HEIGHT }}>
          {engine.kind === 'cloud' ? (
            <>
              <div {...SEE_THROUGH} className="col-start-2 flex min-w-0 justify-center">
                {strip}
              </div>
              <div {...SEE_THROUGH} className="flex max-w-[40cqw] justify-end justify-self-end">
                <AudioMark engine={engine} paused={state.phase === 'paused'} explained={showsToolbar} />
              </div>
            </>
          ) : (
            strip
          )}
        </div>
      )}
      {transcript.open && hasPanelRoom && (
        <div {...SEE_THROUGH} className={cn('flex min-h-0 flex-1 justify-center', ended && 'py-2')}>
          <CaptionTranscript session={session} onClose={transcript.toggle} />
        </div>
      )}
      {/* Stays mounted, so that screen readers announce what changes in it. */}
      <p role="status" className="sr-only">
        {!ended && message?.text}
      </p>
      <CompletedTranslation segments={session.segments} />
    </div>
  )
}

/** The open menu, and whether the window still has to be large enough for one. */
function useCaptionPanel() {
  const [panel, setPanel] = useState<CaptionPanel>()
  const [needsRoom, setNeedsRoom] = useState(false)
  if (panel && !needsRoom) setNeedsRoom(true)

  useEffect(() => {
    if (panel) {
      const close = () => setPanel(undefined)
      window.addEventListener('blur', close)
      return () => window.removeEventListener('blur', close)
    }
    const timer = setTimeout(() => setNeedsRoom(false), PANEL_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [panel])

  return { panel, setPanel, needsRoom }
}

/** Hands the focus back to the button that opened something, or to the captions if that is gone. */
function useOpener(captions: RefObject<HTMLElement | null>) {
  const opener = useRef<Element>(null)
  return {
    remember: () => {
      opener.current = document.activeElement
    },
    focus: () => {
      if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus()
      else captions.current?.focus()
    }
  }
}

function useTranscriptPanel(captions: RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(false)
  const opener = useOpener(captions)
  return {
    open,
    toggle: () => {
      if (open) opener.focus()
      else opener.remember()
      setOpen(!open)
    }
  }
}

/** The speaker whose name is being typed. Their label may have gone by the time it is done. */
function useSpeakerNaming(captions: RefObject<HTMLElement | null>) {
  const [speaker, setSpeaker] = useState<CaptionSpeaker>()
  const opener = useOpener(captions)
  return {
    speaker,
    open: (named: CaptionSpeaker) => {
      opener.remember()
      setSpeaker(named)
    },
    close: () => {
      opener.focus()
      setSpeaker(undefined)
    }
  }
}

/** Why the last command was refused, for as long as it takes to read. */
function useRefusal() {
  const [refusal, setRefusal] = useState<InterpretationErrorReason>()
  useEffect(() => {
    if (!refusal) return
    const timer = setTimeout(() => setRefusal(undefined), REFUSAL_MS)
    return () => clearTimeout(timer)
  }, [refusal])
  return [refusal, setRefusal] as const
}

/** Reads each translation out once, when it is complete. The captions themselves change too often for that. */
const CompletedTranslation: FC<{ segments: readonly CaptionSegment[] }> = ({ segments }) => {
  const translation = segments.findLast(({ final }) => final)?.translation
  return (
    <p className="sr-only" aria-live="polite" lang={translation?.lang}>
      {translation?.settled}
    </p>
  )
}

export default CaptionWindow
