/**
 * Language→image adapter for Gemini "chat 出图" models on the Vercel AI
 * Gateway (`gateway` provider).
 *
 * Gemini image models (`gemini-3-pro-image`, `gemini-2.5-flash-image`, …) have
 * no dedicated image endpoint — they emit images through the language
 * `generateContent` API with `responseModalities: ['IMAGE']`. `@ai-sdk/google`
 * hides this behind an internal `ImageModelV3` adapter
 * (`GoogleGenerativeAIImageModel.doGenerateGemini`), but `@ai-sdk/gateway`'s
 * `imageModel()` is a thin proxy to the gateway's `/image-model` route, which
 * rejects these models as "a language model, not an image model".
 *
 * This file ports that same adapter, wrapping the gateway's own
 * `languageModel()` (the only thing that speaks the gateway protocol) instead
 * of Google's. The aihubmix / cherryin meta-providers solve the equivalent
 * problem by pointing a real `@ai-sdk/google` provider at their Google-native
 * endpoint — the gateway has no such endpoint, so it needs this.
 */
import type { ImageModelV3, ImageModelV3CallOptions, JSONValue, LanguageModelV3 } from '@ai-sdk/provider'
import { convertToBase64 } from '@ai-sdk/provider-utils'

const GATEWAY_GOOGLE_IMAGE_PROVIDER = 'gateway.google.image' as const

type ImageReferenceType = 'BASE_IMAGE' | 'MASK'
type UserContentPart =
  | { type: 'text'; text: string }
  | {
      type: 'file'
      data: string | Uint8Array | URL
      mediaType: string
      providerOptions?: { google: { imageMetadata: { referenceType: ImageReferenceType } } }
    }

/** Nano Banana 3 is the only Gemini image model that accepts a hard mask. */
function isNanoBanana3Model(modelId: string): boolean {
  return /^(?:google\/)?gemini-nano-banana-3(?:$|-)/i.test(modelId)
}

function normalizeImageBackground(value: unknown): 'TRANSPARENT' | 'OPAQUE' | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.toUpperCase()
  return normalized === 'TRANSPARENT' || normalized === 'OPAQUE' ? normalized : undefined
}

function normalizeImageTask(task: unknown, outputFormat: unknown): 'UPSCALE' | 'SVG_LAYERING' | undefined {
  const normalized = typeof task === 'string' ? task.toUpperCase() : undefined
  if (normalized === 'UPSCALE' || normalized === 'SVG_LAYERING') return normalized
  return typeof outputFormat === 'string' && outputFormat.toLowerCase() === 'svg' ? 'SVG_LAYERING' : undefined
}

function toFilePart(file: NonNullable<ImageModelV3CallOptions['mask']>, referenceType?: ImageReferenceType) {
  const providerOptions = referenceType ? { providerOptions: { google: { imageMetadata: { referenceType } } } } : {}
  const part: UserContentPart =
    file.type === 'url'
      ? { type: 'file', data: new URL(file.url), mediaType: 'image/*', ...providerOptions }
      : {
          type: 'file',
          data: typeof file.data === 'string' ? file.data : new Uint8Array(file.data),
          mediaType: file.mediaType,
          ...providerOptions
        }
  return part
}

/**
 * Gemini image models and Nano Banana aliases use the language API.
 * Imagen remains on Gateway's native image route.
 */
