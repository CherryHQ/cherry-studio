import { t } from '@main/i18n'

export class LocalOcrModelNotDownloadedError extends Error {
  readonly code = 'local_ocr_model_not_downloaded'

  constructor(message = t('file_processing.errors.local_ocr_model_not_downloaded')) {
    super(message)
  }
}

export function isLocalOcrModelNotDownloadedError(error: unknown): error is LocalOcrModelNotDownloadedError {
  return error instanceof LocalOcrModelNotDownloadedError
}
