import { loggerService } from '@logger'
import { serializeError } from '@main/ai/utils/serializeError'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const logger = loggerService.withContext('ipc/ai')

/** Preserve provider error details across IPC for both generic and painting-owned requests. */
export async function exposeAiError<T>(route: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op()
  } catch (error) {
    const serializedError = serializeError(error)
    if (!(error instanceof Error && error.name === 'AbortError')) logger.error(`${route} failed`, serializedError)
    throw new IpcError(aiErrorCodes.AI_REQUEST_FAILED, serializedError.message ?? '', serializedError)
  }
}
