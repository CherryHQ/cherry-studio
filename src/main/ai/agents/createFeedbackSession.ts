import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import { requireBuiltinAssistantIdTx } from './requireBuiltinAssistant'

/** Create a fresh system session for feedback, with Cherry Support when it is active and Cherry Assistant otherwise. */
export function createFeedbackSession(): AgentSessionEntity {
  const sessionId = uuidv4()
  application.get('DbService').withWriteTx((tx) => {
    const support = agentService.findBuiltinAgentByRoleTx(tx, BUILTIN_AGENT_ROLE.SUPPORT)
    agentSessionService.createTx(tx, sessionId, {
      agentId: support?.id ?? requireBuiltinAssistantIdTx(tx),
      name: '',
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    })
  })

  agentSessionService.notifyReadModelChange([sessionId], 'membership')
  return agentSessionService.getById(sessionId)
}
