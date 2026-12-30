import { application } from '@application'
import { assistantDataService } from '@data/services/AssistantService'
import { messageService } from '@main/data/services/MessageService'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import { type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { AiStreamAdmissionError } from '../admission'

// Sub-ms tiebreaker for back-to-back regenerate clicks. Resets per process; only needs to be session-unique.
let siblingsGroupCounter = 0
function nextSiblingsGroupId(): number {
  siblingsGroupCounter = (siblingsGroupCounter + 1) % 1000
  return Date.now() * 1000 + siblingsGroupCounter
}

/** Reject chat dispatch when the target model's provider has been disabled in Settings. */
function assertProviderEnabled(providerId: string): void {
  const provider = providerService.getByProviderId(providerId)
  if (!provider.isEnabled) {
    throw new AiStreamAdmissionError(aiStreamAdmissionReasons.PROVIDER_DISABLED)
  }
}

/** Resolve the Model list from an optional selector-selected list, falling back to the assistant default. */
export function resolveModels(mentionedModelIds: UniqueModelId[] | undefined, defaultModelId: UniqueModelId): Model[] {
  const targetIds = mentionedModelIds?.length ? mentionedModelIds : [defaultModelId]
  const checkedProviders = new Set<string>()
  return targetIds.map((uniqueModelId) => {
    const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
    if (!checkedProviders.has(providerId)) {
      assertProviderEnabled(providerId)
      checkedProviders.add(providerId)
    }
    return modelService.getByKey(providerId, modelId)
  })
}

/**
 * Use the persisted assistant's model, falling back to the explicit selection
 * when unbound. Assistant-less topics use the global preference and return
 * an undefined assistant ID.
 */
export function resolveAssistantModelId(
  assistantId: string | null | undefined,
  fallbackModelId?: UniqueModelId
): {
  assistantId: string | undefined
  defaultModelId: UniqueModelId
} {
  if (assistantId) {
    const assistant = assistantDataService.getById(assistantId)
    const defaultModelId = assistant.modelId ?? fallbackModelId
    if (!defaultModelId) throw new Error(`Assistant ${assistantId} has no model configured`)
    return { assistantId, defaultModelId }
  }

  const defaultModelId = application.get('PreferenceService').get('chat.default_model_id') as UniqueModelId | null
  if (!defaultModelId) throw new Error('No default model configured for assistant-less topic')
  return { assistantId: undefined, defaultModelId }
}

/**
 * Pure read. Multi-model → fresh group; regenerate → inherit or
 * allocate; single-model fresh → undefined. Backfill of existing
 * children happens atomically in
 * `messageService.createUserMessageWithPlaceholders`.
 */
export function resolvePersistentSiblingsGroupId(
  models: Model[],
  isRegenerate: boolean,
  userMessageId: string
): number | undefined {
  if (models.length > 1) return nextSiblingsGroupId()
  if (!isRegenerate) return undefined

  const children = messageService.getChildrenByParentId(userMessageId)
  const existingGroup = children.find((m) => m.siblingsGroupId > 0)?.siblingsGroupId
  return existingGroup ?? nextSiblingsGroupId()
}
