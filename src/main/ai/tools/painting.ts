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

import * as z from 'zod'

import { application } from '@application'
import { buildParamsSchema, MODALITY, type ParamValues } from '@cherrystudio/provider-registry'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { loggerService } from '@logger'
import { isImageResponseContractError } from '@main/ai/imageResponseContractError'
import { t } from '@main/i18n'
import { isAbortError } from '@main/utils/error'
import type { GenerateImageOutput } from '@shared/ai/builtinTools'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import {
  type ImageGenerationMode,
  type ImageGenerationSupport,
  parseUniqueModelId,
  type UniqueModelId
} from '@shared/data/types/model'

import { type PaintingModelSupport, validateImageInputs } from '../provider/imageInputCapabilities'
import { type GenerateImageToolInput, editInputImageLimit } from './generateImageTool'

const logger = loggerService.withContext('Painting')

export const GENERATE_IMAGE_DESCRIPTION = `Generate or edit an image with the user's painting model. Always supply the source in image_ids for edits or reference-based requests. Report failures to the user. Never retry without the source.`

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

export const PAINTING_GENERATE_NOT_SUPPORTED_NOTE =
  "The configured painting model can't generate a new image without input images. Ask for image references or tell the user to choose a generation-capable painting model."

export const PAINTING_INPUT_IMAGE_ERROR_NOTE =
  'One or more image references could not be read as images. Ask the user for valid image references. Do not retry without the images.'

export interface ConfiguredPaintingModel {
  uniqueModelId: UniqueModelId
  support: PaintingModelSupport | null
  acceptsImageInputs?: boolean
}

export function isPaintingError(output: PaintingResult): output is PaintingError {
  // Success is always the file array; the error object is the only non-array shape.
  return !Array.isArray(output)
}

/** Shared model-output projection: an error renders its note; success renders a one-line summary. */
export function paintingModelOutput(output: PaintingResult): { type: 'text'; value: string } {
  if (isPaintingError(output)) {
    return { type: 'text', value: output.error }
  }
  if (output.length === 0) {
    return { type: 'text', value: 'Image generation returned no images.' }
  }
  const list = output.map((file) => `${file.name} (${file.id})`).join(', ')
  return { type: 'text', value: `Generated ${output.length} image(s): ${list}` }
}

export function resolveConfiguredPaintingModel(): ConfiguredPaintingModel | null {
  const uniqueModelId = application
    .get('PreferenceService')
    .get('feature.paintings.default_model_id') as UniqueModelId | null
  if (!uniqueModelId) return null

  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  let model
  try {
    model = modelService.getByKey(providerId, modelId)
  } catch (error) {
    if (isDataApiNotFoundError(error)) return null
    throw error
  }

  return {
    uniqueModelId,
    acceptsImageInputs: model.inputModalities?.includes(MODALITY.IMAGE) ?? false,
    support: providerRegistryService.getImageGenerationSupport(providerId, modelId)
  }
}

function resolveMode(input: GenerateImageToolInput, support: PaintingModelSupport | null): ImageGenerationMode {
  return input.image_ids?.length && support?.modes.edit ? 'edit' : 'generate'
}

function extractParamValues(
  input: GenerateImageToolInput,
  support: ImageGenerationSupport | null,
  mode: ImageGenerationMode
): ParamValues {
  const supports = support?.modes[mode]?.supports
  if (!supports) return {}

  const candidate: Record<string, unknown> = {}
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
  return Object.fromEntries([...regularEntries, ...pairedSizeEntries])
}

export class ImageReferenceError extends Error {}

type ImageReader = () => Promise<{ content: string; mime: string }>
type ResolveImageReaders = (ids: readonly string[]) => Promise<ImageReader[]>

export function fileEntryImageReader(id: string): ImageReader {
  return () => application.get('FileManager').read(id, { encoding: 'base64' })
}

export async function generateImageFromPrompt(
  input: GenerateImageToolInput,
  signal?: AbortSignal,
  configuredModel: ConfiguredPaintingModel | null = resolveConfiguredPaintingModel(),
  resolveReaders?: ResolveImageReaders
): Promise<PaintingResult> {
  if (!configuredModel) return { error: PAINTING_MODEL_NOT_CONFIGURED_NOTE }

  const { uniqueModelId, support, acceptsImageInputs } = configuredModel
  const ids = input.image_ids ?? []
  if (!validateImageInputs(ids, support, acceptsImageInputs))
    return {
      error: `${t('paintings.input_images_not_supported')} Do not retry or fall back to text-only generation. Ask the user to choose a model that accepts reference images.`
    }
  if (!ids.length && support && !support.modes.generate) return { error: PAINTING_GENERATE_NOT_SUPPORTED_NOTE }
  const mode = resolveMode(input, support)
  let inputImages: string[] | undefined
  if (ids.length) {
    const limit = editInputImageLimit(support)
    if (limit !== undefined && ids.length > limit)
      return {
        error: `This model accepts at most ${limit} reference images. Ask the user which to keep. Do not retry without images.`
      }
    try {
      // Authorize the whole batch before reading any content.
      const readers = resolveReaders ? await resolveReaders(ids) : ids.map(fileEntryImageReader)
      inputImages = await Promise.all(
        readers.map(async (read) => {
          const { content, mime } = await read()
          if (!mime.startsWith('image/')) throw new Error('Expected an image')
          return `data:${mime};base64,${content}`
        })
      )
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      return { error: error instanceof ImageReferenceError ? error.message : PAINTING_INPUT_IMAGE_ERROR_NOTE }
    }
  }

  try {
    const { files } = await application.get('AiService').generateImage({
      uniqueModelId,
      prompt: input.prompt,
      mode,
      ...(inputImages && { inputImages }),
      paramValues: extractParamValues(input, support, mode),
      // `manual` (confirmed no ref backing): this builtin tool's output only lives
      // in the tool-call part's text result — it is never emitted as a `file` part,
      // so `extractChatMessageFileEntryIds` skips it and none of the *_file_ref
      // tables register it. Auto-reclaiming it would unrecoverably delete images
      // still shown in chat history. Tracked in #17169: once the output is
      // registered as a chat_message ref upstream, flip to 'delete_when_unreferenced'.
      cleanupPolicy: 'manual',
      requestOptions: signal ? { signal } : undefined
    })
    return files.map((file) => ({ id: file.id, name: file.name }))
  } catch (error) {
    // A cancellation isn't a provider failure — rethrow so it propagates instead of looking like a
    // retryable error that keeps the tool loop running after the request was already aborted.
    if (signal?.aborted || isAbortError(error)) throw error
    logger.error('AiService.generateImage failed', error as Error, { uniqueModelId })
    return { error: isImageResponseContractError(error) ? PAINTING_UNUSABLE_RESPONSE_NOTE : PAINTING_ERROR_NOTE }
  }
}
