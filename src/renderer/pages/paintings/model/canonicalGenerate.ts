import { buildParamsSchema } from '@cherrystudio/provider-registry'
import { ipcApi } from '@renderer/ipc'
import { type FileMetadata } from '@renderer/types/file'
import { normalizeImageSize } from '@shared/ai/imageSize'
import {
  createPaintingGenerateError,
  type PaintingFailedDownload,
  PaintingGenerateError
} from '@shared/ai/paintingGenerateError'
import { isSeedream5xTargetModel, sanitizeSeedreamImageParams } from '@shared/ai/seedreamImageContract'
import type { ImageGenerationMode, ImageGenerationSupport } from '@shared/data/types/model'
import { FILE_TYPE } from '@shared/types/file'
import { createFileEntryHandle, getFileTypeByExt } from '@shared/utils/file'

import { isOptionsConfigItem } from '../form/baseConfigItem'
import { imageGenerationToFields } from '../form/imageGenerationToFields'
import { SIZE_PREVIEW_KEYS } from '../form/paintingSize'
import { checkProviderEnabled } from '../utils/checkProviderEnabled'
import { supportsMaskedEditing } from '../utils/paintingMask'
import { validateSeedreamPaintingParams } from '../utils/validateSeedreamPaintingParams'
import { validateSeedreamPaintingProvider } from '../utils/validateSeedreamPaintingProvider'
import { generatePainting } from './generatePainting'
import type { GenerateInput } from './types/generateInput'
import type { PaintingData } from './types/paintingData'

/** Encode raw image bytes as a `data:` URL for the main-process image IPC. */
function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return `data:${mime || 'image/png'};base64,${btoa(binary)}`
}

export interface PaintingGenerationResult {
  failedDownloads?: PaintingFailedDownload[]
  files: FileMetadata[]
  requestedSize?: string
}

function requestedSizeFromParams(params: Record<string, unknown>): string | undefined {
  for (const key of SIZE_PREVIEW_KEYS) {
    const value = params[key]
    if (typeof value === 'string' && value.trim() && value !== 'auto' && value !== 'custom') return value
  }
  return undefined
}

export interface CanonicalGenerateOptions<T extends PaintingData> {
  model?: GenerateInput['model']
  /**
   * Throw a vendor-specific validation error before the generate call
   * fires. Use for cross-field rules that can't fit a single resolver.
   */
  preValidate?: (painting: T) => void
  /**
   * Whether `painting.prompt` must be non-empty. Default `true`. Pass
   * `false` (or a predicate returning `false`) for models that accept
   * empty prompts (ppio image-upscaler / image-eraser /
   * image-remove-background). `preValidate` is responsible for any
   * per-model rule when the standard check is skipped.
   */
  requirePrompt?: boolean | ((painting: T) => boolean)
  /**
   * Registry image-generation support for this model — composes with the
   * central param catalog to validate/coerce `painting.params` (seed
   * string→number, blank→undefined, enum/range bounds) at submit. Threaded in
   * by `paintingPipeline`, which already prefetches it.
   */
  support?: ImageGenerationSupport
  /** Resolved mode for the `support` lookup. Default `'generate'`. */
  mode?: ImageGenerationMode
}

/**
 * Generic painting generate path. Validates/coerces `painting.params` (keyed by
 * canonical names from the registry's `imageGeneration.modes[mode].supports`)
 * via the central catalog (`buildParamsSchema`), then ships the whole canonical
 * bag as `paramValues` to the shared `generatePainting` skeleton. main owns the
 * native-vs-vendor partition (`splitParamValues`) and the per-vendor wire
 * mapping — the renderer stays vendor-agnostic.
 *
 * Empty / undefined / empty-string entries are dropped here (and again in main)
 * so the server applies its own default, except for the Paintings size selection
 * and explicit Seedream 5.5 defaults.
 */
