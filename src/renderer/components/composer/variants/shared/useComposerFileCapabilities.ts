import { useMemo } from 'react'

import { useProviders } from '@renderer/hooks/useProvider'
import { anyFileExt } from '@renderer/utils/file'
import {
  acceptsOpenAIResponsesAudioFile,
  OPENAI_RESPONSES_AUDIO_EXTENSIONS,
  usesOpenAIResponsesAudio
} from '@shared/ai/nativeAudio'
import type { Model } from '@shared/data/types/model'
import { archiveExts, audioExts, documentExts, heifImageExts, imageExts, textExts, videoExts } from '@shared/utils/file'
import { isAudioModel, isVideoModel, isVisionModel } from '@shared/utils/model'

export interface ComposerFileCapabilities {
  canAddImageFile: boolean
  canAddTextFile: boolean
  supportedExts: string[]
  acceptsFile: (file: { ext: string; size: number }) => boolean
}

interface ComposerFileCapabilitiesArgs {
  /** Mentioned models — audio/video support requires ALL of them to qualify. */
  models: Model[]
  /** Model used when no models are mentioned (the assistant/agent model). */
  fallbackModel: Model | undefined
}

const EMPTY_MODELS: Model[] = []

const ALL_FILE_EXTS = [...imageExts, ...audioExts, ...videoExts, ...documentExts, ...textExts, ...archiveExts]
const NON_HEIF_IMAGE_EXTS = imageExts.filter((ext) => !heifImageExts.includes(ext))

// audio/video have no text fallback; HEIF has no OCR fallback yet, so non-vision chat models exclude it.
const MEDIA_INPUT_PREDICATES = {
  audio: isAudioModel,
  video: isVideoModel
} as const satisfies Record<string, (model: Model) => boolean>

function isMultiModelArgs(
  input: Model | undefined | ComposerFileCapabilitiesArgs
): input is ComposerFileCapabilitiesArgs {
  return !!input && Array.isArray((input as ComposerFileCapabilitiesArgs).models)
}

/**
 * Derives which file kinds the composer accepts from the active model(s).
 *
 * The args-object form is the **chat** surface; the bare-model form is the **agent** surface.
 *
 * - **Agent**: attachments are forwarded to the agent runtime as absolute file paths and read
 *   by the agent's own tools, so the model's modality is irrelevant — every file type is
 *   attachable on any active model.
 * - **Chat**: the model consumes files directly. Non-HEIF images always work (sent natively
 *   to a vision model, OCR text otherwise) and documents/text always extract, regardless of
 *   the model. HEIF/HEIC images have no OCR fallback yet, and audio/video have no text
 *   fallback, so they gate on the active model(s) — every mentioned model must qualify, or
 *   (with none mentioned) the fallback.
 */
export function useComposerFileCapabilities(model: Model | undefined): ComposerFileCapabilities
export function useComposerFileCapabilities(args: ComposerFileCapabilitiesArgs): ComposerFileCapabilities
export function useComposerFileCapabilities(
  input: Model | undefined | ComposerFileCapabilitiesArgs
): ComposerFileCapabilities {
  const { providers } = useProviders()
  const isChatSurface = isMultiModelArgs(input)
  const { models, fallbackModel } = isChatSurface ? input : { models: EMPTY_MODELS, fallbackModel: input }

  const selectedModels = models.length ? models : fallbackModel ? [fallbackModel] : []
  const astraProviders = selectedModels.flatMap((model) => {
    const provider = providers.find((candidate) => candidate.id === model.providerId)
    return usesOpenAIResponsesAudio(model, provider) ? [provider?.presetProviderId ?? model.providerId] : []
  })
  const restrictedAudio = astraProviders.length > 0
  // AiHubMix accepts Astra audio, but its Files API cannot host Responses video.
  const restrictedVideo = astraProviders.includes('aihubmix')

  return useMemo(() => {
    // Agent reads attachments from disk by path → all file types, any active model.
    if (!isChatSurface) {
      const enabled = fallbackModel != null
      // The modality lists stay for callers that read them as a catalog (dialog
      // filters, image-paste detection); `anyFileExt` is what lifts the filter.
      return {
        acceptsFile: () => enabled,
        canAddImageFile: enabled,
        canAddTextFile: enabled,
        supportedExts: enabled ? [...ALL_FILE_EXTS, anyFileExt] : []
      }
    }

    const supports = (predicate: (model: Model) => boolean) =>
      models.length > 0 ? models.every(predicate) : fallbackModel ? predicate(fallbackModel) : false
    const vision = supports(isVisionModel)
    const audio = supports(MEDIA_INPUT_PREDICATES.audio)
    const video = !restrictedVideo && supports(MEDIA_INPUT_PREDICATES.video)
    return {
      acceptsFile: (file) => {
        const ext = file.ext.toLowerCase()
        return (
          (vision || !heifImageExts.includes(ext)) &&
          !(restrictedVideo && videoExts.includes(ext)) &&
          (!restrictedAudio || !audioExts.includes(ext) || acceptsOpenAIResponsesAudioFile(file.ext, file.size))
        )
      },
      canAddImageFile: true,
      canAddTextFile: true,
      supportedExts: [
        ...(vision ? imageExts : NON_HEIF_IMAGE_EXTS),
        ...(audio ? (restrictedAudio ? OPENAI_RESPONSES_AUDIO_EXTENSIONS : audioExts) : []),
        ...(video ? videoExts : []),
        ...documentExts,
        ...textExts
      ]
    }
  }, [isChatSurface, models, fallbackModel, restrictedAudio, restrictedVideo])
}
