import { type FC, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { CaptionSegment, InterpretationSessionState } from '@shared/ai/interpretation'
import { interpretationErrorCodes, type InterpretationErrorReason } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { CaptionEndCard } from './CaptionEndCard'
import { CaptionFlow } from './CaptionFlow'
import { CaptionNoticeBar } from './CaptionNoticeBar'
import { type CaptionSession, useCaptionSession } from './captionSession'
import { captionMetrics, DEFAULT_CAPTION_STYLE } from './captionStyle'
import { useCaptionPlacement } from './useCaptionPlacement'
import { useWindowMove } from './useWindowMove'

const logger = loggerService.withContext('InterpretationCaption')

const STRIP_HEIGHT = 44
const CARD_WIDTH = 460

type ActiveState = Exclude<InterpretationSessionState, { phase: 'idle' }>

const CaptionWindow: FC = () => {
  const session = useCaptionSession()
  if (!session || session.state.phase === 'idle') return null
  return <CaptionWindowContent session={session} state={session.state} />
}

const CaptionWindowContent: FC<{ session: CaptionSession; state: ActiveState }> = ({ session, state }) => {
  const { t } = useTranslation()
  const ended = state.phase === 'stopped' || state.phase === 'failed'
  const content = useRef<HTMLDivElement>(null)
  const placement = useCaptionPlacement(
    content,
    ended ? { width: CARD_WIDTH, stripHeight: 0 } : { stripHeight: STRIP_HEIGHT }
  )
  const style = DEFAULT_CAPTION_STYLE
  const metrics = useMemo(() => captionMetrics(style, placement?.maxCaptionHeight), [style, placement])
  const move = useWindowMove()
  const [refusal, setRefusal] = useState<{ sessionId: string; reason: InterpretationErrorReason }>()
  const { sessionId } = state

  const resume = () => {
    ipcApi
      .request('ai.interpretation.session.resume', { sessionId })
      // Its state changed in the meantime, and this window is about to hear of that.
      .catch((error: unknown) => logger.warn('Failed to resume the session', error as Error))
  }
  const restart = () => {
    setRefusal(undefined)
    ipcApi
      .request('ai.interpretation.session.start', { engineId: state.engine.id, directions: [...state.directions] })
      .catch((error: unknown) => setRefusal({ sessionId, reason: reasonOf(error) }))
  }
  const refused = refusal?.sessionId === sessionId ? refusal.reason : undefined

  return (
    <div
      className={cn(
        'flex h-screen w-screen justify-end',
        placement?.stripSide === 'below' ? 'flex-col-reverse' : 'flex-col',
        // Until the main process has made room, the window has the wrong size.
        !placement && 'invisible'
      )}>
      {!ended && (
        <div className="flex shrink-0 items-center justify-center px-2" style={{ height: STRIP_HEIGHT }}>
          <CaptionNoticeBar session={session} onResume={resume} />
        </div>
      )}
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
            problem={refused ?? (state.phase === 'failed' ? state.reason : undefined)}
            onRestart={restart}
            onClose={() => void ipcApi.request('window.close')}
          />
        ) : (
          <div
            className="rounded-xl"
            style={{ background: style.background, padding: `${metrics.paddingY}px ${metrics.paddingX}px` }}>
            <CaptionFlow key={sessionId} segments={session.segments} style={style} metrics={metrics} />
          </div>
        )}
      </div>
      <CompletedTranslation segments={session.segments} />
    </div>
  )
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

function reasonOf(error: unknown): InterpretationErrorReason {
  const reasons = Object.keys(interpretationErrorCodes) as InterpretationErrorReason[]
  const code = error instanceof IpcError ? error.code : undefined
  return reasons.find((reason) => interpretationErrorCodes[reason] === code) ?? 'engine_failed'
}

export default CaptionWindow
