import type { CherryMessagePart } from '@shared/data/types/message'
import { hasClearContextPart } from '@shared/data/types/uiParts'
import { applyMaxMessagesWindow, isValidCompressionWindow, normalizeMaxMessages } from '@shared/utils/contextSettings'

export interface ContextWindowPathRow {
  id: string
  role: string
  data: { parts?: readonly CherryMessagePart[] }
}

type BoundaryPlacement = { kind: 'before'; messageId: string } | { kind: 'after-last' }
export type ContextWindowBoundary = BoundaryPlacement & { precedingMessageId?: string }

const NEXT_TURN: ContextWindowPathRow = { id: '', role: 'user', data: {} }

/**
 * Where the next submit's `maxMessages` window starts on the active path, or null when it drops nothing.
 * Mirrors main's history build: rows after the latest clear-context marker plus the new user row, windowed
 * by the same `applyMaxMessagesWindow`. At the page edge, check the preceding row for a context reset.
 */
export function findContextWindowBoundary(
  path: readonly ContextWindowPathRow[],
  maxMessages: number | null,
  options: {
    nextTurnFillsActiveNode: boolean
    precedingMessageId?: string
    compressWindow?: number | null
    /** The stored limit before normalization: main validates this value, not the floored one. */
    rawMaxMessages?: number | null
  }
): ContextWindowBoundary | null {
  const limit = normalizeMaxMessages(maxMessages)
  if (limit === null) return null
  // With an active compression window the rounds above the count window are summarised, not dropped, so the
  // "not sent to the model" divider would mislabel them. Keep it off until Home can show that split.
  // `isValidCompressionWindow` treats a missing window as valid, so test for an actual window first.
  const compressWindowTotal = options.compressWindow ?? null
  // Main validates the stored limit as stored, so a fractional value rejects the window even though the
  // count window itself uses the floored limit. Checking only the normalized limit would suppress the
  // divider for a window main will not apply, leaving the dropped messages unmarked.
  if (compressWindowTotal != null && isValidCompressionWindow(options.rawMaxMessages ?? limit, compressWindowTotal))
    return null

  const lastClearIndex = path.findLastIndex((row) => hasClearContextPart(row.data.parts))
  const rows = path.slice(lastClearIndex + 1)
  // A reserved blank user leaf is filled in place by the next submit instead of gaining a child.
  const next = options.nextTurnFillsActiveNode ? rows : [...rows, NEXT_TURN]
  const start = next.length - applyMaxMessagesWindow(next, limit).length
  const precedingMessageId =
    start === 0 && lastClearIndex === -1 && next.length >= limit && rows[0]?.role === 'user'
      ? options.precedingMessageId
      : undefined
  if (start === 0 && !precedingMessageId) return null

  const placement: BoundaryPlacement =
    start === next.length - 1 ? { kind: 'after-last' } : { kind: 'before', messageId: next[start].id }
  return precedingMessageId ? { ...placement, precedingMessageId } : placement
}
