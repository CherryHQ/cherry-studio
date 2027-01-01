import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

import { requireBuiltinAssistantIdTx } from './requireBuiltinAssistant'

/** Create a fresh session with the active Cherry Assistant in `workspace`. */
export function createBuiltinAssistantSession(
  workspace: AgentSessionWorkspaceSource = { type: AGENT_WORKSPACE_TYPE.SYSTEM }
): AgentSessionEntity {
  const sessionId = uuidv4()
  application.get('DbService').withWriteTx((tx) =>
    agentSessionService.createTx(tx, sessionId, {
      agentId: requireBuiltinAssistantIdTx(tx),
      name: '',
      workspace
    })
  )

  agentSessionService.notifyReadModelChange([sessionId], 'membership')
  return agentSessionService.getById(sessionId)
}
