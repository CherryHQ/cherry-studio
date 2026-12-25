import { agentService } from '@data/services/AgentService'
import { buildBuiltinAgentEnsureInput } from '@data/services/builtinAgentDefaults'
import type { BuiltinAgentRole } from '@shared/ai/builtinAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import { loadBuiltinAgentDefaults } from './builtin/builtinAgentDefinition'

export function loadBuiltinAgentEnsureInput(
  builtinRole: BuiltinAgentRole
): Parameters<typeof agentService.ensureBuiltinAgent>[0] {
  return buildBuiltinAgentEnsureInput(builtinRole, loadBuiltinAgentDefaults(builtinRole))
}

export function ensureBuiltinAgent(builtinRole: BuiltinAgentRole): AgentEntity {
  return agentService.ensureBuiltinAgent(loadBuiltinAgentEnsureInput(builtinRole))
}
