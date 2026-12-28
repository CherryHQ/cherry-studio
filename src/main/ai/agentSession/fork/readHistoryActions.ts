import { agentService } from '@data/services/AgentService'
import { agentSessionForkService } from '@data/services/AgentSessionForkService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { isTaskRunForkReply } from '@data/services/agentSessionRunHistory'
import { agentSessionService } from '@data/services/AgentSessionService'

import { resolveEditAvailability, resolveForkAvailability } from '../historyModel'

export function readHistoryActions(
  sessionId: string,
  messageIds: readonly string[],
  knownSession?: { agentId?: string | null }
) {
  if (messageIds.length === 0) return new Map()
  const session = knownSession ?? agentSessionService.getById(sessionId)
  const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
  const boundaries = agentSessionForkService.readHistoryBoundaries(sessionId, messageIds)
  const deletes = agentSessionMessageService.readDeleteFailures(
    sessionId,
    boundaries.map((row) => row.id)
  )
  return new Map(
    boundaries.map((row) => [
      row.id,
      {
        fork: agent
          ? resolveForkAvailability(row).reason
          : row.role === 'user'
            ? 'not_turn_boundary'
            : 'unsupported_checkpoint',
        edit: resolveEditAvailability(row.edit),
        delete: deletes.get(row.id) ?? null
      }
    ])
  )
}

/** The newest successful assistant reply on the active branch that a task run may fork. */
export function findTaskRunForkPoint(sessionId: string): { messageId: string } | { reason: 'no-forkable-reply' } {
  const reply = agentSessionForkService.findLatestHistoryBoundary(sessionId, (row) => isTaskRunForkReply(row))
  return reply ? { messageId: reply.id } : { reason: 'no-forkable-reply' }
}
