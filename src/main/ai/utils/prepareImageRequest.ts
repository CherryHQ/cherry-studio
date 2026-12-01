import {
  buildImageRequestParamsSchema,
  ImageOperationSchema,
  imageParamsSchema,
  type ParamValues,
  type ImageCapabilityResolution,
  resolveImageCapability
} from '@cherrystudio/provider-registry'
import { loggerService } from '@logger'
import { providerRegistryService } from '@main/data/services/ProviderRegistryService'
import { imageInputSchema } from '@shared/ai/imageInput'
import { createPaintingGenerateError } from '@shared/ai/paintingGenerateError'
import {
  isSeedream5xTargetModel,
  sanitizeSeedreamImageParams,
  validateSeedreamImageParams
} from '@shared/ai/seedreamImageContract'
import { type ImageGenerationSupport, type Model, parseUniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { parseDataUrl } from '@shared/utils/dataUrl'

import type { AiImageRequest, AsInProcess } from '../AiService'
import { resolveImageExecutionTarget } from '../provider/imageExecutionTarget'
import type { AiRequest } from '../types'

const logger = loggerService.withContext('prepareImageRequest')

function applySeedream5xGate(params: ParamValues, model: Model, provider: Provider): ParamValues {
  // Callers can bypass renderer validation, and numImages makes the SDK fan out requests.
  if (isSeedream5xTargetModel(model.presetModelId ?? parseUniqueModelId(model.id).modelId)) {
    if ((provider.presetProviderId ?? provider.id) === 'dmxapi') {
      throw createPaintingGenerateError('REMOTE_ERROR', {
        message: 'Seedream 5.5 is not supported through DMXAPI pending protocol verification'
      })
    }
    const issue = validateSeedreamImageParams(params)
    if (issue === 'size') {
      throw createPaintingGenerateError('REMOTE_ERROR', {
        message:
          'Seedream 5.5 size must be 1K, 1.5K, or 2K, or positive integer WxH dimensions with 921600–4624220 pixels and an aspect ratio between 1:16 and 16:1; use only one size source'
      })
    }
    if (issue === 'background-format') {
      throw createPaintingGenerateError('REMOTE_ERROR', {
        message: 'Seedream 5.5 transparent background requires PNG output'
      })
    }
    return sanitizeSeedreamImageParams(params)
  }
  return params
}

/** Resolve capability and protocol before credentials or other execution side effects. */
export function prepareImageExecution(request: AsInProcess<AiImageRequest>, provider: Provider, model: Model) {
  const support = providerRegistryService.getImageGenerationSupport(provider.id, model.apiModelId ?? model.id)
  return bindImageRequest(request, provider, model, support)
}

function bindImageRequest(
  request: AsInProcess<AiImageRequest>,
  provider: Provider,
  model: Model,
  support: ImageGenerationSupport | null | undefined
) {
  const gatedRequest = {
    ...request,
    paramValues: applySeedream5xGate(request.paramValues, model, provider)
  }
  const { request: normalized, capability } = prepareImageRequest(gatedRequest, support ?? undefined)
  const preparedRequest = { ...gatedRequest, ...normalized }
  const target = resolveImageExecutionTarget(provider, model, normalized.operation, capability)
  if (target.kind === 'unavailable') throw new Error(target.message)
  return { request: preparedRequest, provider, model, target, capability }
}

/** Health checks are callers too: materialize catalog defaults and required inputs before normal preparation. */
export function prepareImageProbe(request: AsInProcess<AiRequest>, provider: Provider, model: Model) {
  const support = providerRegistryService.getImageGenerationSupport(provider.id, model.apiModelId ?? model.id)
  const operation =
    support == null
      ? 'generate'
      : ImageOperationSchema.options.find(
          (operation) => resolveImageCapability(support, operation, false).kind === 'supported'
        )
  if (!operation) throw createPaintingGenerateError('OPERATION_FAILED')
  const resolution = resolveImageCapability(support ?? undefined, operation, false)
  const paramValues: ParamValues = {}
  if (resolution.kind === 'supported') {
    for (const [key, spec] of Object.entries(resolution.capability.supports)) {
      if (typeof spec === 'object' && spec !== null && 'default' in spec && spec.default !== undefined)
        paramValues[key] = spec.default
    }
  }
  const inputCount = resolution.kind === 'supported' ? resolution.capability.inputs.images.min : 0
  return bindImageRequest(
    {
      ...request,
      prompt: 'a red circle',
      operation,
      paramValues,
      inputImages: inputCount > 0 ? Array.from({ length: inputCount }, () => PROBE_IMAGE) : undefined,
      cleanupPolicy: 'delete_when_unreferenced'
    },
    provider,
    model,
    support
  )
}

// Translation APIs require a public URL, so a probe cannot universally substitute inline bytes.
const PROBE_IMAGE = 'https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20250916/ordhsk/1.webp'

/** Main owns validation for both renderer and in-process tool calls. */
export function prepareImageRequest(
  request: Pick<AiImageRequest, 'operation' | 'prompt' | 'paramValues' | 'inputImages' | 'mask'>,
  support: ImageGenerationSupport | undefined
) {
  const parsedOperation = ImageOperationSchema.default('generate').safeParse(request.operation)
  if (!parsedOperation.success) throw createPaintingGenerateError('OPERATION_FAILED')
  const operation = parsedOperation.data
  const resolution = resolveImageCapability(support, operation, Boolean(request.inputImages?.length))
  if (resolution.kind === 'unsupported') {
    logger.warn('Image operation is not declared', { operation })
    throw createPaintingGenerateError('OPERATION_FAILED')
  }

  const prompt = request.prompt.trim()
  const inputImages = request.inputImages?.length ? request.inputImages : undefined
  const imageCount = inputImages?.length ?? 0
  if (request.mask !== undefined && imageCount === 0) throw createPaintingGenerateError('IMAGE_REQUIRED')

  const promptRequired = resolution.kind === 'supported' ? resolution.capability.inputs.prompt === 'required' : true
  if (promptRequired && !prompt) throw createPaintingGenerateError('PROMPT_REQUIRED')

  if (resolution.kind === 'supported') {
    const { images } = resolution.capability.inputs
    if (imageCount < images.min) throw createPaintingGenerateError('EDIT_IMAGE_REQUIRED')
    if (images.max.kind === 'known' && imageCount > images.max.value) {
      throw createPaintingGenerateError('INPUT_IMAGE_LIMIT_EXCEEDED')
    }
    if (imageCount > 0 && images.max.kind === 'unknown') {
      logger.warn('Image input count limit is unknown', { operation })
    }
  } else {
    logger.warn('Image capability is unconfigured; only the canonical input contract can be validated')
    if (operation !== 'generate' && imageCount === 0) throw createPaintingGenerateError('EDIT_IMAGE_REQUIRED')
  }

  for (const image of [...(inputImages ?? []), ...(request.mask === undefined ? [] : [request.mask])]) {
    if (!imageInputSchema.safeParse(image).success) throw createPaintingGenerateError('IMAGE_HANDLE_REQUIRED')
    assertImageMediaType(resolution, parseDataUrl(image)?.mediaType)
  }
  if (
    request.mask !== undefined &&
    resolution.kind === 'supported' &&
    resolution.capability.inputs.mask === 'unsupported'
  ) {
    logger.warn('Image mask is not supported by the selected model', { operation })
    throw createPaintingGenerateError('OPERATION_FAILED')
  }

  const schema =
    resolution.kind === 'supported'
      ? buildImageRequestParamsSchema(resolution.capability)
      : imageParamsSchema.strict().refine((params) => params.aspectRatio !== 'auto', {
          path: ['aspectRatio'],
          message: 'Automatic aspect ratio requires a declared model capability'
        })
  const params = schema.safeParse(request.paramValues)
  if (!params.success) {
    logger.warn('Invalid image parameters', { issues: params.error.issues })
    const error = createPaintingGenerateError('OPERATION_FAILED')
    error.cause = params.error
    throw error
  }

  return {
    request: {
      prompt,
      paramValues: params.data,
      inputImages,
      mask: request.mask,
      operation
    },
    capability: resolution
  }
}

/** Validate known metadata only; URL inputs do not trigger a preflight download. */
export function assertImageMediaType(resolution: ImageCapabilityResolution, mediaType: string | undefined): void {
  if (!mediaType || resolution.kind !== 'supported' || resolution.capability.inputs.mediaTypes.kind !== 'known') return
  if (!resolution.capability.inputs.mediaTypes.values.includes(mediaType.toLowerCase())) {
    logger.warn('Image media type is not supported by the selected model', { mediaType })
    throw createPaintingGenerateError('OPERATION_FAILED')
  }
}
