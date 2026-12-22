import { MIN_INPUT_ROOM_RATIO } from '../../constants'
import { resolveInputRoom } from '../../contextBuild/resolveInputRoom'

/** Pi estimates tokens as chars / 4; reserve this share of the window against that estimate's error. */
const ESTIMATE_MARGIN_RATIO = 0.1
/** Summary input stays under the input room, leaving headroom for the summarizer prompt and framing. */
const SUMMARY_INPUT_RATIO = 0.8

export function resolvePiCompactionSettings(contextWindow: number, maxOutputTokens: number) {
  const window = Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : 1
  const output = Number.isFinite(maxOutputTokens) ? Math.max(0, Math.floor(maxOutputTokens)) : 0
  const keepRecentTokens = Math.min(Math.floor(window * MIN_INPUT_ROOM_RATIO), 20_000)
  const reserveTokens = Math.min(
    output + Math.ceil(window * ESTIMATE_MARGIN_RATIO),
    Math.floor(window * (1 - MIN_INPUT_ROOM_RATIO)),
    Math.max(1, window - keepRecentTokens - 1)
  )
  return {
    reserveTokens: Math.max(0, Math.floor(reserveTokens)),
    keepRecentTokens: Math.max(0, Math.floor(keepRecentTokens))
  }
}
export function resolvePiSummaryInputBudget(contextWindow: number, maxOutputTokens: number): number {
  return Math.floor(resolveInputRoom(contextWindow, maxOutputTokens) * SUMMARY_INPUT_RATIO)
}
