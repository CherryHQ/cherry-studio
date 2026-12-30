import { loggerService } from '@logger'
import { serializeError } from '@main/ai/utils/serializeError'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { hasReportingOwner } from '@shared/utils/errorReporting'
import { redactSecretLiterals } from '@shared/utils/redaction'

const logger = loggerService.withContext('ipc/ai')

/**
 * `readSecrets` lists credentials the operation sends that a provider may echo back. They are masked before the
 * failure is logged or crosses IPC, because the renderer only holds masked copies and cannot find them itself.
 */
export async function exposeAiError<T>(
  route: string,
  operation: () => Promise<T>,
  readSecrets: () => readonly string[] = () => []
): Promise<T> {
  let secrets: readonly string[] = []
  try {
    secrets = readSecrets()
    return await operation()
  } catch (error) {
    const serializedError = redactSecretLiterals(serializeError(error), secrets)
    if (!(error instanceof Error && error.name === 'AbortError')) {
      logger.error(`${route} failed`, serializedError)
    }
    const exposed = new IpcError(aiErrorCodes.AI_REQUEST_FAILED, serializedError.message ?? '', serializedError)
    if (hasReportingOwner(error)) exposed.reportingHandled = true
    throw exposed
  }
}
