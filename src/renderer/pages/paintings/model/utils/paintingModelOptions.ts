import { dataApiService } from '@data/DataApiService'
import { type Model, parseUniqueModelId } from '@shared/data/types/model'
import { supportsImageGenerationEndpoint } from '@shared/utils/model'

import type { ModelOption } from '../types/paintingModel'

export function createModelOptionFromModel(model: Model): ModelOption {
  return {
    label: model.name || model.apiModelId || parseUniqueModelId(model.id).modelId,
    value: model.apiModelId || parseUniqueModelId(model.id).modelId,
    group: model.group,
    isEnabled: model.isEnabled,
    raw: model
  }
}

export function getPaintingModelOptions(providerId: string, models: readonly Model[]): ModelOption[] {
  return models
    .filter((model) => model.providerId === providerId && !model.isHidden && supportsImageGenerationEndpoint(model))
    .map(createModelOptionFromModel)
}

export async function loadPaintingModelOptions(providerId: string): Promise<ModelOption[]> {
  const models = await dataApiService.get('/models', {
    query: {
      providerId
    }
  })

  return getPaintingModelOptions(providerId, models)
}
