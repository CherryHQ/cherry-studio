import { agentService } from '@data/services/AgentService'
import { agentSessionForkService } from '@data/services/AgentSessionForkService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { forkCheckpointReader } from '@main/ai/runtime/registry'

import { getEditFailure, inspectForkBoundary } from './historyActions'

export function readHistoryActions(sessionId: string, messageIds: readonly string[]) {
  const session = agentSessionService.getById(sessionId)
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
