import { type FC, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { CaptionSegment, InterpretationSessionState } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import { CaptionEndCard } from './CaptionEndCard'
import { refusalReason } from './captionErrors'
import { CaptionFlow } from './CaptionFlow'
import { CaptionNoticeBar, useCaptionMessage } from './CaptionNoticeBar'
import { type CaptionSession, useCaptionSession } from './captionSession'
import { hasText } from './captionStage'
import { captionMetrics, captionStyle } from './captionStyle'
import { type CaptionPanel, CaptionToolbar } from './CaptionToolbar'
import { useLostSource } from './microphone/useLostSource'
import { useCaptionLook } from './useCaptionLook'
import { useCaptionPlacement } from './useCaptionPlacement'
import { useToolbarVisible } from './useToolbarVisible'
import { useWindowMove } from './useWindowMove'

const logger = loggerService.withContext('InterpretationCaption')

const STRIP_HEIGHT = 48
/** Room for the largest menu, beyond the strip. */
const PANEL_ROOM = 344
/** A closing menu still fades. */
const PANEL_CLOSE_MS = 200
const CARD_WIDTH = 460
const REFUSAL_MS = 6_000

type ActiveState = Exclude<InterpretationSessionState, { phase: 'idle' }>

const CaptionWindow: FC = () => {
  const session = useCaptionSession()
  if (!session || session.state.phase === 'idle') return null
  return <CaptionWindowContent key={session.state.sessionId} session={session} state={session.state} />
}

const CaptionWindowContent: FC<{ session: CaptionSession; state: ActiveState }> = ({ session, state }) => {
  const { t } = useTranslation()
  const { sessionId } = state
  const ended = state.phase === 'stopped' || state.phase === 'failed'
  const content = useRef<HTMLDivElement>(null)
  const { panel, setPanel, needsRoom } = useCaptionPanel()
  const placement = useCaptionPlacement(
    content,
    ended ? { width: CARD_WIDTH, stripHeight: 0 } : { stripHeight: STRIP_HEIGHT + (needsRoom ? PANEL_ROOM : 0) }
  )
  const controls = useCaptionLook()
  const { look } = controls
  const style = useMemo(() => captionStyle(look), [look])
  const metrics = useMemo(() => captionMetrics(look, placement?.maxCaptionHeight), [look, placement?.maxCaptionHeight])
  const toolbar = useToolbarVisible()
  const move = useWindowMove()
  const [refusal, setRefusal] = useRefusal()
  const hasCaptions = session.segments.some((segment) => hasText(segment, metrics))
  const message = useCaptionMessage(session, hasCaptions, refusal, useLostSource())

  // The focused button went away with the toolbar.
  useEffect(() => {
    if (ended && document.hasFocus() && document.activeElement === document.body) content.current?.focus()
  }, [ended])

  const ignore = (error: unknown) => logger.warn('The session changed before a command reached it', error as Error)
  const refuse = (error: unknown) => setRefusal(refusalReason(error))

  const strip =
    toolbar.visible || panel || state.phase === 'paused' ? (
      <CaptionToolbar
        session={session}
        state={state}
        message={message}
        look={controls}
        openPanel={placement && placement.stripHeight > STRIP_HEIGHT ? panel : undefined}
        onPanelChange={setPanel}
        panelSide={placement?.stripSide === 'below' ? 'bottom' : 'top'}
        onPause={() => void ipcApi.request('ai.interpretation.session.pause', { sessionId }).catch(ignore)}
        onResume={() => void ipcApi.request('ai.interpretation.session.resume', { sessionId }).catch(ignore)}
        onStop={() => void ipcApi.request('ai.interpretation.session.stop', { sessionId }).catch(ignore)}
        onDirections={(directions) => {
          setRefusal(undefined)
          void ipcApi
            .request('ai.interpretation.session.set_directions', { sessionId, directions: [...directions] })
            .catch(refuse)
        }}
      />
    ) : (
      message && <CaptionNoticeBar message={message} />
    )

  return (
    <div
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
            onRestart={() => {
              setRefusal(undefined)
              const input = { engineId: state.engine.id, directions: [...state.directions] }
              void ipcApi.request('ai.interpretation.session.start', input).catch(refuse)
            }}
            onOpenPermission={(missing) =>
              void ipcApi
                .request(
                  missing === 'microphone_permission'
                    ? 'ai.interpretation.microphone.open_settings'
                    : 'ai.interpretation.system_sound.open_settings'
                )
                .catch(ignore)
            }
            onClose={() => void ipcApi.request('window.close')}
          />
        ) : (
          <div
            className="rounded-xl"
            style={{ background: style.background, padding: `${metrics.paddingY}px ${metrics.paddingX}px` }}>
            <CaptionFlow segments={session.segments} style={style} metrics={metrics} />
          </div>
        )}
      </div>
      {!ended && (
        <div className="flex shrink-0 items-center justify-center px-2" style={{ height: STRIP_HEIGHT }}>
          {strip}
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
