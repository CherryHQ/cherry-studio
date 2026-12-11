import type { OllamaProvider, OllamaProviderSettings } from 'ollama-ai-provider-v2'

import {
  createOllamaWithImageModel as createPortableOllamaWithImageModel,
  OLLAMA_PROVIDER_NAME,
  type OllamaWithImageModelSettings
} from '@cherrystudio/model-runtime/providers'

import { createOllamaTransport } from './ollamaTransport'

export { OLLAMA_PROVIDER_NAME, type OllamaWithImageModelSettings }

export function createOllamaWithImageModel(settings: OllamaProviderSettings = {}): OllamaProvider {
  return createPortableOllamaWithImageModel({
    ...settings,
    createTransport: createOllamaTransport
  })
}
