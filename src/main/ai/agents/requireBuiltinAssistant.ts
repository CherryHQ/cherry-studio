import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

/** A session was requested from Cherry Assistant while no active one exists. */
export class BuiltinAssistantMissingError extends Error {
  constructor() {
    super('Cherry Assistant is not active')
    this.name = 'BuiltinAssistantMissingError'
  }
}

/** The ID of the active Cherry Assistant. Session commands never create or restore one. */
export function requireBuiltinAssistantIdTx(tx: DbOrTx): string {
  const assistant = agentService.findBuiltinAgentByRoleTx(tx, BUILTIN_AGENT_ROLE.ASSISTANT)
  if (!assistant) throw new BuiltinAssistantMissingError()
  return assistant.id
}
