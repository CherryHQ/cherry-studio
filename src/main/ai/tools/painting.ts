/**
 * Image generation/editing core — runtime-agnostic.
 *
 * Single source of truth for producing an image from a prompt and optional image references, shared by the
 * AI-SDK builtin tool (`generate_image`) and the Claude Code in-process MCP
 * bridge. Both runtimes are thin wrappers over `generateImageFromPrompt`; the
 * painting model is resolved from the `feature.paintings.default_model_id` preference,
 * and generation is delegated to `AiService.generateImage`, which owns
 * provider/model resolution, vendor param mapping, the sync + async-job
 * transports, and FileEntry persistence.
 *
 * Mirrors `webLookup`: a failed generation returns `{ error }` (a model-facing
 * note) instead of throwing, so the surrounding agentic loop keeps running. A
 * cancellation (aborted signal) is the exception — it rethrows, so it
 * propagates as the cancellation it is rather than a retryable error.
 */

import { APICallError, RetryError } from 'ai'
import * as z from 'zod'

import { application } from '@application'
import { buildParamsSchema, type ParamValues } from '@cherrystudio/provider-registry'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { loggerService } from '@logger'
import { isImageResponseContractError } from '@main/ai/imageResponseContractError'
import { normalizeAspectRatio } from '@main/ai/utils/aiSdkNativeBindings'
import { isAbortError } from '@main/utils/error'
import type { GenerateImageOutput } from '@shared/ai/builtinTools'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { AssistantSettings } from '@shared/data/types/assistant'
import {
  type ImageGenerationMode,
  type ImageGenerationSupport,
  parseUniqueModelId,
  type UniqueModelId
} from '@shared/data/types/model'

import {
  type GenerateImageToolInput,
  editInputImageLimit,
  limitGenerateImageInputIds,
  validateGenerateImageAnimationInput
} from './generateImageTool'

const logger = loggerService.withContext('Painting')

export const GENERATE_IMAGE_TITLE = 'Generate image'
export const GENERATE_IMAGE_DESCRIPTION = `Generate or edit an image with the user's painting model. Pass image_ids only for edits; needs a configured model. Describe the actual output using the returned metadata and warnings; do not infer animation or frame timing from the request.`

/**
 * A failed generation must be distinguishable from "ran fine, produced files":
 * success returns the file array (matching `generateImageOutputSchema`); failure
 * returns `{ error }` carrying a model-facing note.
 */
export const paintingErrorSchema = z.object({ error: z.string() })
export type PaintingError = z.infer<typeof paintingErrorSchema>
export type PaintingResult = GenerateImageOutput | PaintingError

/** Transient failure (provider/network hiccup) — a retry can succeed. */
export const PAINTING_ERROR_NOTE = 'Image generation failed (provider error); retry or inform the user.'

/**
 * Permanent provider rejection (e.g. HTTP 422 invalid request): repeating the same request fails
 * identically, so the note must steer away from a retry loop.
 */
export const PAINTING_NON_RETRYABLE_ERROR_NOTE =
  'Image generation failed (non-retryable provider error); do not retry — inform the user.'

/**
 * The provider answered but returned no usable image. It may already have been billed, so the model
 * must not retry on its own — it should tell the user instead.
 */
export const PAINTING_UNUSABLE_RESPONSE_NOTE =
  'Image generation returned no usable image. The request may already have been billed, so do not retry automatically; inform the user.'

/**
 * Permanent failure: no painting model is configured. Retrying can never succeed until the user picks
 * one, so the note must steer away from a retry loop.
 */
export const PAINTING_MODEL_NOT_CONFIGURED_NOTE =
  'No painting model is configured. Tell the user to pick one in Settings > Default Model; do not retry — it cannot succeed until then.'

export const PAINTING_EDIT_NOT_SUPPORTED_NOTE =
  "The configured painting model can't edit images. Tell the user to choose an edit-capable painting model; do not retry with this model."

export const PAINTING_GENERATE_NOT_SUPPORTED_NOTE =
  "The configured painting model can't generate a new image without input images. Ask for image references or tell the user to choose a generation-capable painting model."

export const PAINTING_GEOMETRY_UNSUPPORTED_NOTE =
  "The assistant's saved default image geometry is not supported by the configured model or mode. Tell the user to change or clear it in the composer; do not retry."

export const PAINTING_INPUT_IMAGE_ERROR_NOTE =
  'One or more image references could not be read as images. Ask the user for valid generated-image FileEntry ids.'

export interface ConfiguredPaintingModel {
  uniqueModelId: UniqueModelId
  support: ImageGenerationSupport | null
}

export function isPaintingError(output: PaintingResult): output is PaintingError {
  // Success is always the file array; the error object is the only non-array shape.
  return !Array.isArray(output)
}

