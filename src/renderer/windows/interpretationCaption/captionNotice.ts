import type { CaptionSession } from '@renderer/components/interpretation/captionSession'
import type {
  InterpretationGap,
  InterpretationListeningState,
  InterpretationPauseReason
} from '@shared/ai/interpretation'

/** People pause to think; only a longer silence is worth a word. */
const QUIET_MS = 10_000
const GAP_NOTICE_MS = 6_000

/** One line beside the captions about what the session is doing. */
export type CaptionNotice =
  | { readonly type: 'starting' | 'switching' | 'reconnecting' | 'stopping' | 'listening' }
  | { readonly type: 'quiet'; readonly heard: Exclude<InterpretationListeningState, 'speech'> }
  | { readonly type: 'paused'; readonly reason: InterpretationPauseReason }
  | { readonly type: 'gap'; readonly gap: InterpretationGap }

/** `now` may lag behind the session: nothing that needs time to pass has then passed. */
export function captionNotice(
  { state, listening, quietSince, lastGap }: CaptionSession,
  hasCaptions: boolean,
  now: number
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
      if (lastGap && now < lastGap.at + GAP_NOTICE_MS) {
        return { notice: { type: 'gap', gap: lastGap.gap }, changesAt: lastGap.at + GAP_NOTICE_MS }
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
