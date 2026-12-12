import path from 'node:path'

import { application } from '@application'
import {
  type LocalModelBundleId,
  type LocalOcrModelBundleId,
  resolveLocalOcrBundleId
} from '@shared/data/presets/localModel'

import { bundleFile, getModelBundle } from '../../catalog/catalog'
import { localModelStorageService } from '../../installation/LocalModelStorageService'
import type { OcrModelPaths } from './protocol'

/**
 * On-disk path helpers for the local PaddleOCR model (PP-OCRv6 medium via
 * ppu-paddle-ocr). The model identity (repos, files, checksums) lives in the local
 * model catalog; this module derives the absolute paths the OCR processor works with.
 */

export function resolveSelectedOcrModelId(): LocalOcrModelBundleId {
  return resolveLocalOcrBundleId(application.get('PreferenceService').get('feature.local_model.ocr.model_id'))
}

export function resolveOcrModelPaths(modelId: LocalModelBundleId): OcrModelPaths {
  const bundle = getModelBundle(modelId)
  if (bundle.capability !== 'ocr') throw new Error(`Model bundle ${modelId} does not support OCR`)
  const dir = localModelStorageService.resolveInstalledDir(bundle)
  const artifactsReady = bundle.requires.every((id) => localModelStorageService.isArtifactReady(id))
  if (!dir || !artifactsReady) throw new Error('the local OCR model is not fully downloaded')
  const filePath = (key: string) => path.join(dir, bundleFile(bundle, key).relPath)
  return {
    detection: filePath('detection'),
    recognition: filePath('recognition'),
    charactersDictionary: filePath('dictionary'),
    recognitionWidthPadding: bundle.runtime?.recognitionWidthPadding
  }
}