export function isGatewayGeminiImageModel(modelId: string): boolean {
  const normalized = modelId.replace(/^google\//i, '').toLowerCase()
  return (
    (normalized.startsWith('gemini-') && normalized.includes('image')) ||
    /^(?:gemini-)?nano-banana(?:-|$)/.test(normalized)
  )
}

/**
 * Wrap a gateway `LanguageModelV3` as an `ImageModelV3` that drives image
 * generation through the language API with `responseModalities: ['IMAGE']`.
 */
export function createGatewayGeminiImageModel(languageModel: LanguageModelV3, modelId: string): ImageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: GATEWAY_GOOGLE_IMAGE_PROVIDER,
    modelId,
    // Gemini returns a single image per generateContent call.
    maxImagesPerCall: 1,
    async doGenerate(options: ImageModelV3CallOptions) {
      const { prompt, n, size, aspectRatio, seed, files, mask, providerOptions, headers, abortSignal } = options
      const warnings: Awaited<ReturnType<ImageModelV3['doGenerate']>>['warnings'] = []

      if (mask != null && !isNanoBanana3Model(modelId)) {
        // Gemini edits via full-image prompts, not masks. Match @ai-sdk/google,
        // which rejects mask-based editing outright rather than ignoring it.
        throw new Error('Gemini image models do not support mask-based image editing.')
      }
      if (mask != null && (files == null || files.length === 0)) {
        throw new Error('Nano Banana 3 mask-based image editing requires a base image file.')
      }
      if (n != null && n > 1) {
        warnings.push({
          type: 'unsupported',
          feature: 'n',
          details: 'Gemini image models generate a single image per call. Extra images were not requested.'
        })
      }
      if (size != null) {
        warnings.push({
          type: 'unsupported',
          feature: 'size',
          details: 'This model does not support `size`. Use `aspectRatio` instead.'
        })
      }

      // Augment only the `google` namespace; keep every other caller option
      // (e.g. `gateway` routing: order/only/BYOK) intact, and deep-merge
      // imageConfig so an existing imageSize survives an added aspectRatio.
      const { gateway: rawGateway, ...otherProviderOptions } = providerOptions ?? {}
      const { imageResolution, background, outputFormat, ...gateway } = (rawGateway ?? {}) as Record<string, JSONValue>
      const existingGoogle = (providerOptions?.google ?? {}) as Record<string, JSONValue>
      const rawImageConfig = (existingGoogle.imageConfig ?? {}) as Record<string, JSONValue>
      const task = normalizeImageTask(rawImageConfig.task, outputFormat)
      // UPSCALE works from the source image alone: no text prompt, no aspectRatio.
      const isUpscale = task === 'UPSCALE'
      const existingImageConfig = { ...rawImageConfig }
      if (isUpscale) delete existingImageConfig.aspectRatio
      const imageBackground = normalizeImageBackground(rawImageConfig.background ?? background)
      const imageConfig: Record<string, JSONValue> = {
        ...(typeof imageResolution === 'string' && imageResolution !== 'auto' ? { imageSize: imageResolution } : {}),
        ...existingImageConfig,
        ...(aspectRatio && !isUpscale ? { aspectRatio } : {}),
        ...(imageBackground ? { background: imageBackground } : {}),
        ...(task ? { task } : {})
      }
      const google: Record<string, JSONValue> = {
        ...existingGoogle,
        responseModalities: task === 'SVG_LAYERING' ? ['TEXT', 'IMAGE'] : ['IMAGE'],
        ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {})
      }

      // Build the user turn: prompt text + any input images (editing support).
      // A Nano Banana 3 hard mask tags the first image as BASE_IMAGE and appends the MASK.
      const userContent: UserContentPart[] = []
      if (prompt != null && !isUpscale) {
        userContent.push({ type: 'text', text: prompt })
      }
      files?.forEach((file, index) => {
        userContent.push(toFilePart(file, mask != null && index === 0 ? 'BASE_IMAGE' : undefined))
      })
      if (mask != null) {
        userContent.push(toFilePart(mask, 'MASK'))
      }

      const result = await languageModel.doGenerate({
        prompt: [{ role: 'user', content: userContent }],
        ...(seed != null ? { seed } : {}),
        ...(headers ? { headers } : {}),
        ...(abortSignal ? { abortSignal } : {}),
        providerOptions: {
          ...otherProviderOptions,
          ...(Object.keys(gateway).length > 0 ? { gateway } : {}),
          google
        }
      })

      const images: string[] = []
      for (const part of result.content) {
        if (part.type === 'file' && part.mediaType.startsWith('image/')) {
          images.push(convertToBase64(part.data))
        }
      }

      return {
        images,
        warnings,
        response: {
          timestamp: new Date(),
          modelId,
          headers: result.response?.headers ?? {}
        }
      }
    }
  }
}
