import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import { type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { AiStreamAdmissionError } from '../admission'

/** Reject chat dispatch when the target model's provider has been disabled in Settings. */
function assertProviderEnabled(providerId: string): void {
  const provider = providerService.getByProviderId(providerId)
  if (!provider.isEnabled) {
    throw new AiStreamAdmissionError(aiStreamAdmissionReasons.PROVIDER_DISABLED)
  }
}

/** Resolve the Model list from an optional selector-selected list, falling back to the default model. */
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
