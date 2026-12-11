import type { FetchFunction } from '@ai-sdk/provider-utils'

import type { ImageGenerationSubmitInput, ImageGenerationTransport } from '../image/imageGenerationModel'

/** OVMS (OpenVINO Model Server) single-shot transport. */
export const DEFAULT_OVMS_BASE_URL = 'http://localhost:8000'

export interface OvmsTransportSettings {
  baseURL?: string
  fetch?: FetchFunction
}

class OvmsTransport implements ImageGenerationTransport {
  private baseURL: string
  private fetch?: FetchFunction

  constructor(settings: OvmsTransportSettings) {
    this.baseURL = settings.baseURL || DEFAULT_OVMS_BASE_URL
    this.fetch = settings.fetch
  }

  async submit(input: ImageGenerationSubmitInput): Promise<{ taskId?: string; imageUrls?: string[] }> {
    const bag = input.providerParams ?? {}

    const requestBody = {
      model: input.modelId,
      prompt: input.prompt ?? '',
      size: input.size ?? '512x512',
      num_inference_steps: typeof bag.num_inference_steps === 'number' ? bag.num_inference_steps : 4,
      rng_seed: input.seed ?? 0
    }

    const requestInit: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
      signal: input.signal
    }
    const url = `${this.baseURL}/images/generations`
    const response = this.fetch ? await this.fetch(url, requestInit) : await fetch(url, requestInit)

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: { message: `HTTP ${response.status}` } }))
      throw new Error(errorData.error?.message || 'Image generation failed')
    }

    const data = await response.json()
    const items = Array.isArray(data?.data) ? data.data : []

    const base64s = items
      .filter((item: { b64_json?: string }) => item.b64_json)
      .map((item: { b64_json: string }) => `data:image/png;base64,${item.b64_json}`)
    if (base64s.length > 0) {
      return { imageUrls: base64s }
    }

    const urls = items.filter((item: { url?: string }) => item.url).map((item: { url: string }) => item.url)
    return { imageUrls: urls }
  }
}

export function createOvmsTransport(settings: OvmsTransportSettings): OvmsTransport {
  return new OvmsTransport(settings)
}

export type { OvmsTransport }
