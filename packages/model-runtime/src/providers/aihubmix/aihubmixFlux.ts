import type { FetchFunction } from '@ai-sdk/provider-utils'

import { createPaintingGenerateError } from '../../errors/paintingGenerateError'
import type { ImageGenerationSubmitInput, ImageGenerationTransport } from '../image/imageGenerationModel'
import { readErrorMessage } from '../image/readErrorMessage'
import { createAbortError, fileToDataUrl, waitWithSignal } from '../image/transportUtils'

export interface AihubmixFluxTransportSettings {
  apiRoot: string
  apiKey: string
  fetch?: FetchFunction
  fallbackErrorMessage?: string
}

const POLL_INTERVAL_MS = 2_000
const MAX_WAIT_MS = 5 * 60_000

class AihubmixFluxTransport implements ImageGenerationTransport {
  private settings: AihubmixFluxTransportSettings
  constructor(settings: AihubmixFluxTransportSettings) {
    this.settings = settings
  }

  async submit(input: ImageGenerationSubmitInput): Promise<{ taskId: string }> {
    const bag = input.providerParams ?? {}
    const inputBody: Record<string, unknown> = {}
    if (input.prompt) inputBody.prompt = input.prompt

    const rawAspect =
      (typeof bag.aspect_ratio === 'string' ? bag.aspect_ratio : undefined) ??
      (typeof bag.aspectRatio === 'string' ? bag.aspectRatio : undefined)
    if (rawAspect) {
      const aspect = rawAspect.replace(/^ASPECT_/i, '').replace('_', ':')
      if (/^\d+:\d+$/.test(aspect)) inputBody.aspect_ratio = aspect
    }

    if (typeof input.seed === 'number') inputBody.seed = input.seed
    else if (typeof bag.seed === 'number') inputBody.seed = bag.seed
    else if (typeof bag.seed === 'string' && /^-?\d+$/.test(bag.seed.trim())) inputBody.seed = Number(bag.seed.trim())

    const safety = bag.safetyTolerance ?? bag.safety_tolerance
    if (typeof safety === 'number') inputBody.safety_tolerance = safety
    else if (typeof safety === 'string' && /^\d+$/.test(safety)) inputBody.safety_tolerance = Number(safety)

    const firstFile = input.files?.[0]
    if (firstFile) inputBody.input_image = fileToDataUrl(firstFile)

    const fallback = this.settings.fallbackErrorMessage ?? 'Image generation failed'
    const url = `${this.settings.apiRoot}/v1/models/bfl/${input.modelId}/predictions`
    const init: RequestInit = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.settings.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ input: inputBody }),
      signal: input.signal
    }
    const response = this.settings.fetch ? await this.settings.fetch(url, init) : await fetch(url, init)

    if (!response.ok) {
      const message = await readErrorMessage(response, fallback)
      throw createPaintingGenerateError('REMOTE_ERROR', { message })
    }

    const json = (await response.json()) as { output?: Array<{ taskId?: string; id?: string }> }
    const taskId = json?.output?.[0]?.taskId ?? json?.output?.[0]?.id
    if (!taskId) {
      throw createPaintingGenerateError('REMOTE_ERROR', { message: 'No taskId returned from FLUX submit' })
    }
    return { taskId }
  }

  async poll(taskId: string, options: { signal?: AbortSignal }): Promise<string[]> {
    const fallback = this.settings.fallbackErrorMessage ?? 'Image generation failed'
    const url = `${this.settings.apiRoot}/v1/tasks/${encodeURIComponent(taskId)}`
    const startedAt = Date.now()
    const maxTransientRetries = 10
    let transientRetries = 0
    while (true) {
      if (options.signal?.aborted) throw createAbortError('FLUX polling aborted')
      if (Date.now() - startedAt > MAX_WAIT_MS) {
        throw createPaintingGenerateError('REMOTE_ERROR', { message: 'FLUX task timed out' })
      }
      await waitWithSignal(POLL_INTERVAL_MS, options.signal)

      let json: { status?: string; result?: { sample?: string; samples?: string[] }; detail?: string }
      try {
        const init: RequestInit = {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.settings.apiKey}` },
          signal: options.signal
        }
        const response = this.settings.fetch ? await this.settings.fetch(url, init) : await fetch(url, init)
        if (!response.ok) {
          const message = await readErrorMessage(response, fallback)
          throw new Error(message)
        }
        json = (await response.json()) as typeof json
      } catch (error) {
        if (options.signal?.aborted) throw createAbortError('FLUX polling aborted')
        if (++transientRetries > maxTransientRetries) {
          throw createPaintingGenerateError('REMOTE_ERROR', {
            message: error instanceof Error ? error.message : 'FLUX polling failed'
          })
        }
        continue
      }

      transientRetries = 0
      const status = json?.status
      if (status === 'Ready') {
        const sample = json.result?.sample
        if (typeof sample === 'string') return [sample]
        const samples = json.result?.samples
        if (Array.isArray(samples) && samples.length > 0) return samples
        throw createPaintingGenerateError('REMOTE_ERROR', { message: 'FLUX Ready without a sample URL' })
      }
      if (status === 'Error' || status === 'Request Moderated' || status === 'Content Moderated') {
        throw createPaintingGenerateError('REMOTE_ERROR', { message: json?.detail || String(status) })
      }
    }
  }
}

export function createAihubmixFluxTransport(settings: AihubmixFluxTransportSettings): AihubmixFluxTransport {
  return new AihubmixFluxTransport(settings)
}

export type { AihubmixFluxTransport }
