import type { RunEditResolution, RunHistoryBoundary } from '@data/services/agentSessionRunHistory'
import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from '@main/ai/runtime/fork'
import type { AgentSessionRuntimeDriver } from '@main/ai/runtime/types'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'

type CheckpointReader = Pick<AgentSessionRuntimeDriver, 'type' | 'isForkCheckpoint'>
type HistoryBoundary = Omit<RunHistoryBoundary, 'id'> & { id?: string; edit?: RunEditResolution }

export function resolveForkBoundary(
  driver: AgentSessionRuntimeDriver | undefined,
  boundary: HistoryBoundary
):
  | { reason: null; anchor: RuntimeForkAnchor; fork: NonNullable<AgentSessionRuntimeDriver['fork']> }
  | { reason: NonNullable<AgentSessionHistoryActions['fork']> } {
  if (!driver) return { reason: 'unsupported_checkpoint' }
  if (!driver.fork || !driver.isForkCheckpoint) return { reason: 'runtime_unsupported' }
  const result = inspectForkBoundary(
    { type: driver.type, isForkCheckpoint: driver.isForkCheckpoint.bind(driver) },
    boundary
  )
  return result.reason === null ? { ...result, fork: driver.fork.bind(driver) } : result
}

export function inspectForkBoundary(
  driver: CheckpointReader | undefined,
  boundary: HistoryBoundary
): { reason: null; anchor: RuntimeForkAnchor } | { reason: NonNullable<AgentSessionHistoryActions['fork']> } {
  if (!driver) return { reason: 'unsupported_checkpoint' }
  if (!driver.isForkCheckpoint) return { reason: 'runtime_unsupported' }
  if (boundary.role !== 'assistant' || boundary.status !== 'success') return { reason: 'not_turn_boundary' }
  if (boundary.anchor == null) return { reason: 'legacy_history' }
  const anchor = RuntimeForkAnchorSchema.safeParse(boundary.anchor)
  if (
    !anchor.success ||
    anchor.data.checkpoint.runtime !== driver.type ||
    !driver.isForkCheckpoint(anchor.data.checkpoint)
  )
    return { reason: 'unsupported_checkpoint' }
  return { reason: null, anchor: anchor.data }
}

/**
 * Whether the message menu may offer Fork at this boundary. Any settled assistant
 * message and any ready user input can fork: a valid native checkpoint uses the
 * runtime fork, otherwise the child session rebuilds its model context from product
 * history on first submission.
 */
export function inspectForkAvailability(
  boundary: HistoryBoundary
): { reason: null } | { reason: NonNullable<AgentSessionHistoryActions['fork']> } {
  if (boundary.role === 'user') {
    return boundary.edit?.kind === 'ready' && boundary.edit.boundary !== null
      ? { reason: null }
      : { reason: 'not_turn_boundary' }
  }
  if (boundary.role !== 'assistant' || boundary.status === 'pending') return { reason: 'not_turn_boundary' }
  return { reason: null }
}

/** Any ready user input is editable; native checkpoints are preferred, not required. */
export function getEditFailure(edit: RunEditResolution): AgentSessionHistoryActions['edit'] {
  return edit.kind === 'ready' && edit.boundary !== null ? null : 'invalid_target'
}
