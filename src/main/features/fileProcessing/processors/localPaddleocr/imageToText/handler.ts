import { application } from '@application'
import { resolveSelectedOcrModelId } from '@main/ai/localModel'
import { FILE_TYPE } from '@shared/types/file'

import type { FileProcessingCapabilityHandler } from '../../types'

/**
 * In-process OCR via PaddleOCR (ppu-paddle-ocr). Recognition runs in the
 * inference worker off the main thread; the model must be downloaded first.
 * The processor stays visible and selectable while it is not — this guard is
 * what turns that into a message the user can act on.
 */
export const localPaddleocrImageToTextHandler: FileProcessingCapabilityHandler<'image_to_text'> = {
  mode: 'background',
  prepare(file, _config, signal) {
    signal?.throwIfAborted()
    if (file.type !== FILE_TYPE.IMAGE) {
      throw new Error('Local PaddleOCR only supports image files')
    }
    const ocrModelId = resolveSelectedOcrModelId()
    if (!application.get('LocalModelService').isModelReady(ocrModelId)) {
      throw new Error('Local PaddleOCR model is not downloaded')
    }

    return {
      mode: 'background',
      async execute(executionContext) {
        const { text } = await application
          .get('OcrInferenceService')
          .recognize({ kind: 'path', imagePath: file.path }, executionContext.signal, ocrModelId)
        return { kind: 'text', text }
      }
    }
  }
}
