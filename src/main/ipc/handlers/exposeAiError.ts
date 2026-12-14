import { STATUS_CODES } from 'node:http'

import { APICallError } from 'ai'

import { loggerService } from '@logger'
import { serializeError } from '@main/ai/utils/serializeError'
import { getSafeProviderErrorMessage } from '@shared/ai/providerError'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { SerializedError } from '@shared/types/error'
import { hasReportingOwner } from '@shared/utils/errorReporting'

const logger = loggerService.withContext('ipc/ai')

function recoverPlainTextHttpError(error: unknown, serialized: SerializedError): SerializedError {
  if (!APICallError.isInstance(error)) return serialized
  const { statusCode, responseBody } = error
  if (statusCode === undefined || !Number.isInteger(statusCode) || statusCode < 400 || statusCode > 599)
    return serialized
  if (typeof responseBody !== 'string' || !responseBody.trim()) return serialized

  const current = (serialized.message ?? '').trim()
  if (current && current.toLowerCase() !== STATUS_CODES[statusCode]?.toLowerCase()) return serialized
  const message = getSafeProviderErrorMessage({ message: responseBody }, { redactTokens: true })
  return message ? { ...serialized, message } : serialized
}

export async function exposeAiError<T>(
  route: string,
  operation: () => Promise<T>,
  options?: { recoverPlainTextHttpError?: boolean }
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    const serialized = serializeError(error)
    const serializedError = options?.recoverPlainTextHttpError
      ? recoverPlainTextHttpError(error, serialized)
      : serialized
    if (!(error instanceof Error && error.name === 'AbortError')) {
      logger.error(`${route} failed`, serializedError)
    }
    const exposed = new IpcError(aiErrorCodes.AI_REQUEST_FAILED, serializedError.message ?? '', serializedError)
    if (hasReportingOwner(error)) exposed.reportingHandled = true
    throw exposed
  }
}
