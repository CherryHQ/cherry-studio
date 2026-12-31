import { createModelRetryEvents as createPortableModelRetryEvents } from '@cherrystudio/model-runtime/retry'
import { loggerService } from '@logger'
import type { RetryPartData } from '@shared/data/types/uiParts'

const logger = loggerService.withContext('ModelRetry')

export function createModelRetryEvents(
  publish: ((event: RetryPartData) => void) | undefined,
  diagnosticContext: Readonly<Record<string, unknown>> | undefined,
  signal: AbortSignal | undefined
) {
  return createPortableModelRetryEvents(publish, diagnosticContext, signal, logger)
}
