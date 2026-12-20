import { agentService } from '@data/services/AgentService'
import { agentSessionForkService } from '@data/services/AgentSessionForkService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { forkCheckpointReader } from '@main/ai/runtime/registry'

import { getEditFailure, inspectForkBoundary } from './historyActions'

export function readHistoryActions(
  sessionId: string,
  messageIds: readonly string[],
  knownSession?: { agentId?: string | null }
) {
  if (messageIds.length === 0) return new Map()
  const session = knownSession ?? agentSessionService.getById(sessionId)
  const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
  const reader = agent ? forkCheckpointReader(agent.type) : undefined
  const boundaries = agentSessionForkService.readHistoryBoundaries(sessionId, messageIds)
  const deletes = agentSessionMessageService.readDeleteFailures(
    sessionId,
    boundaries.map((row) => row.id)
  )
  return new Map(
    boundaries.map((row) => [
      row.id,
      {
        fork: inspectForkBoundary(reader, row).reason,
        edit: getEditFailure(reader, row.edit),
        delete: deletes.get(row.id) ?? null
      }
    ])
  )
}

/**
 * The reply a task run forks: the newest successful reply on the session's
 * active branch that carries a fork checkpoint of the Agent's runtime.
 */
export function findTaskRunForkPoint(
  sessionId: string,
  agentType: string
): { messageId: string } | { reason: 'runtime-unsupported' | 'no-forkable-reply' } {
  const reader = forkCheckpointReader(agentType)
  if (!reader?.isForkCheckpoint) return { reason: 'runtime-unsupported' }
  const reply = agentSessionForkService.findLatestHistoryBoundary(
    sessionId,
    (row) => inspectForkBoundary(reader, row).reason === null
  )
  return reply ? { messageId: reply.id } : { reason: 'no-forkable-reply' }
}
