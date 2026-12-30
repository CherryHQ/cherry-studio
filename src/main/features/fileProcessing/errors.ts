import { t } from '@main/i18n'
import { FILE_PROCESSING_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED } from '@shared/data/types/fileProcessing'

// A completed recognition with no readable text is distinct from a processor failure.
export class NoOcrTextError extends Error {}

export class LocalOcrModelNotDownloadedError extends Error {
  readonly code = FILE_PROCESSING_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED

  constructor(message = t('file_processing.errors.local_ocr_model_not_downloaded')) {
    super(message)
  }
}

export function isLocalOcrModelNotDownloadedError(error: unknown): error is LocalOcrModelNotDownloadedError {
  return error instanceof LocalOcrModelNotDownloadedError
}
