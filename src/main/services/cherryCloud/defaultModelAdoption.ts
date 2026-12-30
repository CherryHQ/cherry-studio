import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { assistantDataService } from '@data/services/AssistantService'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID, isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

const DEFAULT_MODEL_KEYS = {
  chat: 'chat.default_model_id',
  quickAssistant: 'feature.quick_assistant.model_id',
  translate: 'feature.translate.model_id'
} as const

/**
 * Moves defaults still on a Cherry-provided model to the Cloud catalog default the main window adopts after a
 * sign-in, and fills unset chat and translate defaults. An unset quick assistant model already follows the chat
 * default, so it stays unset; Translate has no such fallback. Assistants and built-in Agents carry their own
 * model, so those the user never moved off the shipped default follow; an Agent only follows to a model that
 * offers Agent use and has quota left. Resolves whether anything changed.
 */
export async function adoptCloudDefaultModel(defaultModelId: UniqueModelId): Promise<boolean> {
  const preferences = application.get('PreferenceService')
  const updates: Record<string, UniqueModelId> = {}
  for (const [alias, key] of Object.entries(DEFAULT_MODEL_KEYS)) {
    const value = preferences.get(key)
    const eligible =
      value === null
        ? alias !== 'quickAssistant'
        : value !== defaultModelId &&
          isUniqueModelId(value) &&
          isManagedCherryProviderId(parseUniqueModelId(value).providerId)
    if (eligible) updates[key] = defaultModelId
  }
  const defaultsChanged = Object.keys(updates).length > 0
  // The reads above and setMultiple's cache update run in one synchronous turn, so a user choice saved
  // through IPC lands either before the check or after the write, never in between.
  if (defaultsChanged) await preferences.setMultiple(updates)
  return adoptForAssistantsAndAgents(defaultModelId) || defaultsChanged
}

function adoptForAssistantsAndAgents(modelId: UniqueModelId): boolean {
  const { models } = application.get('CherryCloudService').getAccountReceipt()
  if (models.freshness === 'unknown') return false
  const { availableModelIds, defaultModelId, quotaExhaustedModelIds } = models.value
  // Auto also replaces the free default that an earlier sign-in assigned.
  const replaceable = new Set<string>([CHERRYAI_DEFAULT_UNIQUE_MODEL_ID, ...(defaultModelId ? [defaultModelId] : [])])
  replaceable.delete(modelId)

  const assistantIds = assistantDataService.moveActiveToModel([...replaceable], modelId)

  // An Agent cannot send on a model without quota, and onboarding picks one that has some.
  if (!availableModelIds.agent.includes(modelId) || quotaExhaustedModelIds.includes(modelId)) {
    return assistantIds.length > 0
  }
  const agents = agentService
    .listAgents()
    .agents.filter(
      (agent) =>
        isProtectedBuiltinAgentRole(agent.configuration?.builtin_role) && (!agent.model || replaceable.has(agent.model))
    )
  for (const agent of agents) agentService.updateAgent(agent.id, { model: modelId })
  return assistantIds.length + agents.length > 0
}
