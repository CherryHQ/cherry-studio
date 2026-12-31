import type { FetchFunction } from '@ai-sdk/provider-utils'

import { normalizeModelId } from '@cherrystudio/provider-registry'

import { clampSurrogateBoundary } from '../../errors/redaction'
import { normalizePixelSize } from '../../wire/imageSize'
import {
  DEFAULT_IMAGE_REQUEST_TIMEOUT_MS,
  type ImageGenerationSubmitInput,
  type ImageGenerationTransport,
  type ImageTransportDescriptor
} from '../image/imageGenerationModel'
import { createAbortError, fileToDataUrl, isTerminalHttpStatus, waitWithSignal } from '../image/transportUtils'

export const DEFAULT_DASHSCOPE_IMAGE_BASE_URL = 'https://maas.qianwenaiapi.com'
const DEFAULT_DASHSCOPE_TIMEOUT_MS = 30 * 60 * 1000

export class DashScopeApiError extends Error {
  constructor(
    message: string,
    public statusCode: number
  ) {
    super(message)
    this.name = 'DashScopeApiError'
  }
}

export class DashScopeTaskFailedError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'DashScopeTaskFailedError'
  }
}

export type DashScopeTaskStatus = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'UNKNOWN'

interface DashScopeTaskOutput {
  task_id?: string
  task_status: DashScopeTaskStatus
  message?: string
  code?: string
  results?: Array<{ url?: string; image_url?: string }>
  choices?: Array<{ message?: { content?: Array<{ image?: string; text?: string }> } }>
  image_url?: string
}

export interface DashScopeTaskResult {
  output: DashScopeTaskOutput
  request_id?: string
  usage?: Record<string, unknown>
}

export interface DashScopeModelDescriptor {
  id: string
  endpoint: string
  isSync?: boolean
  mode?: string
}

export interface DashScopeProviderParams {
  negativePrompt?: string
  style?: string
  promptExtend?: boolean
  addWatermark?: boolean
  thinkingMode?: boolean
  enableInterleave?: boolean
  imageResolution?: string
  refStrength?: number
  refMode?: string
  sourceLang?: string
  targetLang?: string
  function?: string
  strength?: number
  upscaleFactor?: number
  topScale?: number
  bottomScale?: number
  leftScale?: number
  rightScale?: number
  isSketch?: boolean
}

export interface DashScopeTransportSettings {
  apiKey: string
  imageBaseURL?: string
  /** Caller-injected fetch; falls back to global `fetch` when unset. */
  fetch?: FetchFunction
  /** Provider-level extra headers merged into every image request. */
  headers?: Record<string, string>
  /** Default request timeout when per-request timeout is omitted (ms). */
  defaultTimeoutMs?: number
}

type ResponseFamily = 'choices' | 'results' | 'image_url'

function responseFamilyFor(descriptor: DashScopeModelDescriptor): ResponseFamily {
  const path = descriptor.endpoint
  if (path.endsWith('/image-generation/generation') || path.endsWith('/multimodal-generation/generation')) {
    return 'choices'
  }
  if (normalizeModelId(descriptor.id) === 'qwen-mt-image') {
    return 'image_url'
  }
  return 'results'
}

function extractImageUrls(output: DashScopeTaskOutput, family: ResponseFamily): string[] {
  switch (family) {
    case 'choices':
      return (output.choices ?? [])
        .flatMap((choice) => choice.message?.content ?? [])
        .map((part) => part.image)
        .filter((url): url is string => typeof url === 'string' && url.length > 0)
    case 'results':
      return (output.results ?? [])
        .map((entry) => entry.url ?? entry.image_url)
        .filter((url): url is string => typeof url === 'string' && url.length > 0)
    case 'image_url':
      return output.image_url ? [output.image_url] : []
  }
}

function toDashScopeSize(size: ImageGenerationSubmitInput['size']): string | undefined {
  const normalized = normalizePixelSize(size)
  return normalized ? normalized.replace('x', '*') : undefined
}

function resolveSizeParameter(input: ImageGenerationSubmitInput, bag: DashScopeProviderParams): string | undefined {
  if (typeof bag.imageResolution === 'string' && bag.imageResolution) {
    return bag.imageResolution
  }
  return toDashScopeSize(input.size)
}

