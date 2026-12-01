import { createJsonResponseHandler, type FetchFunction, postJsonToApi } from '@ai-sdk/provider-utils'
import * as z from 'zod'

import { resolveImageRequestSize } from '@main/ai/utils/aiSdkNativeBindings'
import type { VendorBag } from '@main/ai/utils/imageOptions'

import type { ImageGenerationSubmitInput } from '../imageTransport'
import {
  completedImageTransportSubmission,
  type ImageTransportInputSupport,
  type ImmediateImageGenerationTransport
} from '../imageTransport'
import { combineImageTransportHeaders, createImageTransportErrorResponseHandler } from '../imageTransportHttp'

/** Single-shot Ollama image protocol: top-level dimensions/steps and nested options.seed. */
const ollamaImageResponseSchema = z.object({ image: z.string().min(1) }).passthrough()

function sniffBase64ImageMimeType(base64: string): string {
  const header = Buffer.from(base64.slice(0, 16), 'base64')
  if (header.length >= 4 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) {
    return 'image/png'
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg'
  }
  if (header.length >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  if (header.length >= 3 && header.toString('ascii', 0, 3) === 'GIF') {
    return 'image/gif'
  }
  return 'image/png'
}

function toOllamaImageDataUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('data:')) return trimmed
  return `data:${sniffBase64ImageMimeType(trimmed)};base64,${trimmed}`
}

export interface OllamaTransportSettings {
  /** Already carries the `/api` suffix, matching `ollama-ai-provider-v2`'s own baseURL convention. */
  baseURL: string
  headers?: Record<string, string>
  fetch: FetchFunction
}

class OllamaTransport implements ImmediateImageGenerationTransport<VendorBag> {
  private readonly baseURL: string
  private readonly headers: Record<string, string>
  private readonly fetch: FetchFunction

  readonly task = { kind: 'unsupported' as const }

  constructor(settings: OllamaTransportSettings) {
    this.baseURL = settings.baseURL
    this.headers = settings.headers ?? {}
    this.fetch = settings.fetch
  }

  /** `/api/generate` takes a prompt only — Ollama's image models are text-to-image. */
  supportsInput(): ImageTransportInputSupport {
    return { files: false, mask: false }
  }

  async submit(input: ImageGenerationSubmitInput<VendorBag>) {
    const size = resolveImageRequestSize(input.paramValues.size)
    const [width, height] = size?.split('x').map(Number) ?? []
    const steps = input.paramValues.numInferenceSteps
    const response = await postJsonToApi({
      url: `${this.baseURL}/generate`,
      headers: combineImageTransportHeaders(this.headers, input.headers),
      body: {
        model: input.modelId,
        prompt: input.prompt ?? '',
        stream: false,
        ...(width !== undefined && height !== undefined && { width, height }),
        ...(typeof steps === 'number' && { steps }),
        ...(input.paramValues.seed !== undefined && { options: { seed: input.paramValues.seed } })
      },
      abortSignal: input.signal,
      fetch: this.fetch,
      failedResponseHandler: createImageTransportErrorResponseHandler(),
      successfulResponseHandler: createJsonResponseHandler(ollamaImageResponseSchema)
    })
    return completedImageTransportSubmission([toOllamaImageDataUrl(response.value.image)], 'Ollama')
  }
}

export function createOllamaTransport(settings: OllamaTransportSettings): OllamaTransport {
  return new OllamaTransport(settings)
}

export type { OllamaTransport }
