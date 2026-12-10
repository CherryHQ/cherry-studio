import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { OpenAICompatibleImageModel } from '@ai-sdk/openai-compatible'
import type { ImageModelV3, ImageModelV3CallOptions, JSONValue } from '@ai-sdk/provider'
import type { FetchFunction } from '@ai-sdk/provider-utils'
import { withoutTrailingSlash } from '@ai-sdk/provider-utils'
import * as z from 'zod'

import { type CanonicalParamKey, IMAGE_PARAM_CATALOG_KEYS, wireName } from '@cherrystudio/provider-registry'

import { createPaintingGenerateError } from '../../errors/paintingGenerateError'
import { noopLogger, type RuntimeLogger } from '../../host'
import { readErrorMessage } from '../image/readErrorMessage'
import { fileToDataUrl } from '../image/transportUtils'
import { createAihubmixFluxTransport } from './aihubmixFlux'

const AIHUBMIX_IMAGE_PROVIDER = 'aihubmix.image' as const
const AIHUBMIX_GOOGLE_PROVIDER = 'aihubmix.google' as const

type AihubmixMode = 'generate' | 'remix' | 'upscale'

const MODE_TO_CONFIG: Record<AihubmixMode, string> = {
  generate: 'aihubmix_image_generate',
  remix: 'aihubmix_image_remix',
  upscale: 'aihubmix_image_upscale'
}

interface AihubmixImageFile {
  mediaType: string
  data: Uint8Array
  name: string
}

interface AihubmixImageOptions {
  mode?: AihubmixMode
  aspectRatio?: string
  imageSize?: string
  styleType?: string
  renderingSpeed?: string
  numImages?: number
  seed?: string
  negativePrompt?: string
  magicPromptOption?: boolean
  imageWeight?: number
  resemblance?: number
  detail?: number
  imageFiles?: AihubmixImageFile[]
}

export interface CreateAihubmixImageModelOptions {
  baseURL: string
  resolveApiKey: () => string
  headers: () => Record<string, string | undefined>
  fetch?: FetchFunction
  logger?: RuntimeLogger
  fallbackErrorMessage?: string
  remixFallbackErrorMessage?: string
}

function toBlob(file: AihubmixImageFile): Blob {
  return new Blob([file.data as unknown as BlobPart], { type: file.mediaType })
}

function isGoogleImageModel(modelId: string): boolean {
  const normalized = modelId.toLowerCase()
  return (
    normalized.startsWith('imagen-') ||
    (normalized.startsWith('gemini-') && normalized.includes('image')) ||
    /^(?:gemini-)?nano-banana(?:-|$)/.test(normalized)
  )
}

function isGoogleGeminiImageModel(modelId: string): boolean {
  const normalized = modelId.toLowerCase()
  return normalized.startsWith('gemini-') || /^nano-banana(?:-|$)/.test(normalized)
}

function normalizePersonGeneration(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  switch (value.toUpperCase()) {
    case 'ALLOW_ALL':
      return 'allow_all'
    case 'ALLOW_ADULT':
      return 'allow_adult'
    case 'DONT_ALLOW':
      return 'dont_allow'
    default:
      return value
  }
}

function normalizeAspectRatio(value: unknown): `${number}:${number}` | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/^ASPECT_/i, '').replace('_', ':')
  return /^\d+:\d+$/.test(normalized) ? (normalized as `${number}:${number}`) : undefined
}

function aspectRatioToIdeogramV3(value: string | undefined): string | undefined {
  if (!value) return undefined
  return value
    .replace(/^ASPECT_/i, '')
    .replace(/[_:]/g, 'x')
    .toLowerCase()
}

function aspectRatioToIdeogramV1V2(value: string | undefined): string | undefined {
  if (!value) return undefined
  if (/^ASPECT_/i.test(value)) return value
  if (/^\d+:\d+$/.test(value)) return `ASPECT_${value.replace(':', '_')}`
  return value
}

const CANONICAL_KEYS = new Set<string>(IMAGE_PARAM_CATALOG_KEYS)

function wireNameAihubmixBag(
  providerOptions: ImageModelV3CallOptions['providerOptions']
): ImageModelV3CallOptions['providerOptions'] {
  if (!providerOptions?.aihubmix) return providerOptions
  const aihubmix = providerOptions.aihubmix as Record<string, JSONValue>
  const renamed: Record<string, JSONValue> = {}
  for (const [key, value] of Object.entries(aihubmix)) {
    const wireKey = CANONICAL_KEYS.has(key) ? wireName(key as CanonicalParamKey) : key
    renamed[wireKey] = value
  }
  return { ...providerOptions, aihubmix: renamed }
}

