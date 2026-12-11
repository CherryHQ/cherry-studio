import type { FetchFunction } from '@ai-sdk/provider-utils'

import type { ImageGenerationSubmitInput, ImageGenerationTransport } from '../image/imageGenerationModel'

export const OLLAMA_IMAGE_GENERATION_TIMEOUT_MS = 15 * 60 * 1000

export interface OllamaTransportSettings {
  /** Already carries the `/api` suffix, matching `ollama-ai-provider-v2`'s own baseURL convention. */
  baseURL: string
  headers?: Record<string, string>
  /** Caller-injected fetch; falls back to global `fetch` when unset. */
  fetch?: FetchFunction
}

/**
 * Ollama single-shot image transport (`POST ${baseURL}/generate`).
 *
 * `width`/`height` and `steps` are top-level fields while `seed` must nest
 * under `options.seed`. Returns bare base64 payloads verbatim rather than `data:` URIs.
 */
class OllamaTransport implements ImageGenerationTransport {
  private baseURL: string
  private headers: Record<string, string>
  private fetch?: FetchFunction

  constructor(settings: OllamaTransportSettings) {
    this.baseURL = settings.baseURL
    this.headers = settings.headers ?? {}
    this.fetch = settings.fetch
  }

  async submit(input: ImageGenerationSubmitInput): Promise<{ taskId?: string; imageUrls?: string[] }> {
    const [width, height] = input.size?.split('x').map(Number) ?? []
    const steps = input.providerParams.steps
    const requestInit: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers },
      body: JSON.stringify({
        model: input.modelId,
        prompt: input.prompt ?? '',
        stream: false,
        ...(width !== undefined && height !== undefined && { width, height }),
        ...(typeof steps === 'number' && { steps }),
        ...(input.seed !== undefined && { options: { seed: input.seed } })
      }),
      signal: input.signal
    }
    const url = `${this.baseURL}/generate`
    const response = this.fetch ? await this.fetch(url, requestInit) : await fetch(url, requestInit)

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: `HTTP ${response.status}` }))
      throw new Error(errorData.error || 'Image generation failed')
    }

    const data = await response.json()
    if (!data.image) {
      return { imageUrls: [] }
    }
    return { imageUrls: [data.image] }
  }
}

export function createOllamaTransport(settings: OllamaTransportSettings): OllamaTransport {
  return new OllamaTransport(settings)
}

export type { OllamaTransport }
