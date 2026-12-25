import { preserveAutoFailureKind } from './cherryCloudAutoFailure'
import { getTerminalModelError } from './retryError'

/** Keep the HTTP status for routing without exporting provider messages, bodies, headers or causes. */
export function privateModelRequestError(error?: unknown): Error {
  const terminal = getTerminalModelError(error) as { statusCode?: unknown; status?: unknown } | undefined
  const status = terminal?.statusCode ?? terminal?.status
  const redacted = Object.assign(
    new Error('Model request failed.'),
    typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
      ? { statusCode: status, status }
      : {}
  )
  preserveAutoFailureKind(terminal, redacted)
  return redacted
}
