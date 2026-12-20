import { and, eq, isNull } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { type AgentSessionPurpose, agentSessionTable } from '@data/db/schemas/agentSession'
import { personalAssistantTable } from '@data/db/schemas/personalAssistant'
import { t } from '@main/i18n'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import definition from '../../../../resources/builtin-agents/personal-assistant/agent.json'
import { agentService } from './AgentService'
import { agentSessionService } from './AgentSessionService'
import { buildBuiltinAgentEnsureInput, parseBuiltinAgentDefaults } from './builtinAgentDefaults'

class PersonalAssistantService {
  ensureGlobal(): { agentId: string; mainSessionId: string } {
    const role = BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT
    const ensureInput = buildBuiltinAgentEnsureInput(
      role,
      parseBuiltinAgentDefaults(role, { ...definition, name: t('agent.builtin.personal_assistant.name') })
    )
    const repairMessage = t('agent.builtin.personal_assistant.binding_invalid')
    const result = application.get('DbService').withWriteTx((tx) => {
      const existing = tx
        .select({
          binding: personalAssistantTable,
          agent: {
            type: agentTable.type,
            configuration: agentTable.configuration,
            deletedAt: agentTable.deletedAt
          },
          session: {
            agentId: agentSessionTable.agentId,
            type: agentSessionTable.type,
            purpose: agentSessionTable.purpose,
            ownerSessionId: agentSessionTable.ownerSessionId,
            deletedAt: agentSessionTable.deletedAt
          }
        })
        .from(personalAssistantTable)
        .leftJoin(agentTable, eq(agentTable.id, personalAssistantTable.agentId))
        .leftJoin(agentSessionTable, eq(agentSessionTable.id, personalAssistantTable.mainSessionId))
        .where(eq(personalAssistantTable.scope, 'global'))
        .get()

      if (existing) {
        const { agentId, mainSessionId } = existing.binding
        const { agent, session } = existing
        if (
          !agentId ||
          !mainSessionId ||
          agent?.type !== 'pi-durable' ||
          agent.configuration?.builtin_role !== role ||
          agent.deletedAt !== null ||
          session?.agentId !== agentId ||
          session.type !== 'conversation' ||
          session.purpose !== 'coordinator' ||
          session.ownerSessionId !== null ||
          session.deletedAt !== null
        ) {
          throw DataApiErrorFactory.conflict(repairMessage, 'Personal Assistant')
        }
        return { binding: { agentId, mainSessionId } }
      }

      const { agent } = agentService.ensureBuiltinAgentTx(tx, ensureInput, { createScopedIdentity: true })
      const mainSessionId = uuidv4()
      agentSessionService.createTx(
        tx,
        mainSessionId,
        { agentId: agent.id, name: '', workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM } },
        { type: 'conversation', purpose: 'coordinator' }
      )
      const binding = { agentId: agent.id, mainSessionId }
      tx.insert(personalAssistantTable)
        .values({ scope: 'global', ...binding })
        .run()
      return { binding, agent }
    })

    if (result.agent) {
      agentService.emitAgentCreated(result.agent)
      agentSessionService.notifyReadModelChange([result.binding.mainSessionId], 'membership')
    }
    return result.binding
  }

  getPurpose(sessionId: string): AgentSessionPurpose {
    const session = application
      .get('DbService')
      .getDb()
      .select({ purpose: agentSessionTable.purpose })
      .from(agentSessionTable)
      .where(and(eq(agentSessionTable.id, sessionId), isNull(agentSessionTable.deletedAt)))
      .get()
    if (!session) throw DataApiErrorFactory.notFound('Session', sessionId)
    return session.purpose
  }
}

export const personalAssistantService = new PersonalAssistantService()