function normalizeImageSize(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.toUpperCase()
  return ['512', '1K', '2K', '4K', '8K'].includes(normalized) ? normalized : undefined
}

function normalizeImageBackground(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.toUpperCase()
  return normalized === 'TRANSPARENT' || normalized === 'OPAQUE' ? normalized : undefined
}

function normalizeImageTask(task: unknown, outputFormat: unknown): string | undefined {
  const normalized = typeof task === 'string' ? task.toUpperCase() : undefined
  if (normalized === 'UPSCALE' || normalized === 'SVG_LAYERING') return normalized
  return typeof outputFormat === 'string' && outputFormat.toLowerCase() === 'svg' ? 'SVG_LAYERING' : undefined
}

function withAihubmixGoogleImageOptions(model: ImageModelV3, isGeminiImage: boolean): ImageModelV3 {
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    maxImagesPerCall: model.maxImagesPerCall,
    doGenerate(options) {
      const providerOptions = options.providerOptions ?? {}
      const aihubmixOptions = (providerOptions.aihubmix ?? {}) as Record<string, unknown>
      const openaiOptions = (providerOptions.openai ?? {}) as Record<string, unknown>
      const existingGoogle = (providerOptions.google ?? {}) as Record<string, unknown>
      const rawImageConfig = (existingGoogle.imageConfig ?? {}) as Record<string, unknown>
      const task = normalizeImageTask(
        rawImageConfig.task ?? aihubmixOptions.task ?? openaiOptions.task,
        aihubmixOptions.outputFormat ?? aihubmixOptions.output_format ?? openaiOptions.outputFormat
      )
      // UPSCALE works from the source image alone; an aspectRatio would conflict with it.
      const isUpscale = task === 'UPSCALE'
      const existingImageConfig = { ...rawImageConfig }
      if (isUpscale) delete existingImageConfig.aspectRatio

      const aspectRatio = isUpscale
        ? undefined
        : (options.aspectRatio ??
          normalizeAspectRatio(options.size) ??
          normalizeAspectRatio(
            aihubmixOptions.aspectRatio ?? aihubmixOptions.aspect_ratio ?? openaiOptions.aspectRatio
          ))
      const personGeneration = normalizePersonGeneration(
        aihubmixOptions.personGeneration ?? aihubmixOptions.person_generation ?? openaiOptions.personGeneration
      )
      const imageSize = normalizeImageSize(
        aihubmixOptions.imageResolution ??
          aihubmixOptions.imageSize ??
          aihubmixOptions.image_size ??
          aihubmixOptions.resolution
      )
      const background = normalizeImageBackground(
        rawImageConfig.background ?? aihubmixOptions.background ?? openaiOptions.background
      )

      const googleOptions: Record<string, unknown> = {
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(personGeneration ? { personGeneration } : {}),
        ...existingGoogle
      }

      if (
        isGeminiImage &&
        (aspectRatio || imageSize || background || task || Object.keys(existingImageConfig).length > 0)
      ) {
        googleOptions.imageConfig = {
          ...existingImageConfig,
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(imageSize ? { imageSize } : {}),
          ...(background ? { background } : {}),
          ...(task ? { task } : {})
        }
      }

      return model.doGenerate({
        ...options,
        ...(aspectRatio ? { aspectRatio, size: undefined } : {}),
        ...(isUpscale ? { aspectRatio: undefined } : {}),
        providerOptions: {
          ...providerOptions,
          google: googleOptions as Record<string, JSONValue>
        }
      })
    }
  }
}

const ASYNC_FLUX_MODELS = new Set(['flux-2-flex', 'flux-2-pro', 'flux-kontext-max'])

const DoubaoParamsSchema = z.object({
  size: z.enum(['1K', '2K', '4K', 'auto']).optional().catch(undefined),
  n: z.coerce.number().int().min(1).max(15).optional().catch(undefined),
  seed: z.coerce.number().int().min(-1).max(2147483647).optional().catch(undefined),
  watermark: z.coerce.boolean().optional().catch(undefined),
  sequentialImageGeneration: z.enum(['auto', 'disabled']).optional().catch(undefined),
  maxImages: z.coerce.number().int().min(1).max(15).optional().catch(undefined),
  responseFormat: z.enum(['url', 'base64_json']).catch('url')
})

