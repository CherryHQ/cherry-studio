import fs from 'node:fs/promises'

import type { FileProcessorMerged } from '@shared/data/presets/fileProcessing'
import { FILE_TYPE, type FileInfo } from '@shared/types/file'

import { getRequiredApiHost, getRequiredApiKey, getRequiredCapability } from '../../../utils/provider'
import type { FileProcessingCapabilityHandler } from '../../types'
import { createPaddleClient, PADDLE_MAX_FILE_SIZE } from '../client'

/**
 * Models served by the PaddleOCR document-parsing task (`document_parsing`),
 * not the plain OCR task (`ocr`). Kept in sync with `isDocumentParsingModel`
 * in `@paddleocr/api-sdk` (PP-StructureV3 + PaddleOCR-VL series).
 */
const DOCUMENT_PARSING_MODELS = new Set([
  'PP-StructureV3',
  'PaddleOCR-VL',
  'PaddleOCR-VL-1.5',
  'PaddleOCR-VL-1.6',
  'PaddleOCR-VL-1.8'
])

/** Capability handler that extracts text from images via PaddleOCR. */
export const paddleImageToTextHandler: FileProcessingCapabilityHandler<'image_to_text'> = {
  mode: 'background',
  /** Validates inputs and returns a background executor that calls the OCR API. */
  async prepare(file, config, signal) {
    signal?.throwIfAborted()
    const { apiHost, apiKey, model } = await prepareContext(file, config, signal)

    return {
      mode: 'background',
      async execute(executionContext) {
        const client = await createPaddleClient(apiHost, apiKey)

        // VL / Structure models are document-parsing models: they must go
        // through `parseDocument` (markdown per page), while PP-OCR models go
        // through `ocr` (rec_texts per page). The SDK rejects cross-task calls.
        if (model && DOCUMENT_PARSING_MODELS.has(model)) {
          const result = await client.parseDocument({ filePath: file.path, model }, { signal: executionContext.signal })
          const text = result.pages
            .map((p) => p.markdownText)
            .join('\n\n')
            .trim()

          if (!text) {
            throw new Error('PaddleOCR image OCR returned empty text content')
          }

          return { kind: 'text', text }
        }

        const result = await client.ocr({ filePath: file.path, model }, { signal: executionContext.signal })
        if (!Array.isArray(result.pages)) {
          throw new Error('PaddleOCR image OCR returned malformed pages (expected an array)')
        }
        const text = result.pages
          .flatMap((p) => {
            // The SDK types `prunedResult` as `unknown` and forwards present
            // values unchecked, so a non-object container (e.g. the string
            // `"recognized text"`) is malformed output, not a blank image.
            if (!p || typeof p !== 'object') {
              throw new Error('PaddleOCR image OCR returned malformed page (expected an object)')
            }
            const prunedResult: unknown = p.prunedResult
            if (
              prunedResult !== undefined &&
              (typeof prunedResult !== 'object' || prunedResult === null || Array.isArray(prunedResult))
            ) {
              throw new Error('PaddleOCR image OCR returned malformed prunedResult (expected an object)')
            }
            const recTexts =
              prunedResult !== undefined && 'rec_texts' in prunedResult ? prunedResult.rec_texts : undefined
            if (recTexts === undefined) return []
            // A present-but-malformed rec_texts is a processor failure, not a
            // blank image: keep it out of the empty-result message so chat
            // routing surfaces it as `ocr_detail_failed` instead of omitting.
            if (!Array.isArray(recTexts) || recTexts.some((value) => typeof value !== 'string')) {
              throw new Error('PaddleOCR image OCR returned malformed rec_texts (expected a string array)')
            }
            return recTexts
          })
          .join('\n')
          .trim()

        if (!text) {
          throw new Error('PaddleOCR image OCR returned empty text content')
        }

        return { kind: 'text', text }
      }
    }
  }
}

/** Extracts API credentials and model from config for image OCR. */
async function prepareContext(file: FileInfo, config: FileProcessorMerged, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const capability = getRequiredCapability(config, 'image_to_text', 'paddleocr')
  if (file.type !== FILE_TYPE.IMAGE) {
    throw new Error('PaddleOCR text extraction only supports image files')
  }

  const stat = await fs.stat(file.path)
  if (stat.size >= PADDLE_MAX_FILE_SIZE) {
    throw new Error('PaddleOCR file is too large (must be smaller than 50MB)')
  }

  return {
    apiHost: getRequiredApiHost(capability),
    apiKey: getRequiredApiKey(config, 'paddleocr'),
    model: capability.modelId?.trim() || undefined
  }
}
