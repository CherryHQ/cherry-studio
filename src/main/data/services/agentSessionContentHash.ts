import { createHash, type Hash } from 'node:crypto'

import { and, eq, inArray, sql } from 'drizzle-orm'

import { agentSessionToolOutputTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'

const SQLITE_INARRAY_CHUNK = 500

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function updateHashString(hash: Hash, tag: string, value: string): void {
  // Byte-length framing avoids escaping and V8 single-string limits while preventing boundary collisions.
  hash.update(`${tag}:${Buffer.byteLength(value)}:`)
  hash.update(value, 'utf8')
  hash.update(';')
}

function isOmittedJsonValue(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol'
}

function resolveJsonValue(value: unknown, key: string): unknown {
  if (
    value !== null &&
    typeof value === 'object' &&
    'toJSON' in value &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    return (value as { toJSON: (key: string) => unknown }).toJSON(key)
  }
  return value
}

function updateResolvedJsonValue(hash: Hash, value: unknown): void {
  if (value === null) {
    hash.update('n;')
    return
  }
  if (typeof value === 'boolean') {
    hash.update(value ? 'b:1;' : 'b:0;')
    return
  }
  if (typeof value === 'number') {
    // String(-0) is '0', matching JSON.stringify numeric normalization.
    hash.update(Number.isFinite(value) ? `d:${String(value)};` : 'n;')
    return
  }
  if (typeof value === 'string') {
    updateHashString(hash, 's', value)
    return
  }
  if (Array.isArray(value)) {
    hash.update(`a:${value.length}[`)
    for (let i = 0; i < value.length; i += 1) {
      const item = resolveJsonValue(value[i], String(i))
      if (isOmittedJsonValue(item)) hash.update('n;')
      else updateResolvedJsonValue(hash, item)
    }
    hash.update(']')
    return
  }
  if (typeof value === 'object') {
    hash.update('o{')
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record)) {
      const prop = resolveJsonValue(record[key], key)
      if (isOmittedJsonValue(prop)) continue
      updateHashString(hash, 'k', key)
      updateResolvedJsonValue(hash, prop)
    }
    hash.update('}')
    return
  }
  hash.update(`bi:${String(value)};`)
}

/** Stream a JSON-equivalent structural representation into a SHA-256 hash without materializing one string. */
export function updateHashJsonValue(hash: Hash, value: unknown): void {
  const resolved = resolveJsonValue(value, '')
  if (isOmittedJsonValue(resolved)) {
    hash.update('u;')
    return
  }
  updateResolvedJsonValue(hash, resolved)
}

/** Compute a SHA-256 hex digest over arbitrary JSON values without hitting V8's string length limit. */
export function hashJsonValue(value: unknown): string {
  const hash = createHash('sha256')
  updateHashJsonValue(hash, value)
  return hash.digest('hex')
}

/** Stream raw SQLite tool output text for the given messages into a hash one row at a time. */
export function hashStoredToolOutputsTx(db: DbOrTx, messageIds: readonly string[], hash: Hash): void {
  const uniqueIds = [...new Set(messageIds)]
  const keys: Array<{ messageId: string; toolCallId: string; partId: string }> = []

  for (let index = 0; index < uniqueIds.length; index += SQLITE_INARRAY_CHUNK) {
    const batch = db
      .select({
        messageId: agentSessionToolOutputTable.messageId,
        toolCallId: agentSessionToolOutputTable.toolCallId,
        partId: agentSessionToolOutputTable.partId
      })
      .from(agentSessionToolOutputTable)
      .where(inArray(agentSessionToolOutputTable.messageId, uniqueIds.slice(index, index + SQLITE_INARRAY_CHUNK)))
      .all()
    for (const key of batch) keys.push(key)
  }

  keys.sort(
    (a, b) =>
      compareCodePoints(a.messageId, b.messageId) ||
      compareCodePoints(a.toolCallId, b.toolCallId) ||
      compareCodePoints(a.partId, b.partId)
  )

  hash.update(`to:${keys.length}[`)
  for (const key of keys) {
    // CAST to TEXT bypasses Drizzle JSON parsing so large rows stream one at a time without inflating RAM.
    const row = db
      .select({ rawOutput: sql<string>`CAST(${agentSessionToolOutputTable.output} AS TEXT)` })
      .from(agentSessionToolOutputTable)
      .where(
        and(
          eq(agentSessionToolOutputTable.messageId, key.messageId),
          eq(agentSessionToolOutputTable.toolCallId, key.toolCallId),
          eq(agentSessionToolOutputTable.partId, key.partId)
        )
      )
      .get()
    updateHashString(hash, 'm', key.messageId)
    updateHashString(hash, 'c', key.toolCallId)
    updateHashString(hash, 'p', key.partId)
    updateHashString(hash, 'o', row?.rawOutput ?? '')
  }
  hash.update(']')
}
