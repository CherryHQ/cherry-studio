import { application } from '@application'
import type { FileProcessorFeature, FileProcessorId, PreferenceKeyType } from '@shared/data/preference/preferenceTypes'
import {
  FILE_PROCESSOR_LOCAL_MODEL,
  type FileProcessorMerged,
  PRESETS_FILE_PROCESSORS
} from '@shared/data/presets/fileProcessing'

import { LocalOcrModelNotDownloadedError } from '../errors'
import { processorRegistry } from '../processors/registry'
import { resolveDefaultImageToTextProcessor } from './defaultImageToTextProcessor'

const DEFAULT_PROCESSOR_KEY_BY_FEATURE = {
  document_to_markdown: 'feature.file_processing.default_document_to_markdown',
  image_to_text: 'feature.file_processing.default_image_to_text'
} as const satisfies Record<FileProcessorFeature, PreferenceKeyType>

function getFileProcessorById(processorId: FileProcessorId) {
  const processor = PRESETS_FILE_PROCESSORS.find((item) => item.id === processorId)

  if (!processor) {
    throw new Error(`File processor not found: ${processorId}`)
  }

  return processor
}

export function getFileProcessorConfigById(processorId: FileProcessorId): FileProcessorMerged {
  const processor = getFileProcessorById(processorId)
  const override = application.get('PreferenceService').get('feature.file_processing.overrides')?.[processorId]

  return {
    id: processor.id,
    type: processor.type,
    capabilities: processor.capabilities.map((capability) => {
      const capabilityOverride = override?.capabilities?.[capability.feature]

      return {
        ...capability,
        ...(processorId === 'mineru' && capability.feature === 'document_to_markdown' && capabilityOverride
          ? {
              isOcr: capabilityOverride.isOcr ?? capability.isOcr,
              enableFormula: capabilityOverride.enableFormula ?? capability.enableFormula,
              enableTable: capabilityOverride.enableTable ?? capability.enableTable,
              language: capabilityOverride.language ?? capability.language,
              pageRanges: capabilityOverride.pageRanges ?? capability.pageRanges,
              extraFormats: capabilityOverride.extraFormats ?? capability.extraFormats,
              keepExtractedImages: capabilityOverride.keepExtractedImages ?? capability.keepExtractedImages
            }
          : {}),
        ...(capabilityOverride?.apiHost !== undefined ? { apiHost: capabilityOverride.apiHost } : {}),
        ...(capabilityOverride?.modelId !== undefined ? { modelId: capabilityOverride.modelId } : {}),
        ...(capabilityOverride?.formulaLevel !== undefined ? { formulaLevel: capabilityOverride.formulaLevel } : {}),
        ...(capabilityOverride?.mergeCrossPageForms !== undefined
          ? { mergeCrossPageForms: capabilityOverride.mergeCrossPageForms }
          : {})
      }
    }),
    apiKeys: override?.apiKeys,
    options: override?.options
  }
}

function assertProcessorUsable(config: FileProcessorMerged, feature: FileProcessorFeature): void {
  if (!config.capabilities.some((capability) => capability.feature === feature)) {
    throw new Error(`File processor ${config.id} does not support ${feature}`)
  }

  if (!processorRegistry[config.id].isSupported()) {
    throw new Error(`File processor ${config.id} is not available on this platform`)
  }

  // Distinct message on purpose: this one reaches the user verbatim (a failed
  // knowledge-base item, a translation toast), and "not available on this
  // platform" sent people hunting for an OS problem when all they had to do was
  // download the model.
  const requiredModel = FILE_PROCESSOR_LOCAL_MODEL[config.id]
  if (requiredModel && !application.get('LocalModelService').isDefaultModelReady(requiredModel)) {
    if (config.id === 'local-document') {
      throw new LocalOcrModelNotDownloadedError()
    }
    throw new Error(`File processor ${config.id} needs the local ${requiredModel} model to be downloaded first`)
  }
}

export function resolveProcessorConfigByFeature(
  feature: FileProcessorFeature,
  processorId?: FileProcessorId
): FileProcessorMerged {
  if (processorId) {
    const config = getFileProcessorConfigById(processorId)
    assertProcessorUsable(config, feature)
    return config
  }

  // `image_to_text` has a self-healing platform default (system OCR on macOS/Windows,
  // tesseract on Linux) resolved here instead of persisted on startup, so a profile
  // created on one OS and restored on another never carries an unavailable processor id.
  const defaultProcessorId =
    application.get('PreferenceService').get(DEFAULT_PROCESSOR_KEY_BY_FEATURE[feature]) ??
    (feature === 'image_to_text' ? resolveDefaultImageToTextProcessor() : null)

  if (defaultProcessorId) {
    const config = getFileProcessorConfigById(defaultProcessorId)
    assertProcessorUsable(config, feature)
    return config
  }

  throw new Error(`Default file processor for ${feature} is not configured`)
}
