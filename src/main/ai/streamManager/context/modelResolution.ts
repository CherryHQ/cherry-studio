import { modelService } from '@main/data/services/ModelService'
import { type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

/** Resolve the Model list from an optional selector-selected list, falling back to the default model. */
export function resolveModels(mentionedModelIds: UniqueModelId[] | undefined, defaultModelId: UniqueModelId): Model[] {
  if (mentionedModelIds?.length) {
    return mentionedModelIds.map((uniqueModelId) => {
      const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
      return modelService.getByKey(providerId, modelId)
    })
  }

  const { providerId, modelId } = parseUniqueModelId(defaultModelId)
  return [modelService.getByKey(providerId, modelId)]
}
