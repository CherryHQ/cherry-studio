import { loggerService } from '@logger'
import type { FileMetadata } from '@renderer/types/file'
import { createPaintingGenerateError, normalizePaintingGenerateError } from '@shared/ai/paintingGenerateError'
import { aiErrorDetail } from '@shared/ipc/errors/ai'
import type { SerializedError } from '@shared/types/error'

const logger = loggerService.withContext('paintings/generation')

/** Concise human message from the serialized provider/AI-SDK error the
 *  `ai.image.generate` route attaches to its IpcError `data`: prefer the
 *  provider message, else the HTTP status, else a response-body snippet. */
function aiDetailMessage(detail: SerializedError): string {
  if (detail.message) return detail.message
  const status = typeof detail.statusCode === 'number' ? `HTTP ${detail.statusCode}` : ''
  const body = typeof detail.responseBody === 'string' ? detail.responseBody.slice(0, 300) : ''
  return [status, body].filter(Boolean).join(' ') || detail.name || 'Image generation failed'
}

export async function runPainting(generate: () => Promise<FileMetadata[]>): Promise<FileMetadata[]> {
  try {
    const files = await generate()
    if (files.length === 0) {
      throw createPaintingGenerateError('GENERATE_FAILED')
    }
    return files
  } catch (error: unknown) {
    if (error instanceof Error && error.name !== 'AbortError') {
      // `ai.image.generate` wraps a provider/SDK failure as an AI_REQUEST_FAILED
      // IpcError carrying the full serialized error (statusCode / responseBody) in
      // `data`. Recover it so the log AND the user-facing modal show the real cause
      // instead of collapsing to an empty `REMOTE_ERROR`.
      const detail = aiErrorDetail(error)
      logger.error('Image generation failed:', detail ?? error)
      if (detail?.statusCode === 401 || detail?.providerErrorCategory === 'auth') {
        throw createPaintingGenerateError('REQ_ERROR_TOKEN')
      }
      if (detail) {
        throw createPaintingGenerateError('REMOTE_ERROR', { message: aiDetailMessage(detail) })
      }
      throw normalizePaintingGenerateError(error)
    }
    throw error
  }
}
