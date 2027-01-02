import type { Model } from '@shared/data/types/model'

import { resolveAgentContextWindow } from '../agentContextWindow'

const DEFAULT_RESERVE_TOKENS = 16_384
const DEFAULT_KEEP_RECENT_TOKENS = 20_000
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192

/**
 * Size Pi's compaction budgets from the selected model so a small window still
 * leaves room for output and for estimator error in the retained tail.
 *
 * The reserve keeps Cherry's own ceiling so a normal first tool exchange still
 * fits the blocking threshold; only the retained tail is sized from the model.
 *
 * The retained tail shrinks below the 20,000-token default only as far as the
 * window's room requires: everything outside the tail is summary input, so a
 * smaller tail raises the /compact request size, and a session switched to a
 * smaller model with more saved history than the new window would otherwise
 * overflow the summarize call and keep its oversized history.
 */
export function resolvePiCompactionSettings(model: Model): { reserveTokens: number; keepRecentTokens: number } {
  // Pi rejects fractional budgets, and model metadata only has to be numeric: derive integers.
  const window = Math.max(0, Math.floor(resolveAgentContextWindow(model)))
  const maxOutput = Math.max(0, Math.floor(model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS))
  // Pi blocks compaction at `window - reserveTokens`, so the reserve decides how much of the conversation a
  // normal turn can use. Cherry's own constant is the ceiling: a 32K slot with a ~20K prompt plus an 8,460-token
  // tool result reaches 28,492 tokens, which a 4,096 reserve still fits and a 16,384 floor did not, so the floor
  // must not eat the room main already protected. Larger windows keep the same ceiling; the retained tail is
  // what this helper actually sizes from the model.
  const reserveTokens = Math.min(DEFAULT_RESERVE_TOKENS, Math.floor(window / 8))
  const keepRecentTokens = Math.min(
    DEFAULT_KEEP_RECENT_TOKENS,
    Math.max(Math.floor(window / 4), window - reserveTokens - maxOutput)
  )
  return { reserveTokens, keepRecentTokens }
}
