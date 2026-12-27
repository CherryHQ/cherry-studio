import { createHash } from 'node:crypto'

import {
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SUPPORTED_PROTOCOL_VERSIONS
} from '@modelcontextprotocol/client'
import type { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

import { application } from '@application'

import type { McpConnection } from './connections/McpConnection'

const KEY = 'mcp.stdio.legacy_hints'
const MAX_AGE = 24 * 60 * 60 * 1000
const MAX_ENTRIES = 128

function isHandshakeRejection(error: unknown): boolean {
  return (
    ProtocolError.isInstance(error) ||
    (SdkError.isInstance(error) &&
      (error.code === SdkErrorCode.InvalidResult || error.code === SdkErrorCode.EraNegotiationFailed))
  )
}

// Observe only the cached initialize. The SDK throws a plain Error for an unsupported version
// and starts closing the child without waiting for it to release its resources.
export function observeLegacyHandshake(transport: StdioClientTransport) {
  const closed = Promise.withResolvers<void>()
  transport.onclose = closed.resolve
  let initializeId: string | number | undefined
  let versionMismatch = false
  const send = transport.send.bind(transport)
  transport.send = (message) => {
    if (isJSONRPCRequest(message) && message.method === 'initialize') {
      initializeId = message.id
      transport.send = send
    }
    return send(message)
  }
  transport.onmessage = (message) => {
    if (initializeId === undefined || !isJSONRPCResultResponse(message) || message.id !== initializeId) return
    initializeId = undefined
    const version = message.result.protocolVersion
    versionMismatch = typeof version === 'string' && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)
  }

  return async (error: unknown, signal: AbortSignal) => {
    if (!versionMismatch && !isHandshakeRejection(error)) return
    signal.throwIfAborted()
    const stopWaiting = () => closed.resolve()
    signal.addEventListener('abort', stopWaiting, { once: true })
    try {
      await closed.promise
    } finally {
      signal.removeEventListener('abort', stopWaiting)
    }
    signal.throwIfAborted()
    if (versionMismatch) {
      throw new SdkError(SdkErrorCode.EraNegotiationFailed, 'Unsupported legacy initialize version')
    }
  }
}

export function forgetStdioLegacyHint(serverId: string): void {
  const cache = application.get('CacheService')
  const hints = cache.getPersist(KEY)
  if (!hints || !Object.hasOwn(hints, serverId)) return
  const next = { ...hints }
  delete next[serverId]
  cache.setPersist(KEY, next)
}

export async function connectWithStdioHint<T extends { connection: Pick<McpConnection, 'era'> }>(
  serverId: string,
  serverKey: string,
  appVersion: string,
  signal: AbortSignal,
  connect: (usePrior: boolean) => Promise<T>
): Promise<T> {
  const cache = application.get('CacheService')
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([appVersion, serverKey]))
    .digest('hex')
  const hint = cache.getPersist(KEY)?.[serverId]
  signal.throwIfAborted()
  if (hint?.fingerprint === fingerprint && Number.isFinite(hint.checkedAt)) {
    const age = Date.now() - hint.checkedAt
    if (age >= 0 && age < MAX_AGE) {
      // Don't renew on hits: upgraded servers may still accept legacy initialize.
      try {
        return await connect(true)
      } catch (error) {
        // A stale prior can fail on a modern-only server. Don't repeat launch errors or timeouts.
        if (signal.aborted || !isHandshakeRejection(error)) {
          forgetStdioLegacyHint(serverId)
          throw error
        }
      }
    }
  }
  if (hint) forgetStdioLegacyHint(serverId)
  const result = await connect(false)
  if (!signal.aborted && result.connection.era === 'legacy') {
    const now = Date.now()
    const entries = Object.entries(cache.getPersist(KEY) ?? {})
      .filter(([, item]) => Number.isFinite(item?.checkedAt) && item.checkedAt <= now && now - item.checkedAt < MAX_AGE)
      .sort(([, a], [, b]) => b.checkedAt - a.checkedAt)
      .slice(0, MAX_ENTRIES - 1)
    cache.setPersist(KEY, { ...Object.fromEntries(entries), [serverId]: { fingerprint, checkedAt: now } })
  }
  return result
}
