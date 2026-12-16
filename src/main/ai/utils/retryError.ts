import { APICallError, RetryError } from 'ai'

export function getTerminalModelError(error: unknown): unknown {
  for (let depth = 0; depth < 8 && RetryError.isInstance(error) && error.lastError !== undefined; depth++) {
    error = error.lastError
  }
  if (
    APICallError.isInstance(error) &&
    error.statusCode === undefined &&
    error.cause instanceof Error &&
    error.cause.name === 'ModelUnavailableError'
  ) {
    const cause = error.cause as Error & { statusCode?: unknown; providerErrorCategory?: unknown }
    if (cause.statusCode === 503 && cause.providerErrorCategory === 'network') {
      return cause
    }
  }
  return error
}