function buildText2ImageBody(input: ImageGenerationSubmitInput, bag: DashScopeProviderParams): Record<string, unknown> {
  const inputBlock: Record<string, unknown> = {}
  if (input.prompt) inputBlock.prompt = input.prompt
  if (bag.negativePrompt) inputBlock.negative_prompt = bag.negativePrompt

  const parameters: Record<string, unknown> = {}
  const sizeWire = resolveSizeParameter(input, bag)
  if (sizeWire) parameters.size = sizeWire
  if (input.n && input.n > 1) parameters.n = input.n
  if (typeof input.seed === 'number') parameters.seed = input.seed
  if (bag.promptExtend !== undefined) parameters.prompt_extend = bag.promptExtend
  if (bag.addWatermark !== undefined) parameters.watermark = bag.addWatermark

  return {
    model: input.modelId,
    input: inputBlock,
    ...(Object.keys(parameters).length > 0 && { parameters })
  }
}

function buildChatLikeBody(input: ImageGenerationSubmitInput, bag: DashScopeProviderParams): Record<string, unknown> {
  const content: Array<{ text?: string; image?: string }> = []
  if (input.prompt) content.push({ text: input.prompt })
  for (const file of input.files ?? []) content.push({ image: fileToDataUrl(file) })

  const parameters: Record<string, unknown> = {}
  const sizeWire = resolveSizeParameter(input, bag)
  if (sizeWire) parameters.size = sizeWire
  if (input.n && input.n > 1) parameters.n = input.n
  if (typeof input.seed === 'number') parameters.seed = input.seed
  if (bag.negativePrompt) parameters.negative_prompt = bag.negativePrompt
  if (bag.promptExtend !== undefined) parameters.prompt_extend = bag.promptExtend
  if (bag.thinkingMode !== undefined) parameters.thinking_mode = bag.thinkingMode
  if (bag.enableInterleave !== undefined) parameters.enable_interleave = bag.enableInterleave
  if (bag.addWatermark !== undefined) parameters.watermark = bag.addWatermark

  return {
    model: input.modelId,
    input: { messages: [{ role: 'user', content }] },
    ...(Object.keys(parameters).length > 0 && { parameters })
  }
}

function buildWanxV1Body(input: ImageGenerationSubmitInput, bag: DashScopeProviderParams): Record<string, unknown> {
  const inputBlock: Record<string, unknown> = {}
  if (input.prompt) inputBlock.prompt = input.prompt
  if (bag.negativePrompt) inputBlock.negative_prompt = bag.negativePrompt
  const refFile = input.files?.[0]
  if (refFile) inputBlock.ref_image = fileToDataUrl(refFile)

  const parameters: Record<string, unknown> = {}
  const sizeWire = resolveSizeParameter(input, bag)
  if (sizeWire) parameters.size = sizeWire
  if (input.n && input.n > 1) parameters.n = input.n
  if (typeof input.seed === 'number') parameters.seed = input.seed
  if (bag.style) parameters.style = bag.style
  if (typeof bag.refStrength === 'number') parameters.ref_strength = bag.refStrength
  if (bag.refMode) parameters.ref_mode = bag.refMode

  return {
    model: input.modelId,
    input: inputBlock,
    ...(Object.keys(parameters).length > 0 && { parameters })
  }
}

function buildWan25I2IBody(input: ImageGenerationSubmitInput, bag: DashScopeProviderParams): Record<string, unknown> {
  const inputBlock: Record<string, unknown> = {}
  if (input.prompt) inputBlock.prompt = input.prompt
  if (bag.negativePrompt) inputBlock.negative_prompt = bag.negativePrompt
  if (input.files && input.files.length > 0) {
    inputBlock.images = input.files.map((f) => fileToDataUrl(f))
  }

  const parameters: Record<string, unknown> = {}
  const sizeWire = resolveSizeParameter(input, bag)
  if (sizeWire) parameters.size = sizeWire
  if (input.n && input.n > 1) parameters.n = input.n
  if (typeof input.seed === 'number') parameters.seed = input.seed
  if (bag.promptExtend !== undefined) parameters.prompt_extend = bag.promptExtend
  if (bag.addWatermark !== undefined) parameters.watermark = bag.addWatermark

  return {
    model: input.modelId,
    input: inputBlock,
    ...(Object.keys(parameters).length > 0 && { parameters })
  }
}

function buildQwenMtImageBody(
  input: ImageGenerationSubmitInput,
  bag: DashScopeProviderParams
): Record<string, unknown> {
  const inputBlock: Record<string, unknown> = {}
  const firstFile = input.files?.[0]
  if (firstFile) inputBlock.image_url = fileToDataUrl(firstFile)
  if (bag.sourceLang) inputBlock.source_lang = bag.sourceLang
  if (bag.targetLang) inputBlock.target_lang = bag.targetLang
  return { model: input.modelId, input: inputBlock }
}

