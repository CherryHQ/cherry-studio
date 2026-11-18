import { RetryError } from 'ai'

// oxlint-disable-next-line anti-slop/no-unknown-returns -- Unwraps AI SDK RetryError chains while preserving non-Error thrown values for caller-side narrowing.
export function getTerminalModelError(error: unknown): unknown {
  for (let depth = 0; depth < 8 && RetryError.isInstance(error) && error.lastError !== undefined; depth++) {
    error = error.lastError
  }
  return error
}
