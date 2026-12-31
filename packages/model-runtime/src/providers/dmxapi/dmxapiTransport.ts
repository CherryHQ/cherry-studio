import type { FetchFunction } from '@ai-sdk/provider-utils'

import { createPaintingGenerateError } from '../../errors/paintingGenerateError'
import type { ImageGenerationSubmitInput, ImageGenerationTransport } from '../image/imageGenerationModel'
import { readErrorMessage } from '../image/readErrorMessage'
import { fileToDataUrl } from '../image/transportUtils'
import { resolveDmxapiFamily } from './dmxapiImageRouting'

export { resolveDmxapiFamily } from './dmxapiImageRouting'

export const DEFAULT_DMXAPI_BASE_URL = 'https://www.dmxapi.com'

interface NormalizedInput {
  modelId: string
  prompt: string
  n: number
  size: string | undefined
  seed: number | undefined
}

export interface DmxapiProviderParams {
  sequentialImageGeneration?: 'auto' | 'disabled'
  maxImages?: number
  outputFormat?: string
  webSearch?: boolean
  addWatermark?: boolean
  promptExtend?: boolean
  negativePrompt?: string
}

export interface DmxapiTransportSettings {
  apiKey: string
  baseURL?: string
  fetch?: FetchFunction
  fallbackErrorMessage?: string
}

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g
const PLAIN_URL_RE = /https?:\/\/[^\s,'"<>)]+/g

function extractUrlsFromText(text: string): string[] {
  const urls = new Set<string>()
  let match: RegExpExecArray | null
  while ((match = MARKDOWN_IMAGE_RE.exec(text)) !== null) urls.add(match[1])
  if (urls.size === 0) {
    while ((match = PLAIN_URL_RE.exec(text)) !== null) urls.add(match[0])
  }
  return Array.from(urls)
}

class DmxapiTransport implements ImageGenerationTransport {
  private apiKey: string
  private baseURL: string
  private customFetch?: FetchFunction
  private fallbackErrorMessage: string

  constructor(settings: DmxapiTransportSettings) {
    this.apiKey = settings.apiKey
    this.baseURL = settings.baseURL || DEFAULT_DMXAPI_BASE_URL
    this.customFetch = settings.fetch
    this.fallbackErrorMessage = settings.fallbackErrorMessage ?? 'Image generation failed'
  }

  async submit(input: ImageGenerationSubmitInput): Promise<{ taskId?: string; imageUrls?: string[] }> {
    const params = (input.providerParams ?? {}) as DmxapiProviderParams
    const normalized: NormalizedInput = {
      modelId: input.modelId,
      prompt: input.prompt ?? '',
      n: input.n,
      size: input.size,
      seed: input.seed
    }
    switch (resolveDmxapiFamily(input.modelId)) {
      case 'responses-string':
        return this.submitResponsesStringInput(input, normalized, params)
      case 'responses-messages':
        return this.submitResponsesMessages(input, normalized, params)
      case 'openai-flat-async':
        return this.submitAsyncOpenAIFlat(input, normalized)
      default:
        return this.submitOpenAIFlatFallback(input, normalized)
    }
  }

  private async submitAsyncOpenAIFlat(
    input: ImageGenerationSubmitInput,
    normalized: NormalizedInput
  ): Promise<{ imageUrls?: string[] }> {
    const body: Record<string, unknown> = {
      model: normalized.modelId,
      prompt: normalized.prompt,
      n: normalized.n
    }
    if (normalized.size) body.size = normalized.size

    const data = await this.requestJson('/v1/images/generations', body, input.signal)
    return { imageUrls: parseDmxapiAsyncResults(data) }
  }

  private async submitResponsesStringInput(
    input: ImageGenerationSubmitInput,
    normalized: NormalizedInput,
    params: DmxapiProviderParams
  ): Promise<{ imageUrls?: string[] }> {
    const body: Record<string, unknown> = {
      model: normalized.modelId,
      input: normalized.prompt,
      stream: false
    }
    if (normalized.size) body.size = normalized.size
    if (typeof normalized.seed === 'number') body.seed = normalized.seed
    if (params.sequentialImageGeneration) {
      body.sequential_image_generation = params.sequentialImageGeneration
      if (typeof params.maxImages === 'number') {
        body.sequential_image_generation_options = { max_images: params.maxImages }
      }
    }
    if (params.outputFormat) body.output_format = params.outputFormat
    if (params.addWatermark !== undefined) body.watermark = params.addWatermark
    if (params.webSearch) body.tools = [{ type: 'web_search' }]

    const data = await this.requestJson('/v1/responses', body, input.signal)
    return { imageUrls: parseResponsesApiOutput(data) }
  }

  private async submitResponsesMessages(
    input: ImageGenerationSubmitInput,
    normalized: NormalizedInput,
    params: DmxapiProviderParams
  ): Promise<{ imageUrls?: string[] }> {
    const content: Array<{ text?: string; image?: string }> = []
    if (normalized.prompt) content.push({ text: normalized.prompt })
    for (const file of input.files ?? []) content.push({ image: fileToDataUrl(file) })

    const parameters: Record<string, unknown> = {}
    if (normalized.size) parameters.size = normalized.size.replace(/x/i, '*')
    if (normalized.n && normalized.n > 1) parameters.n = normalized.n
    if (typeof normalized.seed === 'number') parameters.seed = normalized.seed
    if (params.negativePrompt) parameters.negative_prompt = params.negativePrompt
    if (params.promptExtend !== undefined) parameters.prompt_extend = params.promptExtend
    if (params.addWatermark !== undefined) parameters.watermark = params.addWatermark

    const body: Record<string, unknown> = {
      model: normalized.modelId,
      input: { messages: [{ role: 'user', content }] },
      ...(Object.keys(parameters).length > 0 && { parameters })
    }

    const data = await this.requestJson('/v1/responses', body, input.signal)
    return { imageUrls: parseResponsesApiOutput(data) }
  }

  private async submitOpenAIFlatFallback(
    input: ImageGenerationSubmitInput,
    normalized: NormalizedInput
  ): Promise<{ imageUrls?: string[] }> {
    const body: Record<string, unknown> = {
      model: normalized.modelId,
      prompt: normalized.prompt,
      n: normalized.n,
      response_format: 'url'
    }
    if (normalized.size) body.size = normalized.size

    const data = await this.requestJson('/v1/images/generations', body, input.signal)
    return { imageUrls: parseOpenAIFlatResults(data) }
  }

  private async requestJson(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    opts?: { authHeader?: string; authValue?: string }
  ): Promise<unknown> {
    const url = path.startsWith('http') ? path : `${this.baseURL}${path}`
    const authHeader = opts?.authHeader ?? 'Authorization'
    const authValue = opts?.authValue ?? `Bearer ${this.apiKey}`
    const init: RequestInit = {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'DMXAPI/1.0.0 (https://www.dmxapi.com)',
        [authHeader]: authValue
      },
      body: JSON.stringify(body),
      signal
    }
    const response = this.customFetch ? await this.customFetch(url, init) : await fetch(url, init)

    if (!response.ok) {
      if (response.status === 401) throw createPaintingGenerateError('REQ_ERROR_TOKEN')
      if (response.status === 403) throw createPaintingGenerateError('REQ_ERROR_NO_BALANCE')
      const message = await readErrorMessage(response, this.fallbackErrorMessage)
      throw createPaintingGenerateError('REMOTE_ERROR', { message })
    }

    return response.json()
  }
}

