import type { JsonValue, RpcLimits, RpcLocalErrorCode, RpcOutcome } from '../types.js'

export const RPC_PROTOCOL_VERSION = 1

export const RPC_JSON_ERROR_CODES = {
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  BUSY: -32002,
  HANDLER_FAILED: -32010,
  CANCELLED: -32800
} as const

export const DEFAULT_RPC_LIMITS: Readonly<RpcLimits> = Object.freeze({
  maxFrameBytes: 4 * 1024 * 1024,
  maxHeaderBytes: 4096,
  maxBufferedBytes: 8 * 1024 * 1024,
  maxActiveRequests: 64,
  maxActiveHandlers: 64,
  maxNotificationsPerSecond: 1000,
  defaultRequestTimeoutMs: 30_000,
  defaultHandlerTimeoutMs: 30_000,
  frameTimeoutMs: 10_000
})

export const MAX_TIMEOUT_MS = 2_147_483_647

export type RpcErrorInit =
  | { source: 'local'; code: RpcLocalErrorCode; outcome: RpcOutcome; data?: JsonValue }
  | { source: 'remote'; code: number; outcome: 'response-received'; data?: JsonValue }

export class RpcError extends Error {
  readonly source: 'local' | 'remote'
  readonly code: RpcLocalErrorCode | number
  readonly outcome: RpcOutcome
  readonly data?: JsonValue

  constructor(message: string, init: RpcErrorInit) {
    super(message)
    this.name = 'RpcError'
    this.source = init.source
    this.code = init.code
    this.outcome = init.outcome
    if (init.data !== undefined) this.data = init.data
  }
}

export function isRpcError(value: unknown): value is RpcError {
  return value instanceof RpcError
}

export function resolveRpcLimits(overrides?: Partial<RpcLimits>): RpcLimits {
  const merged: RpcLimits = { ...DEFAULT_RPC_LIMITS, ...overrides }
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
      throw new RpcError(`Invalid RPC limit ${key}`, {
        source: 'local',
        code: 'INVALID_INPUT',
        outcome: 'not-dispatched'
      })
    }
  }
  if (merged.maxBufferedBytes < merged.maxFrameBytes + merged.maxHeaderBytes + 256) {
    throw new RpcError('maxBufferedBytes must accommodate at least one full RPC frame', {
      source: 'local',
      code: 'INVALID_INPUT',
      outcome: 'not-dispatched'
    })
  }
  return Object.freeze(merged)
}
