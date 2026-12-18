import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client'

import { EventsErrorCode } from './schemas'

export { EventsClientExtension } from '@modelcontextprotocol/client/ext/events'

const PERMANENT_EVENT_RPC_ERROR_CODES = new Set<number>([
  ProtocolErrorCode.MethodNotFound,
  ProtocolErrorCode.InvalidParams,
  EventsErrorCode.NotFound,
  EventsErrorCode.Forbidden,
  EventsErrorCode.Unsupported
])

/** Identify permanent JSON-RPC / SEP-3415 rejections that cannot succeed on blind retry. */
export function isPermanentEventRpcError(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && !seen.has(current) && seen.size < 16) {
    seen.add(current)
    const code = ProtocolError.isInstance(current) ? current.code : (current as { code?: unknown }).code
    if (typeof code === 'number' && PERMANENT_EVENT_RPC_ERROR_CODES.has(code)) {
      return true
    }
    current = 'cause' in current ? current.cause : undefined
  }
  return false
}
