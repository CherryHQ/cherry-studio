import type { ImageModelV3, ProviderV3 } from '@ai-sdk/provider'
import type { FetchFunction } from '@ai-sdk/provider-utils'

import { t } from '@main/i18n'

import { createImageGenerationModel } from '../imageGenerationModel'
import { createComfyuiTransport, DEFAULT_COMFYUI_BASE_URL } from './comfyuiTransport'

export const COMFYUI_PROVIDER_NAME = 'comfyui' as const

export interface ComfyuiProviderSettings {
  /** A Comfy API key for the workflow's partner nodes; the server itself takes no auth. */
  apiKey?: string
  /** ComfyUI host, e.g. `http://localhost:8188`. */
  baseURL?: string
  /** Overrides `baseURL` for the generation transport. */
  imageBaseURL?: string
  headers?: Record<string, string>
  fetch?: FetchFunction
}

export interface ComfyuiProvider extends ProviderV3 {
  imageModel(modelId: string): ImageModelV3
}

/**
 * ComfyUI serves image generation only. `ProviderV3` still requires the chat
 * and embedding factories, so they throw rather than resolve to a host that
 * would answer them with an HTML page.
 */
export function createComfyuiProvider(settings: ComfyuiProviderSettings = {}): ComfyuiProvider {
  const unsupported = (surface: string): never => {
    throw new Error(t('paintings.comfyui.not_served', { surface }))
  }

  const transport = buildComfyuiTransport(settings)

  // The factories are typed by the interface rather than cast into it: a
  // `never`-returning body satisfies both model types, so the contract stays
  // checked instead of erased by an `unknown` hop.
  const provider: ComfyuiProvider = {
    specificationVersion: 'v3',
    languageModel: () => unsupported('chat completions'),
    embeddingModel: () => unsupported('embeddings'),
    imageModel: (modelId: string) =>
      createImageGenerationModel(modelId, { provider: COMFYUI_PROVIDER_NAME, transport, modelDescriptor: undefined })
  }

  return provider
}

export function buildComfyuiTransport(settings: ComfyuiProviderSettings) {
  return createComfyuiTransport({
    baseURL: settings.imageBaseURL || settings.baseURL || DEFAULT_COMFYUI_BASE_URL,
    apiKey: settings.apiKey,
    headers: settings.headers,
    fetch: settings.fetch
  })
}
