import type { CaptionSession } from '@renderer/components/interpretation/captionSession'
import type {
  InterpretationGap,
  InterpretationListeningState,
  InterpretationPauseReason,
  InterpretationSoundSource,
  SpokenReading
} from '@shared/ai/interpretation'

/** People pause to think; only a longer silence is worth a word. */
const QUIET_MS = 10_000
/** In session time, so a pause does not use it up and a window that opens later knows what is left. */
const GAP_NOTICE_MS = 6_000

/** One line beside the captions about what the session is doing. */
export type CaptionNotice =
  | { readonly type: 'starting' | 'switching' | 'reconnecting' | 'stopping' | 'listening' | 'reading' }
  | { readonly type: 'quiet'; readonly heard: Exclude<InterpretationListeningState, 'speech'> }
  | { readonly type: 'paused'; readonly reason: InterpretationPauseReason }
  | { readonly type: 'gap'; readonly gap: InterpretationGap }
  | { readonly type: 'lost'; readonly source: InterpretationSoundSource }

/**
 * `now` may lag behind the session: nothing that needs time to pass has then passed. `lost` stays on the screen until
 * the source is back, because the captions alone would look complete.
 */
export function captionNotice(
  { state, clock, clockAt, listening, quietSince, lastGap }: CaptionSession,
  hasCaptions: boolean,
  now: number,
  lost?: InterpretationSoundSource,
  reading?: SpokenReading
): { readonly notice?: CaptionNotice; readonly changesAt?: number } {
  switch (state.phase) {
    case 'starting':
    case 'switching':
    case 'reconnecting':
    case 'stopping':
      return { notice: { type: state.phase } }
    case 'paused':
      return { notice: { type: 'paused', reason: state.reason } }
    case 'running': {
      if (lost) return { notice: { type: 'lost', source: lost } }
      if (lastGap) {
        const toldAt = clockAt + lastGap.atMs + GAP_NOTICE_MS - clock.elapsedMs
        if (now < toldAt) return { notice: { type: 'gap', gap: lastGap.gap }, changesAt: toldAt }
      }
      // The microphone is silent on purpose, so what was heard of it says nothing now.
      if (reading?.microphoneSilent && reading.sessionId === state.sessionId) {
        const heardAgainAt = reading.toMs === undefined ? undefined : clockAt + reading.toMs - clock.elapsedMs
        if (heardAgainAt === undefined || now < heardAgainAt) {
          return { notice: { type: 'reading' }, changesAt: heardAgainAt }
        }
      }
      const quietAt = quietSince === undefined ? undefined : quietSince + QUIET_MS
      if (quietAt !== undefined && now >= quietAt && listening && listening !== 'speech') {
        return { notice: { type: 'quiet', heard: listening } }
      }
      return { ...(!hasCaptions && { notice: { type: 'listening' } }), changesAt: quietAt }
    }
    default:
      return {}
  }
}