function buildWanxImageEditBody(
  input: ImageGenerationSubmitInput,
  bag: DashScopeProviderParams
): Record<string, unknown> {
  const inputBlock: Record<string, unknown> = {}
  if (bag.function) inputBlock.function = bag.function
  if (input.prompt) inputBlock.prompt = input.prompt
  const baseFile = input.files?.[0]
  if (baseFile) inputBlock.base_image_url = fileToDataUrl(baseFile)
  if (input.mask) inputBlock.mask_image_url = fileToDataUrl(input.mask)

  const parameters: Record<string, unknown> = {}
  if (input.n && input.n > 1) parameters.n = input.n
  if (typeof input.seed === 'number') parameters.seed = input.seed
  if (bag.addWatermark !== undefined) parameters.watermark = bag.addWatermark
  if (typeof bag.strength === 'number') parameters.strength = bag.strength
  if (typeof bag.upscaleFactor === 'number') parameters.upscale_factor = bag.upscaleFactor
  if (typeof bag.topScale === 'number') parameters.top_scale = bag.topScale
  if (typeof bag.bottomScale === 'number') parameters.bottom_scale = bag.bottomScale
  if (typeof bag.leftScale === 'number') parameters.left_scale = bag.leftScale
  if (typeof bag.rightScale === 'number') parameters.right_scale = bag.rightScale
  if (bag.isSketch !== undefined) parameters.is_sketch = bag.isSketch

  return {
    model: input.modelId,
    input: inputBlock,
    ...(Object.keys(parameters).length > 0 && { parameters })
  }
}

function buildRequestBody(
  input: ImageGenerationSubmitInput,
  descriptor: DashScopeModelDescriptor
): Record<string, unknown> {
  const bag = (input.providerParams ?? {}) as DashScopeProviderParams
  switch (normalizeModelId(descriptor.id)) {
    case 'z-image-turbo':
    case 'qwen-image-max':
    case 'qwen-image-3-0':
    case 'qwen-image-3-0-pro':
    case 'qwen-image-2-1-pro':
    case 'qwen-image-2-1-turbo':
    case 'qwen-image-2-0':
    case 'qwen-image-2-0-pro':
    case 'qwen-image-edit':
    case 'qwen-image-edit-max':
    case 'qwen-image-edit-plus':
    case 'wan2-6-image':
    case 'wan2-7-image':
    case 'wan2-7-image-pro':
      return buildChatLikeBody(input, bag)
    case 'qwen-image-plus':
      return descriptor.endpoint.endsWith('/multimodal-generation/generation')
        ? buildChatLikeBody(input, bag)
        : buildText2ImageBody(input, bag)
    case 'qwen-image':
    case 'wanx2-1-t2i-turbo':
    case 'wanx2-1-t2i-plus':
    case 'wanx2-0-t2i-turbo':
      return buildText2ImageBody(input, bag)
    case 'wanx-v1':
      return buildWanxV1Body(input, bag)
    case 'wan2-5-i2i-preview':
      return buildWan25I2IBody(input, bag)
    case 'qwen-mt-image':
      return buildQwenMtImageBody(input, bag)
    case 'wanx2-1-imageedit':
      return buildWanxImageEditBody(input, bag)
    default:
      throw new Error(`Unsupported DashScope image model: ${descriptor.id}`)
  }
}

class DashScopeTransport implements ImageGenerationTransport {
  private apiKey: string
  private baseURL: string
  private fetch?: FetchFunction
  private extraHeaders: Record<string, string> | undefined
  private defaultTimeoutMs: number
  private pendingDescriptors = new Map<string, DashScopeModelDescriptor>()

  constructor(settings: DashScopeTransportSettings) {
    this.apiKey = settings.apiKey
    this.baseURL = settings.imageBaseURL || DEFAULT_DASHSCOPE_IMAGE_BASE_URL
    this.fetch = settings.fetch
    this.extraHeaders = settings.headers
    this.defaultTimeoutMs = settings.defaultTimeoutMs ?? DEFAULT_DASHSCOPE_TIMEOUT_MS
  }

  async submit(input: ImageGenerationSubmitInput): Promise<{ taskId?: string; imageUrls?: string[] }> {
    const descriptor = input.modelDescriptor
    if (!descriptor) {
      throw new Error(`Missing modelDescriptor for DashScope model: ${input.modelId}`)
    }

    const body = buildRequestBody(input, descriptor)
    const extraHeaders: Record<string, string> = descriptor.isSync ? {} : { 'X-DashScope-Async': 'enable' }

    const response = await this.request<DashScopeTaskResult>(descriptor.endpoint, 'POST', body, {
      timeout: input.requestTimeoutMs ?? DEFAULT_IMAGE_REQUEST_TIMEOUT_MS,
      signal: input.signal,
      extraHeaders
    })

    if (descriptor.isSync) {
      return { imageUrls: extractImageUrls(response.output, responseFamilyFor(descriptor)) }
    }

    const taskId = response.output.task_id
    if (!taskId) {
      throw new DashScopeApiError('DashScope async submit returned no task_id', 0)
    }
    this.pendingDescriptors.set(taskId, descriptor)
    return { taskId }
  }

