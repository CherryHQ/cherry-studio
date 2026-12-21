/**
 * Payload of the `data-compaction-anchor` UI part — the timeline marker the
 * chat shows where a conversation was compacted.
 *
 * Shared by both compaction domains rather than duplicated: the agent-session
 * runtime (Claude Agent SDK `compaction-complete`) and the persistent-chat
 * paths (turn-start durable compaction and the mid-loop `prepareStep` hook).
 * They differ only in `phase`.
 *
 * `data-*` parts never reach the model — `convertToModelMessages` has no branch
 * for them, so they are dropped on the way to the provider (that is exactly why
 * `ensureNonEmptyAssistantContent` exists). The anchor is therefore free to
 * carry live UI state without perturbing the prompt bytes the provider caches.
 */

/** Where the compaction ran. */
export type CompactionPhase =
  /** Persistent chat, before the turn dispatches (writes `message.compaction_summary`). */
  | 'turn-start'
  /** Persistent chat, mid tool-loop (`prepareStep`); rewrites only that step's prompt. */
  | 'in-loop'
  /** Agent-session runtime compaction. */
  | 'agent-session'

export type CompactionTrigger = 'manual' | 'auto'

/** Text-summary capability of a harness. Individual compactions can omit the summary. */
export type CompactionSummaryCapability = 'available' | 'if-reported' | 'unavailable'

/**
 * Streamed twice under the SAME part id: once as `compacting` when the work
 * starts, then replaced by a terminal state when it finishes. AI SDK data parts
 * are keyed by id, so the second write updates the first in place and the UI can
 * move from a spinner to the settled anchor without a second element.
 *
 * - `done` carries metrics for a fold that replaced messages.
 * - `skipped` clears a no-op spinner without a timeline marker.
 * - `failed` warns that the request continues without the attempted fold.
 */
export interface CompactionAnchorData {
  status: 'compacting' | 'done' | 'skipped' | 'failed'
  reason?: 'rate-limited' | 'model-unavailable' | 'summary-failed'
  phase: CompactionPhase
  trigger?: CompactionTrigger
  startedAt?: string
  completedAt?: string
  summary?: string
  /** Prompt size before/after the fold, when the path can measure it. */
  preTokens?: number
  postTokens?: number
  durationMs?: number
  /** Messages folded behind the boundary (persistent-chat paths). */
  foldedCount?: number
}

// Provider messages can contain request bodies and credentials. Only expose fixed categories.
export function compactionFailureReason(error: unknown): NonNullable<CompactionAnchorData['reason']> {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/\b429\b|rate.limit/i.test(message)) return 'rate-limited'
  if (/\b404\b|model_not_found/i.test(message)) return 'model-unavailable'
  return 'summary-failed'
}

/**
 * How a compaction path reports progress to the UI. Supplied by the stream
 * manager (the only layer that can reach the turn's chunk sink) and invoked by
 * whichever path is compacting. A no-op when the caller has no live stream.
 */
export type CompactionSink = (anchorId: string, data: CompactionAnchorData) => void

/**
 * Id for ONE compaction's anchor chunks.
 *
 * AI SDK data parts are keyed by id, so the two writes of a single fold
 * (`compacting`, then `done`) must share an id — that is what makes the second
 * replace the first instead of stacking a spinner and a result.
 *
 * They must NOT share it across folds. A long turn compacts repeatedly (a 16k
 * window leaves only `trigger - keep` ≈ 0.5×window of working room, so a
 * tool-heavy turn folds every few steps), and a fixed id made every later fold
 * overwrite the previous one's anchor — the timeline showed a single marker
 * reflecting only the last fold. One id per fold, generated when it starts.
 */
export function compactionAnchorChunkId(): string {
  return `compaction-anchor:${crypto.randomUUID()}`
}