function isDoubaoSeedreamModel(modelId: string): boolean {
  return modelId.startsWith('doubao-seedream')
}

function buildDoubaoBody(modelId: string, options: ImageModelV3CallOptions): Record<string, unknown> {
  const bag = (options.providerOptions?.aihubmix ?? {}) as Record<string, unknown>
  const parsed = DoubaoParamsSchema.parse({
    size: typeof options.size === 'string' ? options.size : (bag.imageResolution ?? bag.size),
    n: options.n,
    seed: typeof options.seed === 'number' ? options.seed : bag.seed,
    watermark: bag.addWatermark ?? bag.watermark,
    sequentialImageGeneration: bag.sequentialImageGeneration,
    maxImages: bag.maxImages,
    responseFormat: bag.responseFormat
  })

  const body: Record<string, unknown> = {
    model: modelId,
    prompt: options.prompt ?? '',
    response_format: parsed.responseFormat
  }
  if (parsed.size && parsed.size !== 'auto') body.size = parsed.size
  if (parsed.n !== undefined && parsed.n > 1) body.n = parsed.n
  if (parsed.seed !== undefined) body.seed = parsed.seed
  if (parsed.watermark !== undefined) body.watermark = parsed.watermark
  if (parsed.sequentialImageGeneration) {
    body.sequential_image_generation = parsed.sequentialImageGeneration
    if (parsed.maxImages !== undefined) {
      body.sequential_image_generation_options = { max_images: parsed.maxImages }
    }
  }

  const images = (options.files ?? []).map(fileToDataUrl)
  if (images.length === 1) body.image = images[0]
  else if (images.length > 1) body.image = images

  return body
}

function parseOpenAIImageResults(data: any): string[] {
  const items = Array.isArray(data?.data) ? data.data : []
  const urls: string[] = []
  for (const item of items) {
    if (typeof item?.url === 'string') urls.push(item.url)
    else if (typeof item?.b64_json === 'string') urls.push(`data:image/png;base64,${item.b64_json}`)
    else if (typeof item?.base64_json === 'string') urls.push(`data:image/png;base64,${item.base64_json}`)
  }
  return urls
}

