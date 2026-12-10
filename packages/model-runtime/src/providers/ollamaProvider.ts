import type { ImageModelV3 } from '@ai-sdk/provider'
import { withoutTrailingSlash } from '@ai-sdk/provider-utils'
import { createOllama, type OllamaProvider, type OllamaProviderSettings } from 'ollama-ai-provider-v2'

import { createImageGenerationModel } from '../image/imageGenerationModel'
import { createOllamaTransport } from '../image/ollamaTransport'

export const OLLAMA_PROVIDER_NAME = 'ollama' as const

const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434/api'

export interface OllamaWithImageModelSettings extends OllamaProviderSettings {
  createTransport?: typeof createOllamaTransport
}

/**
 * Wraps `ollama-ai-provider-v2`'s chat/embedding provider with a real `imageModel()`
 * wired through the single-shot `/api/generate` transport.
 */
export function createOllamaWithImageModel(settings: OllamaWithImageModelSettings = {}): OllamaProvider {
  const { createTransport = createOllamaTransport, ...ollamaSettings } = settings
  const provider = createOllama(ollamaSettings)

  const baseURL = withoutTrailingSlash(ollamaSettings.baseURL) ?? DEFAULT_OLLAMA_BASE_URL
  const transport = createTransport({ baseURL, headers: ollamaSettings.headers, fetch: ollamaSettings.fetch })

  provider.imageModel = (modelId: string): ImageModelV3 =>
    createImageGenerationModel(modelId, { provider: OLLAMA_PROVIDER_NAME, transport })

  return provider
}
