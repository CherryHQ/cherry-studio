import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import { requireBuiltinAssistantIdTx } from './requireBuiltinAssistant'

/** Bind one enabled Skill to the active Cherry Assistant and create a fresh system session atomically. */
export function createBuiltinSkillSession(skillId: string): AgentSessionEntity {
  const sessionId = uuidv4()
  application.get('DbService').withWriteTx((tx) => {
    const skill = agentGlobalSkillService.getByIdTx(tx, skillId)
    if (!skill) throw DataApiErrorFactory.notFound('Skill', skillId)
    if (!skill.isGlobalEnabled) {
      throw DataApiErrorFactory.invalidOperation('create skill session', 'the skill is globally disabled')
    }

    const agentId = requireBuiltinAssistantIdTx(tx)
    agentGlobalSkillService.upsertJoinTx(tx, agentId, skillId, true)
    agentSessionService.createTx(tx, sessionId, {
      agentId,
      name: '',
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    })
  })

  agentGlobalSkillService.notifyAgentSkillChange(skillId)
  agentSessionService.notifyReadModelChange([sessionId], 'membership')
  return agentSessionService.getById(sessionId)
}
