import { APICallError } from 'ai'

import { getTerminalModelError } from './retryError'

export type AutoFallbackKind =
  | 'upstream_unavailable'
  | 'timeout'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'model_unavailable'

const privateFailureKinds = new WeakMap<Error, AutoFallbackKind>()

/** Carry the routing decision across diagnostic redaction without retaining the original provider error. */
export function preserveAutoFailureKind(failure: unknown, redacted: Error): void {
  const kind = classifyAutoFailure(failure)
  if (kind !== null) privateFailureKinds.set(redacted, kind)
}

const KIND_BY_CODE: Readonly<Record<string, AutoFallbackKind>> = {
  UPSTREAM_UNAVAILABLE: 'upstream_unavailable',
  CLOUD_SERVICE_UNAVAILABLE: 'upstream_unavailable',
  UPSTREAM_TIMEOUT: 'timeout',
  RATE_LIMITED: 'rate_limited',
  CONCURRENCY_LIMITED: 'rate_limited',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  MODEL_UNAVAILABLE: 'model_unavailable'
}

// Request, sign-in, permission, conflict and upgrade failures stop Auto whatever code they carry.
const TERMINAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 409, 426])

function cherryErrorCode(error: APICallError): string | undefined {
  const header = error.responseHeaders?.['cherry-error-code']
  if (header) return header
  if (!error.responseBody) return undefined
  try {
    const body = JSON.parse(error.responseBody) as { code?: unknown; error?: { code?: unknown } }
    const code = body.error?.code ?? body.code
    return typeof code === 'string' ? code : undefined
  } catch {
    return undefined
  }
}

/**
 * The fallback kind of a failed attempt, or null when the failure must stop Auto: a request, sign-in,
 * permission, replay, idempotency or upgrade error, a cancel, or an unknown Cherry error code.
 */
export function classifyAutoFailure(failure: unknown): AutoFallbackKind | null {
  const error = getTerminalModelError(failure)
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  if (!APICallError.isInstance(error)) return error instanceof Error ? (privateFailureKinds.get(error) ?? null) : null
  if (error.statusCode !== undefined && TERMINAL_STATUSES.has(error.statusCode)) return null
  // A Cherry code decides next; upstream status codes count only when the response carries none.
  const code = cherryErrorCode(error)
  if (code !== undefined) return Object.hasOwn(KIND_BY_CODE, code) ? KIND_BY_CODE[code] : null
  switch (error.statusCode) {
    case 500:
    case 502:
    case 503:
    case 529: // Anthropic's `overloaded_error`, which the SDK reports without a Cherry code
      return 'upstream_unavailable'
    case 408:
    case 504:
      return 'timeout'
    case 429:
      return 'rate_limited'
    default:
      return null
  }
}
