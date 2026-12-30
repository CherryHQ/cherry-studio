import {
  isSettledAssistantReply,
  isWithdrawnUserInput,
  type RunEditResolution,
  type RunHistoryBoundary
} from '@data/services/agentSessionRunHistory'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'

export type HistoryBoundary = Omit<RunHistoryBoundary, 'id'> & { id?: string; edit?: RunEditResolution }

/**
 * Single product decision for Fork at a message boundary. Native checkpoints are selected later by the fork
 * operation; every settled boundary can fork through rebuild.
 */
export function resolveForkAvailability(
  boundary: HistoryBoundary
): { reason: null } | { reason: NonNullable<AgentSessionHistoryActions['fork']> } {
  if (boundary.guideLine) return { reason: 'not_turn_boundary' }
  if (boundary.role === 'user') {
    return boundary.edit?.kind === 'ready' && boundary.edit.boundary !== null
      ? { reason: null }
      : { reason: 'not_turn_boundary' }
  }
  if (boundary.role !== 'assistant' || !isSettledAssistantReply(boundary)) return { reason: 'not_turn_boundary' }
  return { reason: null }
}

export function resolveEditAvailability(edit: RunEditResolution): AgentSessionHistoryActions['edit'] {
  return edit.kind === 'ready' && edit.boundary !== null ? null : 'invalid_target'
}

/** Row-level boundary eligibility shared by the fork operation before native checkout. */
export function isForkableMessageRow(row: { role: string; status: string; delivery?: unknown }): boolean {
  if (row.role === 'assistant') return isSettledAssistantReply(row)
  if (row.role !== 'user' || row.delivery || isWithdrawnUserInput(row)) return false
  return true
}