/** Both runtimes report artifact facts and unmet requirements through the same model-facing text. */
export function paintingModelOutput(output: PaintingResult): { type: 'text'; value: string } {
  if (isPaintingError(output)) {
    return { type: 'text', value: output.error }
  }
  if (output.length === 0) {
    return { type: 'text', value: 'Image generation returned no images.' }
  }
  const list = output.map((file) => {
    const metadata = file.metadata
    const details = metadata
      ? `${metadata.format}, ${metadata.frameCount} frame(s)${metadata.frameDurationsMs ? `, frame durations (ms): ${metadata.frameDurationsMs.join(', ')}` : ''}`
      : 'format, animation and frame timing unverified; do not claim animation or frame timing'
    return `${file.name} (${file.id}): ${details}${file.warning ? `. Warning: ${file.warning}` : ''}`
  })
  return { type: 'text', value: `Generated ${output.length} image(s):\n${list.join('\n')}` }
}

async function inspectGeneratedImage(
  file: { id: string; name: string },
  input: GenerateImageToolInput,
  signal?: AbortSignal
): Promise<GenerateImageOutput[number]> {
  try {
    signal?.throwIfAborted()
    const { content } = await application.get('FileManager').read(file.id, { encoding: 'base64' })
    signal?.throwIfAborted()
    const sharp = (await import('sharp')).default
    signal?.throwIfAborted()
    const detected = await sharp(Buffer.from(content, 'base64'), { animated: true }).metadata()
    signal?.throwIfAborted()
    const metadata = {
      format: detected.format,
      frameCount: detected.pages ?? 1,
      ...(detected.delay && { frameDurationsMs: detected.delay })
    }
    const mismatch =
      input.outputFormat === 'gif' &&
      (metadata.format !== 'gif' ||
        metadata.frameCount < 2 ||
        (input.frameCount != null && input.frameCount !== metadata.frameCount) ||
        (input.frameDurationMs != null &&
          (!detected.delay?.length || detected.delay.some((delay) => delay !== input.frameDurationMs))))
    return {
      id: file.id,
      name: file.name,
      metadata,
      ...(mismatch && {
        warning:
          'The requested GIF animation settings were not met. Report the actual metadata; do not automatically retry this paid request.'
      })
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    logger.warn('Failed to inspect generated image metadata', { id: file.id, error })
    return {
      id: file.id,
      name: file.name,
      warning:
        'Image metadata could not be verified. Do not claim animation or frame timing; do not automatically retry this paid request.'
    }
  }
}

export function resolveConfiguredPaintingModel(): ConfiguredPaintingModel | null {
  const uniqueModelId = application
    .get('PreferenceService')
    .get('feature.paintings.default_model_id') as UniqueModelId | null
  if (!uniqueModelId) return null

  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  try {
    modelService.getByKey(providerId, modelId)
  } catch (error) {
    if (isDataApiNotFoundError(error)) return null
    throw error
  }

  return {
    uniqueModelId,
    support: providerRegistryService.getImageGenerationSupport(providerId, modelId)
  }
}

function resolveMode(input: GenerateImageToolInput): ImageGenerationMode {
  return input.image_ids && input.image_ids.length > 0 ? 'edit' : 'generate'
}

function extractParamValues(
  input: GenerateImageToolInput,
  support: ImageGenerationSupport | null,
  mode: ImageGenerationMode,
  geometryDefault?: AssistantSettings['imageGenerationGeometry']
): { params: ParamValues } | PaintingError {
  const supports = support?.modes[mode]?.supports
  const candidate: Record<string, unknown> = {}
  const explicitGeometry = ['size', 'aspectRatio', 'customSize', 'imageResolution'].some((key) => {
    const value = input[key as keyof GenerateImageToolInput]
    return value !== undefined && value !== null && value !== ''
  })
  if (geometryDefault && !explicitGeometry) {
    const key = 'aspectRatio' in geometryDefault ? 'aspectRatio' : 'size'
    const value =
      key === 'aspectRatio' && 'aspectRatio' in geometryDefault
        ? geometryDefault.aspectRatio
        : 'size' in geometryDefault
          ? geometryDefault.size
          : ''
    const spec = supports?.[key]
    const ratio = key === 'aspectRatio' ? normalizeAspectRatio(value) : undefined
    if (
      spec?.type !== 'enum' ||
      !spec.options.includes(value) ||
      (key === 'aspectRatio' && (!ratio || ratio.split(':').some((side) => Number(side) <= 0)))
    ) {
      return { error: PAINTING_GEOMETRY_UNSUPPORTED_NOTE }
    }
    candidate[key] = value
  }
  if (!supports) return { params: {} }
  for (const key of Object.keys(supports)) {
    const value = input[key as keyof GenerateImageToolInput]
    if (value !== undefined && value !== null && value !== '') candidate[key] = value
  }

  const parsed = buildParamsSchema(support, mode).parse(candidate)
  const regularEntries = Object.entries(supports).flatMap(([key, spec]) => {
    const value = parsed[key]
    if (value === undefined || (spec.type === 'size' && spec.pairedEnumKey)) return []
    return [[key, value]]
  })
  const pairedSizeEntries = Object.entries(supports).flatMap(([key, spec]) => {
    const value = parsed[key]
    if (value === undefined || spec.type !== 'size' || !spec.pairedEnumKey) return []
    return [[spec.pairedEnumKey, value]]
  })
  return { params: Object.fromEntries([...regularEntries, ...pairedSizeEntries]) }
}

const MAX_ERROR_CHAIN_DEPTH = 10

/** The SDK retry wrapper keeps the final attempt in `lastError`, not `cause`. */
function isNonRetryableProviderError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < MAX_ERROR_CHAIN_DEPTH && current instanceof Error; depth++) {
    if (APICallError.isInstance(current)) return current.isRetryable === false
    current = RetryError.isInstance(current) ? current.lastError : current.cause
  }
  return false
}

