import type {
  InterpretationGap,
  InterpretationListeningState,
  InterpretationPauseReason,
  InterpretationSoundSource
} from '@shared/ai/interpretation'

import type { CaptionSession } from './captionSession'

/** People pause to think; only a longer silence is worth a word. */
const QUIET_MS = 10_000
const GAP_NOTICE_MS = 6_000

/** One line beside the captions about what the session is doing. */
export type CaptionNotice =
  | { readonly type: 'starting' | 'switching' | 'reconnecting' | 'stopping' | 'listening' }
  | { readonly type: 'quiet'; readonly heard: Exclude<InterpretationListeningState, 'speech'> }
  | { readonly type: 'paused'; readonly reason: InterpretationPauseReason }
  | { readonly type: 'gap'; readonly gap: InterpretationGap }
  | { readonly type: 'lost'; readonly source: InterpretationSoundSource }

/**
 * `now` may lag behind the session: nothing that needs time to pass has then passed. `lost` stays on the screen until
 * the source is back, because the captions alone would look complete.
 */
export function captionNotice(
  { state, segments, listening, quietSince, lastGap }: CaptionSession,
  now: number,
  lost?: InterpretationSoundSource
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
      if (lastGap && now < lastGap.at + GAP_NOTICE_MS) {
        return { notice: { type: 'gap', gap: lastGap.gap }, changesAt: lastGap.at + GAP_NOTICE_MS }
      }
      const quietAt = quietSince === undefined ? undefined : quietSince + QUIET_MS
      if (quietAt !== undefined && now >= quietAt && listening && listening !== 'speech') {
        return { notice: { type: 'quiet', heard: listening } }
      }
      return { ...(!segments.length && { notice: { type: 'listening' } }), changesAt: quietAt }
    }
    default:
      return {}
  }
}
