import type { FetchFunction } from '@ai-sdk/provider-utils'

import { clampSurrogateBoundary } from '../../errors/redaction'
import { parseDataUrl } from '../../wire/dataUrl'
import {
  DEFAULT_IMAGE_REQUEST_TIMEOUT_MS,
  type ImageGenerationSubmitInput,
  type ImageGenerationTransport
} from '../image/imageGenerationModel'
import { createAbortError, isTerminalHttpStatus, uint8ToBase64, waitWithSignal } from '../image/transportUtils'

export const DEFAULT_MODELSCOPE_BASE_URL = 'https://api-inference.modelscope.cn'
const DEFAULT_MODELSCOPE_TIMEOUT_MS = 30 * 60 * 1000

export class ModelscopeApiError extends Error {
  constructor(
    message: string,
    public statusCode: number
  ) {
    super(message)
    this.name = 'ModelscopeApiError'
  }
}

export class ModelscopeTaskFailedError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'ModelscopeTaskFailedError'
  }
}

export type ModelscopeTaskStatus = 'PENDING' | 'RUNNING' | 'SUCCEED' | 'FAILED'

export interface ModelscopeTaskResult {
  task_id?: string
  task_status: ModelscopeTaskStatus
  output_images?: string[]
  message?: string
}

export interface ModelscopeTransportSettings {
  apiKey: string
  baseURL?: string
  /** Proxy-aware fetch from provider settings; falls back to global `fetch` when unset. */
  fetch?: FetchFunction
  /** Default request timeout when per-request timeout is omitted (ms). */
  defaultTimeoutMs?: number
}

class ModelscopeTransport implements ImageGenerationTransport {
  private apiKey: string
  private baseURL: string
  private fetch?: FetchFunction
  private defaultTimeoutMs: number

  constructor(settings: ModelscopeTransportSettings) {
    this.apiKey = settings.apiKey
    this.baseURL = settings.baseURL || DEFAULT_MODELSCOPE_BASE_URL
    this.fetch = settings.fetch
    this.defaultTimeoutMs = settings.defaultTimeoutMs ?? DEFAULT_MODELSCOPE_TIMEOUT_MS
  }

  async submit(input: ImageGenerationSubmitInput): Promise<{ taskId?: string; imageUrls?: string[] }> {
    const bag = input.providerParams ?? {}

    const body: Record<string, unknown> = {
      model: input.modelId,
      prompt: input.prompt ?? ''
    }

    if (input.size) body.size = input.size

    const firstFile = input.files?.[0]
    if (firstFile) {
      if (firstFile.type === 'url') {
        body.image_url = firstFile.url
      } else if (typeof firstFile.data === 'string') {
        const parsed = parseDataUrl(firstFile.data)
        body.image_url = parsed ? firstFile.data : `data:${firstFile.mediaType || 'image/png'};base64,${firstFile.data}`
      } else {
        body.image_url = `data:${firstFile.mediaType || 'image/png'};base64,${uint8ToBase64(firstFile.data)}`
      }
    }

    if (typeof bag.numInferenceSteps === 'number') body.steps = bag.numInferenceSteps
    if (typeof bag.guidanceScale === 'number') body.guidance = bag.guidanceScale
    if (typeof bag.negativePrompt === 'string' && bag.negativePrompt) body.negative_prompt = bag.negativePrompt
    if (input.seed !== undefined) body.seed = input.seed

    const response = await this.request<{ task_id: string }>(`/v1/images/generations`, 'POST', body, {
      timeout: input.requestTimeoutMs ?? DEFAULT_IMAGE_REQUEST_TIMEOUT_MS,
      signal: input.signal,
      extraHeaders: { 'X-ModelScope-Async-Mode': 'true' }
    })

    return { taskId: response.task_id }
  }

  async poll(
    taskId: string,
    options: { signal?: AbortSignal; onProgress?: (progress: number) => void }
  ): Promise<string[]> {
    const result = await this.pollTaskResult(taskId, options)
    return result.output_images ?? []
  }

  private async pollTaskResult(
    taskId: string,
    options?: {
      interval?: number
      maxAttempts?: number
      onProgress?: (progress: number) => void
      signal?: AbortSignal
    }
  ): Promise<ModelscopeTaskResult> {
    const { interval, maxAttempts = 120, signal } = options || {}
    const maxTransientRetries = 10
    let attempts = 0
    let transientRetries = 0
    const startTime = Date.now()

    while (attempts < maxAttempts) {
      if (signal?.aborted) {
        throw createAbortError('Task polling aborted')
      }

      try {
        const result = await this.request<ModelscopeTaskResult>(
          `/v1/tasks/${encodeURIComponent(taskId)}`,
          'GET',
          undefined,
          {
            timeout: 10000,
            signal,
            extraHeaders: { 'X-ModelScope-Task-Type': 'image_generation' }
          }
        )
        transientRetries = 0

        if (result.task_status === 'SUCCEED') return result
        if (result.task_status === 'FAILED') {
          throw new ModelscopeTaskFailedError(result.message || 'Task failed')
        }
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw createAbortError('Task polling aborted')
        }
        if (error instanceof ModelscopeTaskFailedError) {
          throw error
        }
        if (error instanceof ModelscopeApiError && isTerminalHttpStatus(error.statusCode)) {
          throw error
        }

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
        throw new ModelscopeApiError(`ModelScope API error: ${response.status} - ${errorText}`, response.status)
      }
      return (await response.json()) as T
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        if (externallyAborted) throw createAbortError('ModelScope API request aborted')
        throw new Error(`ModelScope API request timeout after ${timeout / 1000}s`)
      }
      throw error
    } finally {
      clearTimeout(timeoutId)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

export function createModelscopeTransport(settings: ModelscopeTransportSettings): ModelscopeTransport {
  return new ModelscopeTransport(settings)
}

export type { ModelscopeTransport }