async function resolveInputImages(
  imageIds: readonly string[],
  support: ConfiguredPaintingModel['support']
): Promise<string[]> {
  const ids = limitGenerateImageInputIds(imageIds, editInputImageLimit(support))
  return Promise.all(
    ids.map(async (id) => {
      const { content, mime } = await application.get('FileManager').read(id, { encoding: 'base64' })
      if (!mime.startsWith('image/')) throw new Error(`FileEntry ${id} is not an image`)
      return `data:${mime};base64,${content}`
    })
  )
}

export async function generateImageFromPrompt(
  input: GenerateImageToolInput,
  signal?: AbortSignal,
  configuredModel: ConfiguredPaintingModel | null = resolveConfiguredPaintingModel(),
  geometryDefault?: AssistantSettings['imageGenerationGeometry']
): Promise<PaintingResult> {
  if (!configuredModel) return { error: PAINTING_MODEL_NOT_CONFIGURED_NOTE }

  const inputError = validateGenerateImageAnimationInput(input)
  if (inputError) return { error: inputError }

  const { uniqueModelId, support } = configuredModel
  const mode = resolveMode(input)
  if ((mode === 'edit' && !support?.modes.edit) || (mode === 'generate' && support && !support.modes.generate)) {
    return { error: mode === 'edit' ? PAINTING_EDIT_NOT_SUPPORTED_NOTE : PAINTING_GENERATE_NOT_SUPPORTED_NOTE }
  }

  const paramValues = extractParamValues(input, support, mode, geometryDefault)
  if ('error' in paramValues) return paramValues

  let inputImages: string[] | undefined
  if (mode === 'edit') {
    try {
      inputImages = await resolveInputImages(input.image_ids ?? [], support)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      logger.warn('Failed to resolve generate_image input images', { error })
      return { error: PAINTING_INPUT_IMAGE_ERROR_NOTE }
    }
  }

  try {
    const { files } = await application.get('AiService').generateImage({
      uniqueModelId,
      prompt: input.prompt,
      mode,
      ...(inputImages && { inputImages }),
      paramValues: paramValues.params,
      // `manual` (confirmed no ref backing): this builtin tool's output only lives
      // in the tool-call part's text result — it is never emitted as a `file` part,
      // so `extractChatMessageFileEntryIds` skips it and none of the *_file_ref
      // tables register it. Auto-reclaiming it would unrecoverably delete images
      // still shown in chat history. Tracked in #17169: once the output is
      // registered as a chat_message ref upstream, flip to 'delete_when_unreferenced'.
      cleanupPolicy: 'manual',
      requestOptions: signal ? { signal } : undefined
    })
    signal?.throwIfAborted()
    const output: GenerateImageOutput = []
    for (const file of files) output.push(await inspectGeneratedImage(file, input, signal))
    return output
  } catch (error) {
    // A cancellation isn't a provider failure — rethrow so it propagates instead of looking like a
    // retryable error that keeps the tool loop running after the request was already aborted.
    if (signal?.aborted || isAbortError(error)) throw error
    logger.error('AiService.generateImage failed', error as Error, { uniqueModelId })
    if (isImageResponseContractError(error)) return { error: PAINTING_UNUSABLE_RESPONSE_NOTE }
    if (isNonRetryableProviderError(error)) return { error: PAINTING_NON_RETRYABLE_ERROR_NOTE }
    return { error: PAINTING_ERROR_NOTE }
  }
}