export async function canonicalGenerate<T extends PaintingData>(
  input: GenerateInput<T>,
  options: CanonicalGenerateOptions<T> = {}
): Promise<PaintingGenerationResult> {
  const { painting, provider, abortController } = input

  validateSeedreamPaintingProvider(painting.model, provider)
  validateSeedreamPaintingParams(painting)

  // Vendor-specific cross-field errors first so they take precedence over
  // the generic MISSING_REQUIRED_FIELDS / PROMPT_REQUIRED throws below.
  options.preValidate?.(painting)

  // Only image files count as inputs — the composer can also carry non-image
  // attachments (e.g. a pasted-text `.txt`), which must never be treated/sent as an image.
  const inputImageFiles = (painting.inputFiles ?? []).filter(
    (entry) => getFileTypeByExt(entry.ext ?? '') === FILE_TYPE.IMAGE
  )
  const mode = options.mode ?? (inputImageFiles.length > 0 ? 'edit' : 'generate')
  const maxInputImages = options.support?.modes?.[mode]?.maxInputImages
  if (maxInputImages !== undefined && inputImageFiles.length > maxInputImages) {
    throw createPaintingGenerateError('INPUT_IMAGE_LIMIT_EXCEEDED')
  }
  // Edit-only modes (anything but the text→image `generate` mode) can't run without an
  // input image. Enforce here — on the authoritative prefetched mode + the real input
  // files — so the model never receives invalid input, independent of transient UI state.
  if (mode !== 'generate' && inputImageFiles.length === 0) {
    throw createPaintingGenerateError('EDIT_IMAGE_REQUIRED')
  }

  await checkProviderEnabled(provider)
  const modelId = painting.model
  if (!modelId) throw createPaintingGenerateError('MISSING_REQUIRED_FIELDS')

  const prompt = (painting.prompt ?? '').trim()
  // Upscaling enlarges the input image directly, so it needs no prompt unless the registry says so.
  const promptRequired =
    typeof options.requirePrompt === 'function'
      ? options.requirePrompt(painting)
      : (options.requirePrompt ?? mode !== 'upscale')
  if (promptRequired && !prompt) throw createPaintingGenerateError('PROMPT_REQUIRED')

  // 1. Validate / coerce raw form params through the central catalog. Soft-fail:
  //    a bad / legacy value must never break submit, so fall back to raw params.
  const rawParams = { ...painting.params }
  if (rawParams.size === undefined || rawParams.size === null || rawParams.size === '') {
    const sizeField = imageGenerationToFields(options.support, { mode }).find((field) => field.key === 'size')
    if (sizeField && isOptionsConfigItem(sizeField)) rawParams.size = sizeField.initialValue
  }
  const outputFormat = options.support?.modes?.[mode]?.supports?.outputFormat
  // A generation draft can retain GIF after references select a static-only edit adapter.
  if (rawParams.outputFormat === 'gif' && outputFormat?.type === 'enum' && !outputFormat.options.includes('gif')) {
    delete rawParams.outputFormat
    delete rawParams.frameCount
    delete rawParams.frameDurationMs
  }
  const validated = buildParamsSchema(options.support, mode).safeParse(rawParams)
  const source: Record<string, unknown> = validated.success ? validated.data : rawParams

  // 2. Build the canonical `paramValues` bag: drop blanks (mirrors main's
  //    `splitParamValues` guard — the byte-identical-wire invariant) and the
  //    UI-only `customSize_width`/`customSize_height` companions.
  const paramValues: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'customSize_width' || key === 'customSize_height') continue
    if (value === undefined || value === '' || value === null) continue
    paramValues[key] = value
  }

  // The draft keeps generate-mode picks for toggling back, but upscale endpoints reject
  // them (e.g. Google 400s on `aspectRatio`), so send only what the upscale mode declares.
  const upscaleSupports = mode === 'upscale' ? options.support?.modes?.upscale?.supports : undefined
  if (upscaleSupports) {
    for (const key of Object.keys(paramValues)) {
      if (!(key in upscaleSupports)) delete paramValues[key]
    }
  }

  // GIF sheets have a shared pixel budget; let the API fit frame dimensions automatically.
  if (paramValues.outputFormat === 'gif' && options.support?.modes?.[mode]?.supports?.frameCount) {
    paramValues.size = 'auto'
  }

  // Tier enums must never carry WxH: only canonical size accepts dimensions.
  // Legacy callers without a support block still pair with size.
  const modeDef = options.support?.modes?.[mode] ?? Object.values(options.support?.modes ?? {})[0]
  const customSizeSpec = modeDef?.supports?.customSize
  const pairedKey = customSizeSpec?.type === 'size' ? (customSizeSpec.pairedEnumKey ?? 'size') : 'size'
  if (paramValues[pairedKey] === 'custom') {
    delete paramValues[pairedKey]
    const width = source.customSize_width
    const height = source.customSize_height
    if (typeof width === 'number' && typeof height === 'number') {
      paramValues.size = `${width}x${height}`
    } else {
      delete paramValues.size
    }
  }
  if (typeof paramValues.size === 'string') {
    const normalizedSize = normalizeImageSize(paramValues.size)
    if (normalizedSize === undefined) delete paramValues.size
    else paramValues.size = normalizedSize
  }

  // 4. Pre-fetch attached image bytes (encoded as `data:` URLs for the IPC),
  //    carried separately from `paramValues` — they're encoded files, not form
  //    params. The vendor image-model adapter picks the right edit endpoint.
  const inputImages =
    inputImageFiles.length > 0
      ? await Promise.all(
          inputImageFiles.map(async (entry) => {
            const { content, mime } = await ipcApi.request('file.read', {
              handle: createFileEntryHandle(entry.id),
              options: { mode: 'full', encoding: 'binary' }
            })
            return bytesToDataUrl(content, mime)
          })
        )
      : undefined

  // A mask only applies to an edit of the first input image.
  const mask =
    mode === 'edit' && inputImageFiles.length > 0 && supportsMaskedEditing(modelId, provider, options.model)
      ? painting.maskDataUrl
      : undefined

  const submittedParams = isSeedream5xTargetModel(modelId) ? sanitizeSeedreamImageParams(paramValues) : paramValues
  const requestedSize = requestedSizeFromParams(submittedParams)
  let failedDownloads: PaintingFailedDownload[] | undefined
  try {
    const files = await generatePainting({
      onFailedDownloads: (items) => {
        failedDownloads = items
      },
      provider,
      signal: abortController.signal,
      modelId,
      prompt,
      ...(options.mode && { mode: options.mode }),
      paramValues: submittedParams,
      ...(painting.requestTimeoutMs && { requestTimeoutMs: painting.requestTimeoutMs }),
      ...(inputImages && { inputImages }),
      ...(mask && { mask })
    })
    return { files, requestedSize, ...(failedDownloads && { failedDownloads }) }
  } catch (error) {
    if (error instanceof PaintingGenerateError && error.data?.failedDownloads.length && requestedSize) {
      throw createPaintingGenerateError(error.code, {
        message: error.message,
        presentation: error.presentation,
        severity: error.severity,
        data: { ...error.data, requestedSize }
      })
    }
    throw error
  }
}
