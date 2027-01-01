import { useEffect, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { InterpretationGap, InterpretationSessionEvent, InterpretationSnapshot } from '@shared/ai/interpretation'

const logger = loggerService.withContext('InterpretationCaption')

/** A shorter gap costs a word or two, and a notice about it takes longer to read. */
const MIN_TOLD_GAP_MS = 1_000

/** The session as this window knows it. Moments are `performance.now()` values of this window. */
export interface CaptionSession extends InterpretationSnapshot {
  /** When `clock` was received. */
  readonly clockAt: number
  /** Since when voice detection has heard no speech. */
  readonly quietSince?: number
  /** The last gap that is long enough to tell. */
  readonly lastGap?: { readonly gap: InterpretationGap; readonly at: number }
}

const NOTHING_SAID = { segments: [], gaps: [], lastGap: undefined }

export const isToldGap = ({ fromMs, toMs }: InterpretationGap) => toMs - fromMs >= MIN_TOLD_GAP_MS

export function openCaptionSession(snapshot: InterpretationSnapshot, now: number): CaptionSession {
  const quiet = snapshot.listening !== undefined && snapshot.listening !== 'speech'
  const gap = snapshot.gaps.findLast(isToldGap)
  return {
    ...snapshot,
    clockAt: now,
    ...(quiet && { quietSince: now }),
    ...(gap && { lastGap: { gap, at: now - (snapshot.clock.elapsedMs - gap.toMs) } })
  }
}

/** Events that the snapshot already contains change nothing. */
export function applyCaptionEvent(
  session: CaptionSession,
  event: InterpretationSessionEvent,
  now: number
): CaptionSession {
  if (event.sequence <= session.sequence) return session
  const next = { ...session, sequence: event.sequence }
  switch (event.type) {
    case 'state': {
      const { state, clock } = event
      const listens = state.phase === 'running' || state.phase === 'reconnecting'
      return {
        ...next,
        state,
        clock,
        clockAt: now,
        listening: listens ? session.listening : undefined,
        quietSince: listens ? session.quietSince : undefined,
        ...(state.phase === 'starting' && NOTHING_SAID)
      }
    }
    case 'segment': {
      const index = session.segments.findIndex(({ id }) => id === event.segment.id)
      if (index === -1) return { ...next, segments: [...session.segments, event.segment] }
      if (event.segment.revision <= session.segments[index].revision) return next
      return { ...next, segments: session.segments.with(index, event.segment) }
    }
    case 'listening':
      return {
        ...next,
        listening: event.listening,
        quietSince: event.listening === 'speech' ? undefined : (session.quietSince ?? now)
      }
    case 'gap':
      return {
        ...next,
        gaps: [...session.gaps, event.gap],
        ...(isToldGap(event.gap) && { lastGap: { gap: event.gap, at: now } })
      }
    case 'cleared':
      return { ...next, ...NOTHING_SAID }
  }
}

/** Follows the current session, also when this window opens in the middle of it. */
export function useCaptionSession(): CaptionSession | undefined {
  const [session, setSession] = useState<CaptionSession>()
  /** Events that arrive before the snapshot does. */
  const early = useRef<InterpretationSessionEvent[] | undefined>([])

  useIpcOn('ai.interpretation.session_event', (event) => {
    if (early.current) early.current.push(event)
    else setSession((current) => current && applyCaptionEvent(current, event, performance.now()))
  })

  useEffect(() => {
    let cancelled = false
    ipcApi
      .request('ai.interpretation.session.get_snapshot')
      .then((snapshot) => {
        if (cancelled) return
        const now = performance.now()
        const events = early.current ?? []
        early.current = undefined
        setSession(
          events.reduce((current, event) => applyCaptionEvent(current, event, now), openCaptionSession(snapshot, now))
        )
      })
      .catch((error: unknown) => logger.error('Failed to read the interpretation session', error as Error))
    return () => {
      cancelled = true
    }
  }, [])

  return session
}
