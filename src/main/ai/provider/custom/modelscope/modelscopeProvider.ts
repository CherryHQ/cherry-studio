import type { ImageGenerationTransport } from '@cherrystudio/model-runtime/image'
import {
  buildModelscopeTransport as buildPortableModelscopeTransport,
  createModelscopeProvider as createPortableModelscopeProvider,
  MODELSCOPE_PROVIDER_NAME,
  type ModelscopeProvider,
  type ModelscopeProviderSettings
} from '@cherrystudio/model-runtime/providers'

import { createModelscopeTransport } from './modelscopeTransport'

export { MODELSCOPE_PROVIDER_NAME, type ModelscopeProvider, type ModelscopeProviderSettings }

export function buildModelscopeTransport(settings: ModelscopeProviderSettings): ImageGenerationTransport {
  return buildPortableModelscopeTransport({
    ...settings,
    createTransport: settings.createTransport ?? createModelscopeTransport
  })
}

export function createModelscopeProvider(settings: ModelscopeProviderSettings = {}): ModelscopeProvider {
  return createPortableModelscopeProvider({
    ...settings,
    createTransport: settings.createTransport ?? createModelscopeTransport
  })
}
