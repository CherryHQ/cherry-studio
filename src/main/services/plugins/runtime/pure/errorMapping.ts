import { PluginError, PluginErrorCode, type RpcOutcome } from '@cherrystudio/plugin-sdk'
import { ORPCError } from '@cherrystudio/plugin-sdk/server'
import { RPC_JSON_ERROR_CODES, RpcError } from '@cherrystudio/sandbox/rpc'

const REDACTED_PATH = '[redacted-path]'

const WINDOWS_PATH_RE = /(^|[\s('"`,=[:])(?:[A-Za-z]:(?:\\|\/(?!\/))|\\\\)[^\s'"`)\]}]+/g
const FILE_URL_RE = /file:\/\/[^\s'"`)\]}]+/gi
const POSIX_SYSTEM_PATH_RE =
  /(^|[\s('"`:=,[])\/(?!\/)(?:Users|home|var|tmp|private|opt|etc|usr|bin|sbin|lib|Applications|System|Library|Volumes|mnt|srv|root|proc|dev|workspace|app|builds?|runner)\b[^\s'"`)\]}]*/g
const POSIX_FILE_WITH_EXT_RE =
  /(^|[\s('"`:=,[])\/(?!\/)[^\s'"`)\]}]*\.(?:[cm]?[jt]sx?|json|node|asar|sqlite|db|pem|crt|key|log)(?::\d+(?::\d+)?)?/gi
const STACK_LINE_RE = /\r?\n\s+at\s+.*$/gs

/** Strips host stack trace lines and absolute filesystem paths from an error message. */
export function sanitizeErrorMessage(raw: string): string {
  const withoutStack = raw.replace(STACK_LINE_RE, '')
  const sanitized = withoutStack
    .replace(FILE_URL_RE, REDACTED_PATH)
    .replace(WINDOWS_PATH_RE, `$1${REDACTED_PATH}`)
    .replace(POSIX_SYSTEM_PATH_RE, `$1${REDACTED_PATH}`)
    .replace(POSIX_FILE_WITH_EXT_RE, `$1${REDACTED_PATH}`)
    .trim()
  return sanitized || 'Plugin operation failed'
}

function finalizeSanitizedError(error: PluginError): PluginError {
  error.stack = `${error.name}: ${error.message}`
  return error
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError' || err.name === 'RequestAbortedError')
  )
}

function mapRpcErrorCode(err: RpcError): PluginErrorCode {
  if (err.source === 'local') {
    switch (err.code) {
      case 'INVALID_INPUT':
        return PluginErrorCode.INVALID_ARGUMENT
      case 'TIMEOUT':
        return PluginErrorCode.TIMEOUT
      case 'CANCELLED':
        return PluginErrorCode.CANCELLED
      case 'NOT_READY':
      case 'DISCONNECTED':
      case 'BUSY':
        return PluginErrorCode.UNAVAILABLE
      default:
        return PluginErrorCode.INTERNAL
    }
  }

  switch (err.code) {
    case RPC_JSON_ERROR_CODES.INVALID_REQUEST:
    case RPC_JSON_ERROR_CODES.INVALID_PARAMS:
      return PluginErrorCode.INVALID_ARGUMENT
    case RPC_JSON_ERROR_CODES.METHOD_NOT_FOUND:
      return PluginErrorCode.NOT_FOUND
    case RPC_JSON_ERROR_CODES.UNAUTHORIZED:
      return PluginErrorCode.PERMISSION_DENIED
    case RPC_JSON_ERROR_CODES.BUSY:
      return PluginErrorCode.UNAVAILABLE
    case RPC_JSON_ERROR_CODES.CANCELLED:
      return PluginErrorCode.CANCELLED
    default:
      return PluginErrorCode.INTERNAL
  }
}

function mapOrpcErrorCode(code: string): PluginErrorCode {
  switch (code) {
    case 'BAD_REQUEST':
    case 'INPUT_VALIDATION_FAILED':
      return PluginErrorCode.INVALID_ARGUMENT
    case 'UNAUTHORIZED':
    case 'FORBIDDEN':
      return PluginErrorCode.PERMISSION_DENIED
    case 'NOT_FOUND':
      return PluginErrorCode.NOT_FOUND
    case 'CONFLICT':
      return PluginErrorCode.CONFLICT
    case 'TOO_MANY_REQUESTS':
      return PluginErrorCode.RATE_LIMITED
    case 'TIMEOUT':
      return PluginErrorCode.TIMEOUT
    default:
      return code
  }
}

function sanitizeUnknownData(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeErrorMessage(value)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => sanitizeUnknownData(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (k === 'stack') continue
    out[k] = sanitizeUnknownData(v, depth + 1)
  }
  return out
}

/**
 * Normalizes any thrown value (`PluginError`, `RpcError`, `ORPCError`, `AbortError`, generic `Error`)
 * into a sanitized `PluginError` with host stacks and filesystem paths stripped.
 */
export function toSanitizedPluginError(err: unknown, signal?: AbortSignal): PluginError {
  if (err instanceof PluginError) {
    return finalizeSanitizedError(
      new PluginError(err.code, sanitizeErrorMessage(err.message), {
        outcome: err.outcome,
        ...(err.data !== undefined ? { data: sanitizeUnknownData(err.data) } : {})
      })
    )
  }

  if (err instanceof RpcError) {
    const code = mapRpcErrorCode(err)
    return finalizeSanitizedError(
      new PluginError(code, sanitizeErrorMessage(err.message), {
        outcome: err.outcome,
        ...(err.data !== undefined ? { data: sanitizeUnknownData(err.data) } : {})
      })
    )
  }

  if (signal?.aborted || isAbortError(err)) {
    const outcome: RpcOutcome = 'unknown'
    return finalizeSanitizedError(
      new PluginError(PluginErrorCode.CANCELLED, 'Plugin operation was cancelled', { outcome })
    )
  }

  if (err instanceof ORPCError) {
    return finalizeSanitizedError(
      new PluginError(mapOrpcErrorCode(err.code), sanitizeErrorMessage(err.message), {
        outcome: 'response-received',
        ...(err.data !== undefined ? { data: sanitizeUnknownData(err.data) } : {})
      })
    )
  }

  if (err instanceof Error) {
    return finalizeSanitizedError(
      new PluginError(PluginErrorCode.INTERNAL, sanitizeErrorMessage(err.message), {
        outcome: 'response-received'
      })
    )
  }

  return finalizeSanitizedError(
    new PluginError(PluginErrorCode.INTERNAL, sanitizeErrorMessage(String(err)), {
      outcome: 'response-received'
    })
  )
}
