/**
 * Presentation-free core of the painting-generation error type.
 *
 * Lives in `@shared` so it can be thrown from main-process image transports
 * AND constructed/normalized in the renderer. The i18n translation and
 * toast/modal presentation helpers stay renderer-side in
 * `@renderer/aiCore/errors/paintingGenerateError`, which re-exports this core.
 */

import * as z from 'zod'

export const paintingDownloadUrlSchema = z.url({ protocol: /^https?$/i })

export const paintingFailedDownloadSchema = z.object({
  url: paintingDownloadUrlSchema,
  host: z.string().optional(),
  httpStatus: z.number().optional(),
  reason: z.string().optional()
})
export type PaintingFailedDownload = z.infer<typeof paintingFailedDownloadSchema>

export type PaintingGenerateErrorCode =
  | 'PROVIDER_DISABLED'
  | 'PROMPT_REQUIRED'
  | 'TEXT_DESC_REQUIRED'
  | 'IMAGE_REQUIRED'
  | 'IMAGE_RETRY_REQUIRED'
  | 'EDIT_IMAGE_REQUIRED'
  | 'INPUT_IMAGE_LIMIT_EXCEEDED'
  | 'MISSING_REQUIRED_FIELDS'
  | 'IMAGE_HANDLE_REQUIRED'
  | 'REQ_ERROR_TOKEN'
  | 'REQ_ERROR_NO_BALANCE'
  | 'OPERATION_FAILED'
  | 'GENERATE_FAILED'
  | 'IMAGE_MIX_FAILED'
  | 'CUSTOM_SIZE_REQUIRED'
  | 'CUSTOM_SIZE_RANGE'
  | 'CUSTOM_SIZE_DIVISIBLE'
  | 'CUSTOM_SIZE_PIXELS'
  | 'REMOTE_ERROR'

export interface PaintingGenerateErrorOptions {
  data?: { failedDownloads: PaintingFailedDownload[]; requestedSize?: string }
  message?: string
  presentation?: 'modal' | 'toast'
  severity?: 'error' | 'warning'
}

export class PaintingGenerateError extends Error {
  data?: PaintingGenerateErrorOptions['data']
  code: PaintingGenerateErrorCode
  presentation: 'modal' | 'toast'
  severity: 'error' | 'warning'

  constructor(code: PaintingGenerateErrorCode, options: PaintingGenerateErrorOptions = {}) {
    super(options.message || code)
    this.name = 'PaintingGenerateError'
    this.code = code
    this.data = options.data
    this.presentation = options.presentation || 'modal'
    this.severity = options.severity || 'error'
  }
}

export function createPaintingGenerateError(
  code: PaintingGenerateErrorCode,
  options?: PaintingGenerateErrorOptions
): PaintingGenerateError {
  return new PaintingGenerateError(code, options)
}

export function normalizePaintingGenerateError(error: unknown): Error {
  if (error instanceof PaintingGenerateError) {
    return error
  }

  if (error instanceof Error) {
    return createPaintingGenerateError('REMOTE_ERROR', { message: error.message })
  }

  return createPaintingGenerateError('GENERATE_FAILED')
}
