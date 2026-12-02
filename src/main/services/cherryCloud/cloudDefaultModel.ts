import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { assistantDataService } from '@data/services/AssistantService'
import { loggerService } from '@logger'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID } from '@shared/data/presets/cherryai'
import { parseUniqueModelId } from '@shared/data/types/model'
import type { CherryCloudModelSyncResult } from '@shared/ipc/schemas/cherryCloud'

const logger = loggerService.withContext('CherryCloudDefaultModel')

const isSeededModel = (modelId: string | null | undefined) => !modelId || modelId === CHERRYAI_DEFAULT_UNIQUE_MODEL_ID

/**
 * Moves the seeded model defaults (empty or the managed CherryAI model) onto the gateway catalog's default Cloud
 * model, once per install. Models the user picked are never replaced; the seeded assistant and built-in agents
 * follow the onboarding rule.
 * @param defaultModelIds Model IDs the gateway catalog marks `is_default`; only one the account can use with quota left counts.
 */
export async function adoptCloudDefaultModel(
  models: CherryCloudModelSyncResult,
  defaultModelIds: ReadonlySet<string>
): Promise<void> {
  const modelId = models.entitledModelIds.find(
    (id) => defaultModelIds.has(parseUniqueModelId(id).modelId) && !models.quotaExhaustedModelIds.includes(id)
  )
  const forChat = !!modelId && models.availableModelIds.general.includes(modelId)
  const forAgents = !!modelId && models.availableModelIds.agent.includes(modelId)
  const cache = application.get('CacheService')
  if (!modelId || !(forChat || forAgents) || cache.getPersist('cherry_cloud.default_model_adopted')) return

  try {
    if (forChat) {
      const preferences = application.get('PreferenceService')
      const updates: Partial<
        Record<'chat.default_model_id' | 'feature.quick_assistant.model_id' | 'feature.translate.model_id', string>
      > = {}
      if (isSeededModel(preferences.get('chat.default_model_id'))) updates['chat.default_model_id'] = modelId
      // An empty quick or translate model already follows the default model.
      for (const key of ['feature.quick_assistant.model_id', 'feature.translate.model_id'] as const) {
        if (preferences.get(key) === CHERRYAI_DEFAULT_UNIQUE_MODEL_ID) updates[key] = modelId
      }
      if (Object.keys(updates).length > 0) await preferences.setMultiple(updates)

      const { items, total } = assistantDataService.list({ page: 1, limit: 2 })
      const [assistant] = items
      if (total === 1 && assistant.modelId === CHERRYAI_DEFAULT_UNIQUE_MODEL_ID) {
        assistantDataService.update(assistant.id, { modelId })
      }
    }

    if (forAgents) {
      for (const builtinRole of [BUILTIN_AGENT_ROLE.ASSISTANT, BUILTIN_AGENT_ROLE.SUPPORT]) {
        for (const agent of agentService.listAgents({ builtinRole }).agents) {
          if (isSeededModel(agent.model)) agentService.updateAgent(agent.id, { model: modelId })
        }
      }
    }
    cache.setPersist('cherry_cloud.default_model_adopted', true)
  } catch (error) {
    logger.warn('Failed to adopt the Cherry Cloud default model', {
      modelId,
      reason: error instanceof Error ? error.message : String(error)
    })
  }
}