function parseDmxapiAsyncResults(data: unknown): string[] {
  const output = (data as { extra?: { output?: { results?: Array<{ url?: string }> } } })?.extra?.output
  return (output?.results ?? []).map((r) => r.url ?? '').filter((url): url is string => !!url)
}

function parseResponsesApiOutput(data: unknown): string[] {
  type Content = { text?: string; image?: string; type?: string }
  type Output = { content?: Content[]; message?: { content?: Content[] } }
  const outputs = (data as { output?: Output | Output[] })?.output
  const list: Output[] = Array.isArray(outputs) ? outputs : outputs ? [outputs] : []
  const urls: string[] = []
  for (const entry of list) {
    const parts = entry.content ?? entry.message?.content ?? []
    for (const part of parts) {
      if (part.image) urls.push(part.image)
      else if (typeof part.text === 'string') urls.push(...extractUrlsFromText(part.text))
    }
  }
  return urls
}

function parseOpenAIFlatResults(data: unknown): string[] {
  const items = (data as { data?: Array<{ url?: string; b64_json?: string }> })?.data ?? []
  return items
    .map((item) => {
      if (item.url) return item.url
      if (item.b64_json) return `data:image/png;base64,${item.b64_json}`
      return ''
    })
    .filter((url) => url.length > 0)
}

export function createDmxapiTransport(settings: DmxapiTransportSettings): DmxapiTransport {
  return new DmxapiTransport(settings)
}

export type { DmxapiTransport }