  async poll(
    taskId: string,
    options: {
      signal?: AbortSignal
      onProgress?: (progress: number) => void
      modelDescriptor?: ImageTransportDescriptor
    }
  ): Promise<string[]> {
    const descriptor = this.pendingDescriptors.get(taskId) ?? options.modelDescriptor
    try {
      const result = await this.pollTaskResult(taskId, options)
      const family = descriptor ? responseFamilyFor(descriptor) : 'results'
      return extractImageUrls(result.output, family)
    } finally {
      this.pendingDescriptors.delete(taskId)
    }
  }

  async cancel(taskId: string): Promise<void> {
    this.pendingDescriptors.delete(taskId)
  }

  private async pollTaskResult(
    taskId: string,
    options: {
      interval?: number
      maxAttempts?: number
      onProgress?: (progress: number) => void
      signal?: AbortSignal
    }
  ): Promise<DashScopeTaskResult> {
    const { interval, maxAttempts = 120, signal } = options
    const maxTransientRetries = 10
    let attempts = 0
    let transientRetries = 0
    const startTime = Date.now()

    while (attempts < maxAttempts) {
      if (signal?.aborted) throw createAbortError('Task polling aborted')

      try {
        const result = await this.request<DashScopeTaskResult>(
          `/api/v1/tasks/${encodeURIComponent(taskId)}`,
          'GET',
          undefined,
          { timeout: 10000, signal }
        )
        transientRetries = 0
        const status = result.output.task_status
        if (status === 'SUCCEEDED') return result
        if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
          throw new DashScopeTaskFailedError(result.output.message || `DashScope task ${status.toLowerCase()}`)
        }
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw createAbortError('Task polling aborted')
        }
        if (error instanceof DashScopeTaskFailedError) throw error
        if (error instanceof DashScopeApiError && isTerminalHttpStatus(error.statusCode)) throw error

        transientRetries++
        if (transientRetries >= maxTransientRetries) {
          throw error instanceof Error ? error : new Error(String(error))
        }
        const elapsedTime = Date.now() - startTime
        const pollDelay = interval ?? (elapsedTime < 60000 ? 3000 : 10000)
        await waitWithSignal(pollDelay, signal)
        continue
      }

      const elapsedTime = Date.now() - startTime
      const pollDelay = interval ?? (elapsedTime < 60000 ? 3000 : 10000)
      await waitWithSignal(pollDelay, signal)
      attempts++
    }

    throw new Error('Task polling timeout')
  }

  private async request<T>(
    path: string,
    method: 'POST' | 'GET',
    body: Record<string, unknown> | undefined,
    options: { timeout?: number; signal?: AbortSignal; extraHeaders?: Record<string, string> }
  ): Promise<T> {
    const timeout = options.timeout ?? this.defaultTimeoutMs
    const externalSignal = options.signal
    const controller = new AbortController()
    let externallyAborted = false

    const timeoutId = setTimeout(() => controller.abort(), timeout)
    const onExternalAbort = () => {
      externallyAborted = true
      controller.abort()
    }
    if (externalSignal?.aborted) {
      externallyAborted = true
      controller.abort()
    } else {
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    }

    const fetchOptions: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(method === 'POST' && { 'Content-Type': 'application/json' }),
        ...this.extraHeaders,
        ...options.extraHeaders
      },
      signal: controller.signal
    }
    if (method === 'POST' && body !== undefined) {
      fetchOptions.body = JSON.stringify(body)
    }

    try {
      const url = `${this.baseURL}${path}`
      const response = this.fetch ? await this.fetch(url, fetchOptions) : await fetch(url, fetchOptions)
      if (!response.ok) {
        const rawErrorText = await response.text().catch(() => '')
        const errorText = rawErrorText.slice(0, clampSurrogateBoundary(rawErrorText, 500))
        throw new DashScopeApiError(`DashScope API error: ${response.status} - ${errorText}`, response.status)
      }
      return (await response.json()) as T
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        if (externallyAborted) throw createAbortError('DashScope API request aborted')
        throw new Error(`DashScope API request timeout after ${timeout / 1000}s`)
      }
      throw error
    } finally {
      clearTimeout(timeoutId)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

export function createDashScopeTransport(settings: DashScopeTransportSettings): DashScopeTransport {
  return new DashScopeTransport(settings)
}

export type { DashScopeTransport }