export function createAihubmixImageModel(modelId: string, opts: CreateAihubmixImageModelOptions): ImageModelV3 {
  const { baseURL, resolveApiKey, headers, fetch: customFetch } = opts
  const logger = opts.logger ?? noopLogger
  const fallbackErrorMessage = opts.fallbackErrorMessage ?? 'Image generation failed'
  const remixFallbackErrorMessage = opts.remixFallbackErrorMessage ?? fallbackErrorMessage

  const apiRoot = baseURL.replace(/\/v1\/?$/, '')
  const runFetch = (url: string, init: RequestInit) => (customFetch ? customFetch(url, init) : fetch(url, init))

  if (isGoogleImageModel(modelId)) {
    const googleProvider = createGoogleGenerativeAI({
      apiKey: resolveApiKey(),
      baseURL: `${apiRoot}/gemini/v1beta`,
      headers: headers(),
      fetch: customFetch,
      name: AIHUBMIX_GOOGLE_PROVIDER
    })
    return withAihubmixGoogleImageOptions(
      googleProvider.image(modelId, { maxImagesPerCall: 10 }),
      isGoogleGeminiImageModel(modelId)
    )
  }

  const doGenerate = async (
    options: ImageModelV3CallOptions
  ): Promise<Awaited<ReturnType<ImageModelV3['doGenerate']>>> => {
    const bag = (options.providerOptions?.aihubmix ?? {}) as unknown as AihubmixImageOptions
    const mode: AihubmixMode = bag.mode ?? 'generate'
    const prompt = options.prompt ?? ''
    const abortSignal = options.abortSignal
    const currentDate = new Date()

    const wrap = (images: string[]) => ({
      images,
      warnings: [],
      response: { timestamp: currentDate, modelId, headers: {} }
    })

    const aspectRatio = options.aspectRatio ?? (typeof bag.aspectRatio === 'string' ? bag.aspectRatio : undefined)
    const numImages = options.n ?? bag.numImages ?? 1

    if (ASYNC_FLUX_MODELS.has(modelId)) {
      const transport = createAihubmixFluxTransport({
        apiRoot,
        apiKey: resolveApiKey(),
        fetch: customFetch,
        fallbackErrorMessage
      })
      const transportBag: Record<string, unknown> = { ...(bag as Record<string, unknown>) }
      if (typeof aspectRatio === 'string') transportBag.aspect_ratio = aspectRatio
      const { taskId } = await transport.submit({
        modelId,
        prompt,
        n: numImages,
        size: options.size,
        seed: typeof options.seed === 'number' ? options.seed : undefined,
        files: options.files,
        mask: options.mask,
        providerParams: transportBag,
        signal: abortSignal
      })
      const urls = await transport.poll(taskId, { signal: abortSignal })
      return wrap(urls)
    }

    if (modelId === 'V_3') {
      if (mode === 'generate') {
        const formData = new FormData()
        formData.append('prompt', prompt)

        const renderSpeed = bag.renderingSpeed || 'DEFAULT'
        formData.append('rendering_speed', renderSpeed)
        formData.append('num_images', String(numImages))

        const v3Aspect = aspectRatioToIdeogramV3(aspectRatio)
        if (v3Aspect) {
          formData.append('aspect_ratio', v3Aspect)
        }
        if (bag.styleType && bag.styleType !== 'AUTO') {
          formData.append('style_type', bag.styleType)
        } else {
          formData.append('style_type', 'AUTO')
        }
        if (bag.seed) {
          formData.append('seed', bag.seed)
        }
        if (bag.negativePrompt) {
          formData.append('negative_prompt', bag.negativePrompt)
        }
        if (bag.magicPromptOption !== undefined) {
          formData.append('magic_prompt', bag.magicPromptOption ? 'ON' : 'OFF')
        }

        const response = await runFetch(`${apiRoot}/ideogram/v1/ideogram-v3/generate`, {
          method: 'POST',
          headers: { 'Api-Key': resolveApiKey() },
          body: formData,
          signal: abortSignal
        })

        if (!response.ok) {
          const message = await readErrorMessage(response, fallbackErrorMessage)
          logger.error('V3 API error:', { message })
          throw createPaintingGenerateError('REMOTE_ERROR', { message })
        }

        const data = await response.json()
        const items = Array.isArray(data?.data) ? data.data : []
        const urls = items.filter((item: any) => item.url).map((item: any) => item.url)

        return wrap(urls)
      }

      if (mode === 'remix') {
        const file = bag.imageFiles?.[0]
        if (!file) {
          throw createPaintingGenerateError('IMAGE_RETRY_REQUIRED')
        }
        const formData = new FormData()
        formData.append('prompt', prompt)
        formData.append('rendering_speed', bag.renderingSpeed || 'DEFAULT')
        formData.append('num_images', String(numImages))

        const v3Aspect = aspectRatioToIdeogramV3(aspectRatio)
        if (v3Aspect) {
          formData.append('aspect_ratio', v3Aspect)
        }
        if (bag.styleType) {
          formData.append('style_type', bag.styleType)
        }
        if (bag.seed) {
          formData.append('seed', bag.seed)
        }
        if (bag.negativePrompt) {
          formData.append('negative_prompt', bag.negativePrompt)
        }
        if (bag.magicPromptOption !== undefined) {
          formData.append('magic_prompt', bag.magicPromptOption ? 'ON' : 'OFF')
        }
        if (bag.imageWeight) {
          formData.append('image_weight', String(bag.imageWeight))
        }

        formData.append('image', toBlob(file), file.name)

        const response = await runFetch(`${apiRoot}/ideogram/v1/ideogram-v3/remix`, {
          method: 'POST',
          headers: { 'Api-Key': resolveApiKey() },
          body: formData,
          signal: abortSignal
        })

        if (!response.ok) {
          const message = await readErrorMessage(response, remixFallbackErrorMessage)
          logger.error('V3 Remix API error:', { message })
          throw createPaintingGenerateError('REMOTE_ERROR', { message })
        }

        const data = await response.json()
        const items = Array.isArray(data?.data) ? data.data : []
        const urls = items.filter((item: any) => item.url).map((item: any) => item.url)

        return wrap(urls)
      }
    }

    if (mode === 'generate' && isDoubaoSeedreamModel(modelId)) {
      const doubaoBody = buildDoubaoBody(modelId, options)
      const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json' }
      for (const [key, value] of Object.entries(headers())) {
        if (value != null) reqHeaders[key] = value
      }
      const response = await runFetch(`${withoutTrailingSlash(baseURL)}/images/generations`, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(doubaoBody),
        signal: abortSignal
      })
      if (!response.ok) {
        const message = await readErrorMessage(response, 'paintings.generate_failed')
        logger.error('Doubao Seedream API error', { modelId, message })
        throw createPaintingGenerateError('REMOTE_ERROR', { message })
      }
      const data = await response.json()
      return wrap(parseOpenAIImageResults(data))
    }

    if (isDefaultModel(modelId, mode)) {
      const inner = new OpenAICompatibleImageModel(modelId, {
        provider: AIHUBMIX_IMAGE_PROVIDER,
        url: ({ path }: { path: string; modelId: string }) => `${withoutTrailingSlash(baseURL)}${path}`,
        headers,
        fetch: customFetch
      })
      return inner.doGenerate({ ...options, providerOptions: wireNameAihubmixBag(options.providerOptions) })
    }

    let body: string | FormData = ''
    const reqHeaders: Record<string, string> = { 'Api-Key': resolveApiKey() }
    const url = `${apiRoot}/ideogram/${MODE_TO_CONFIG[mode]}`

    const v1v2Aspect = aspectRatioToIdeogramV1V2(aspectRatio)

    if (mode === 'generate') {
      const requestData = {
        image_request: {
          prompt,
          model: modelId,
          aspect_ratio: v1v2Aspect,
          num_images: numImages,
          style_type: bag.styleType,
          seed: bag.seed ? +bag.seed : undefined,
          negative_prompt: bag.negativePrompt || undefined,
          magic_prompt_option: bag.magicPromptOption ? 'ON' : 'OFF'
        }
      }
      body = JSON.stringify(requestData)
      reqHeaders['Content-Type'] = 'application/json'
    } else if (mode === 'remix') {
      const file = bag.imageFiles?.[0]
      if (!file) {
        throw createPaintingGenerateError('IMAGE_RETRY_REQUIRED')
      }
      const form = new FormData()
      const imageRequest: Record<string, any> = {
        prompt,
        model: modelId,
        aspect_ratio: v1v2Aspect,
        image_weight: bag.imageWeight,
        style_type: bag.styleType,
        num_images: numImages,
        seed: bag.seed ? +bag.seed : undefined,
        negative_prompt: bag.negativePrompt || undefined,
        magic_prompt_option: bag.magicPromptOption ? 'ON' : 'OFF'
      }
      form.append('image_request', JSON.stringify(imageRequest))
      form.append('image_file', toBlob(file), file.name)
      body = form
    } else {
      const file = bag.imageFiles?.[0]
      if (!file) {
        throw createPaintingGenerateError('IMAGE_RETRY_REQUIRED')
      }
      const form = new FormData()
      const imageRequest: Record<string, any> = {
        prompt,
        resemblance: bag.resemblance,
        detail: bag.detail,
        num_images: numImages,
        seed: bag.seed ? +bag.seed : undefined,
        magic_prompt_option: bag.magicPromptOption ? 'AUTO' : 'OFF'
      }
      form.append('image_request', JSON.stringify(imageRequest))
      form.append('image_file', toBlob(file), file.name)
      body = form
    }

    const response = await runFetch(url, { method: 'POST', headers: reqHeaders, body, signal: abortSignal })

    if (!response.ok) {
      const message = await readErrorMessage(response, fallbackErrorMessage)
      logger.error('API error:', { message })
      throw createPaintingGenerateError('REMOTE_ERROR', { message })
    }

    const data = await response.json()
    if (data.output) {
      const base64s = data.output.b64_json.map((item: any) => item.bytesBase64)
      return wrap(base64s.map((b64: string) => `data:image/png;base64,${b64}`))
    }
    const items = Array.isArray(data?.data) ? data.data : []
    const urls = items.filter((item: any) => item.url).map((item: any) => item.url)
    const base64s = items.filter((item: any) => item.b64_json).map((item: any) => item.b64_json)

    if (urls.length > 0) {
      return wrap(urls)
    }
    if (base64s.length > 0) {
      return wrap(base64s.map((b64: string) => `data:image/png;base64,${b64}`))
    }
    return wrap([])
  }

  return {
    specificationVersion: 'v3',
    provider: AIHUBMIX_IMAGE_PROVIDER,
    modelId,
    maxImagesPerCall: 10,
    doGenerate
  }
}

const IDEOGRAM_V1_V2_MODELS = new Set(['V_1', 'V_2'])

function isDefaultModel(modelId: string, mode: AihubmixMode): boolean {
  if (mode !== 'generate') {
    return false
  }
  return !IDEOGRAM_V1_V2_MODELS.has(modelId)
}
