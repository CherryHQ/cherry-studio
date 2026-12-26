import { isToolUIPart } from 'ai'
import { and, asc, eq, getTableColumns, inArray, lt, sql } from 'drizzle-orm'
import * as z from 'zod'

import {
  captureMalformedJsonReads,
  isNullablePlainJsonObject,
  isPlainJsonObject,
  isSafeJsonDriverValueMalformed,
  type MalformedJsonReadEvent
} from '@data/db/schemas/_safeJsonColumn'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import {
  agentSessionMessagePartTable as messageParts,
  type AgentSessionMessageRow,
  type AgentSessionMessageStoredData,
  agentSessionMessageTable as messages,
  type InsertAgentSessionMessagePartRow,
  agentSessionToolOutputTable as toolOutputs
} from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { loggerService } from '@logger'
import { LocalInvariantError } from '@main/utils/LocalInvariantError'
import { MessagePartBody } from '@main/utils/MessagePartBody'
import { isDeferredToolOutput, toolResultValue } from '@shared/ai/transport'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CherryMessagePart } from '@shared/data/types/message'

import { messageProvenanceSql } from './importedSessionHistory'

const SQLITE_INARRAY_CHUNK = 500
const logger = loggerService.withContext('AgentSessionMessageService')
const MALFORMED_JSON_RECOVERY =
  'Degraded malformed JSON column(s) to fallback defaults for read; edit, overwrite, or delete the affected message row to repair persisted storage.'

/** Emits row-level warnings only when a captured read actually hit malformed JSON. */
export function reportMalformedAgentSessionMessageRows(
  db: DbOrTx,
  sessionId: string | undefined,
  messageIds: readonly string[],
  events: readonly MalformedJsonReadEvent[],
  log = logger
): void {
  if (events.length === 0) return
  const uniqueIds = [...new Set(messageIds)]
  let reported = 0
  for (let index = 0; index < uniqueIds.length; index += SQLITE_INARRAY_CHUNK) {
    const idChunk = uniqueIds.slice(index, index + SQLITE_INARRAY_CHUNK)
    // Pull raw driver values so JS validation matches `safeJsonText.fromDriver` (e.g. embedded NUL, UTF-8 BLOB).
    const inspected = db
      .select({
        id: messages.id,
        sessionId: messages.sessionId,
        rawData: sql<unknown>`${messages.data}`,
        rawMessageSnapshot: sql<unknown>`${messages.messageSnapshot}`,
        rawStats: sql<unknown>`${messages.stats}`,
        rawDelivery: sql<unknown>`${messages.delivery}`
      })
      .from(messages)
      .where(
        sessionId !== undefined
          ? and(eq(messages.sessionId, sessionId), inArray(messages.id, idChunk))
          : inArray(messages.id, idChunk)
      )
      .all()
    for (const row of inspected) {
      const malformedColumns: string[] = []
      if (isSafeJsonDriverValueMalformed(row.rawData, { nullable: false, validate: isPlainJsonObject })) {
        malformedColumns.push('data')
      }
      if (
        isSafeJsonDriverValueMalformed(row.rawMessageSnapshot, { nullable: true, validate: isNullablePlainJsonObject })
      ) {
        malformedColumns.push('message_snapshot')
      }
      if (isSafeJsonDriverValueMalformed(row.rawStats, { nullable: true, validate: isNullablePlainJsonObject })) {
        malformedColumns.push('stats')
      }
      if (isSafeJsonDriverValueMalformed(row.rawDelivery, { nullable: true, validate: isNullablePlainJsonObject })) {
        malformedColumns.push('delivery')
      }
      if (malformedColumns.length === 0) continue
      reported += 1
      log.warn('Malformed JSON in agent_session_message row; degraded column(s) to fallback values', {
        sessionId: row.sessionId,
        messageId: row.id,
        malformedColumns,
        recovery: MALFORMED_JSON_RECOVERY
      })
    }
  }
  if (reported === 0) {
    log.warn('Malformed JSON in agent_session_message column; degraded to fallback value', {
      ...(sessionId !== undefined ? { sessionId } : {}),
      columns: [...new Set(events.map((event) => event.column))],
      eventCount: events.length,
      recovery: MALFORMED_JSON_RECOVERY
    })
  }
}

export type AgentSessionPartInvariantKind =
  | 'duplicate-part-id'
  | 'part-outside-order'
  | 'part-wrong-message'
  | 'part-length-mismatch'

export interface AgentSessionPartInvariantContext {
  readonly sessionId?: string
  readonly messageId?: string
  readonly partId?: string
}

const INVARIANT_HEADLINES: Record<AgentSessionPartInvariantKind, string> = {
  'duplicate-part-id': 'Agent session message part IDs must be unique',
  'part-outside-order': 'Agent session message part is outside the message order',
  'part-wrong-message': 'Agent session message part ID belongs to a different message',
  'part-length-mismatch': 'Agent session message part IDs must parallel its parts'
}

function formatInvariantMessage(
  kind: AgentSessionPartInvariantKind,
  context: AgentSessionPartInvariantContext
): string {
  // Prose avoids `session:` / `session=` because `redactSecretText` scrubs key-value pairs to end-of-line.
  const location = [
    context.sessionId !== undefined ? `session "${context.sessionId}"` : undefined,
    context.messageId !== undefined ? `message "${context.messageId}"` : undefined,
    context.partId !== undefined ? `part "${context.partId}"` : undefined
  ].filter((part): part is string => part !== undefined)
  const suffix = location.length > 0 ? ` in ${location.join(', ')}` : ''
  return `${INVARIANT_HEADLINES[kind]}${suffix}`
}

/** Agent-session-specific persistence invariant violation preserving local error attribution. */
export class AgentSessionPartInvariantError extends LocalInvariantError {
  constructor(
    override readonly kind: AgentSessionPartInvariantKind,
    readonly context: AgentSessionPartInvariantContext = {}
  ) {
    super(kind, formatInvariantMessage(kind, context))
    this.name = 'AgentSessionPartInvariantError'
  }
}

/** Message data assembled from the container row and its ordered part rows. */
export type AgentSessionMessageData = AgentSessionMessageStoredData & { parts?: CherryMessagePart[] }
export type WithAgentSessionMessageParts<T extends { data: AgentSessionMessageStoredData }> = Omit<T, 'data'> & {
  data: T['data'] & { parts: CherryMessagePart[] }
  partIds?: string[]
  partPositions?: (number | null)[]
}
export type AgentSessionMessageRecord = WithAgentSessionMessageParts<AgentSessionMessageRow>

/** Attaches each message's ordered parts; the part table is the only persisted body source. */
export function attachAgentSessionMessagePartsTx<T extends { id: string; data: AgentSessionMessageStoredData }>(
  db: DbOrTx,
  rows: T[],
  includePartIds = false
): WithAgentSessionMessageParts<T>[] {
  const bodies = new Map(
    rows.map(({ id }) => [
      id,
      {
        parts: [] as CherryMessagePart[],
        partIds: includePartIds ? ([] as string[]) : undefined,
        partPositions: includePartIds ? ([] as (number | null)[]) : undefined
      }
    ])
  )
  const ids = rows.map((row) => row.id)
  for (let index = 0; index < ids.length; index += SQLITE_INARRAY_CHUNK) {
    const stored = db
      .select({
        id: messageParts.id,
        messageId: messageParts.messageId,
        payload: messageParts.payload,
        pos: messageParts.pos
      })
      .from(messageParts)
      .where(inArray(messageParts.messageId, ids.slice(index, index + SQLITE_INARRAY_CHUNK)))
      .orderBy(asc(messageParts.messageId), asc(messageParts.seq))
      .all()
    for (const part of stored) {
      const body = bodies.get(part.messageId)!
      body.partIds?.push(part.id)
      body.partPositions?.push(part.pos)
      body.parts.push(part.payload)
    }
  }
  return rows.map((row) => {
    const { partIds, partPositions, parts } = bodies.get(row.id)!
    return { ...row, ...(partIds && { partIds, partPositions }), data: { ...row.data, parts } }
  })
}

/** Splits assembled data into the container's stored metadata and its ordered body parts. */
export function splitAgentSessionMessageData(data: AgentSessionMessageData): {
  data: AgentSessionMessageStoredData
  parts: CherryMessagePart[]
} {
  const { parts = [], ...stored } = data
  return { data: stored, parts }
}

/** Bulk part rows for a fresh message; IDs come from the column default. */
export function agentSessionMessagePartRows(input: {
  sessionId: string
  messageId: string
  parts: readonly CherryMessagePart[]
  timestampMs: number
}): InsertAgentSessionMessagePartRow[] {
  const { sessionId, messageId, parts, timestampMs } = input
  return parts.map((part, seq) => ({
    messageId,
    sessionId,
    seq,
    type: part.type,
    payload: part,
    createdAt: timestampMs,
    updatedAt: timestampMs
  }))
}

/** Reads a message's part IDs in body order, parallel to its assembled `parts`. */
export function readAgentSessionMessagePartIdsTx(db: DbOrTx, messageId: string): string[] {
  return db
    .select({ id: messageParts.id })
    .from(messageParts)
    .where(eq(messageParts.messageId, messageId))
    .orderBy(asc(messageParts.seq))
    .all()
    .map((row) => row.id)
}

export function advanceAgentSessionPositionTx(db: DbOrTx, sessionId: string, pos: number): void {
  db.update(sessions)
    .set({ lastPos: pos, updatedAt: sessions.updatedAt })
    .where(and(eq(sessions.id, sessionId), lt(sessions.lastPos, pos)))
    .run()
}

/**
 * Writes changed parts by ID. Reconciliation supplies the full order; a positioned completion
 * extends the currently stored order without removing any parts.
 */
export function writeAgentSessionMessagePartsTx(
  db: DbOrTx,
  input: {
    sessionId: string
    messageId: string
    order: readonly string[] | { partId: string; pos: number }
    parts: ReadonlyMap<string, CherryMessagePart>
    positions?: ReadonlyMap<string, number>
    timestampMs: number
  }
): void {
  const { sessionId, messageId, order, parts, positions, timestampMs } = input
  const existing = db
    .select({ id: messageParts.id, seq: messageParts.seq, type: messageParts.type, pos: messageParts.pos })
    .from(messageParts)
    .where(eq(messageParts.messageId, messageId))
    .orderBy(asc(messageParts.seq))
    .all()
  const existingById = new Map(existing.map((row) => [row.id, row]))
  let ids: readonly string[]
  if ('partId' in order) {
    const stored = existing.map((row) => row.id)
    if (!existingById.has(order.partId)) {
      const after = existing.findIndex((row) => row.pos != null && row.pos > order.pos)
      stored.splice(after < 0 ? stored.length : after, 0, order.partId)
    }
    ids = stored
  } else ids = order
  const seqById = new Map<string, number>()
  for (const [seq, id] of ids.entries()) {
    if (seqById.has(id)) {
      throw new AgentSessionPartInvariantError('duplicate-part-id', { sessionId, messageId, partId: id })
    }
    seqById.set(id, seq)
  }
  let textChanged = [...parts.values()].some((part) => part.type === 'text')
  const removed = existing.filter((row) => !seqById.has(row.id))
  const moved = existing.filter((row) => seqById.has(row.id) && seqById.get(row.id) !== row.seq)
  textChanged ||= [...removed, ...moved].some((row) => row.type === 'text')
  for (const [rows, apply] of [
    [removed, (ids: string[]) => db.delete(messageParts).where(inArray(messageParts.id, ids)).run()],
    // Negative seqs free the unique (message, seq) slots before rows take their new positions.
    [
      moved,
      (ids: string[]) =>
        db
          .update(messageParts)
          .set({ seq: sql`-1 - ${messageParts.seq}` })
          .where(inArray(messageParts.id, ids))
          .run()
    ]
  ] as const) {
    const ids = rows.map((row) => row.id)
    for (let index = 0; index < ids.length; index += SQLITE_INARRAY_CHUNK)
      apply(ids.slice(index, index + SQLITE_INARRAY_CHUNK))
  }
  for (const row of moved) {
    if (!parts.has(row.id))
      db.update(messageParts)
        .set({ seq: seqById.get(row.id)! })
        .where(eq(messageParts.id, row.id))
        .run()
  }
  let lastPos = 0
  for (const [id, part] of parts) {
    const seq = seqById.get(id)
    if (seq === undefined) {
      throw new AgentSessionPartInvariantError('part-outside-order', { sessionId, messageId, partId: id })
    }
    const stored = existingById.get(id)
    const pos = stored?.pos ?? positions?.get(id)
    if (stored?.pos == null && pos !== undefined) lastPos = Math.max(lastPos, pos)
    const result = db
      .insert(messageParts)
      .values({
        id,
        messageId,
        sessionId,
        seq,
        type: part.type,
        payload: part,
        pos,
        createdAt: timestampMs,
        updatedAt: timestampMs
      })
      .onConflictDoUpdate({
        target: messageParts.id,
        set: { seq, type: part.type, payload: part, pos, updatedAt: timestampMs },
        setWhere: and(
          eq(messageParts.messageId, messageId),
          eq(messageParts.sessionId, sessionId),
          sql`(${messageParts.payload} IS NOT excluded.payload OR ${messageParts.seq} IS NOT excluded.seq OR ${messageParts.pos} IS NOT excluded.pos)`
        )
      })
      .run()
    if (!result.changes && !stored) {
      throw new AgentSessionPartInvariantError('part-wrong-message', { sessionId, messageId, partId: id })
    }
  }
  if (lastPos > 0) advanceAgentSessionPositionTx(db, sessionId, lastPos)
  if (!textChanged) return
  const text = db
    .select({ text: sql<string | null>`json_extract(${messageParts.payload}, '$.text')` })
    .from(messageParts)
    .where(and(eq(messageParts.messageId, messageId), eq(messageParts.type, 'text')))
    .orderBy(asc(messageParts.seq))
    .all()
  // Callers own the container timestamp; keep the column's auto-update from overwriting it.
  db.update(messages)
    .set({
      searchableText: text.flatMap((row) => (typeof row.text === 'string' ? [row.text] : [])).join('\n'),
      updatedAt: messages.updatedAt
    })
    .where(eq(messages.id, messageId))
    .run()
}

export type ReplaceAgentSessionMessagePartsInput = {
  sessionId: string
  messageId: string
  timestampMs: number
} & (
  | { body: MessagePartBody; parts?: never; partIds?: never; positions?: never }
  | { parts: readonly CherryMessagePart[]; body?: never; partIds?: never; positions?: never }
)

/**
 * Replaces a message's ordered body and its searchable text; the message row must already exist.
 * `body` keeps stored identities, so unchanged parts are not rewritten; passing `parts` without
 * `body` assigns fresh IDs.
 */
export function replaceAgentSessionMessagePartsTx(db: DbOrTx, input: ReplaceAgentSessionMessagePartsInput): void {
  const body = input.body ?? MessagePartBody.fromFreshParts(input.parts)
  writeAgentSessionMessagePartsTx(db, {
    sessionId: input.sessionId,
    messageId: input.messageId,
    order: body.partIds(),
    parts: body.toPartsMap(),
    positions: body.positions(),
    timestampMs: input.timestampMs
  })
}

type TerminalTool = Extract<CherryMessagePart, { state: 'output-error' | 'output-available' }>
function hasDeferredResult(part: CherryMessagePart): part is TerminalTool {
  return (
    isToolUIPart(part) &&
    ((part.state === 'output-available' && isDeferredToolOutput(part.output)) ||
      (part.state === 'output-error' && isDeferredToolOutput(part.resultProviderMetadata?.cherry?.deferredToolOutput)))
  )
}

const resultMetadata = z.record(z.string(), z.record(z.string(), z.json()))
const archivedSuccess = z.object({ output: z.unknown(), resultProviderMetadata: resultMetadata })
const archivedFailure = z.object({
  isError: z.literal(true),
  content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
  resultProviderMetadata: resultMetadata.optional()
})

function hydrateResult(part: TerminalTool, output: unknown): CherryMessagePart {
  if (part.state === 'output-available') {
    if (isDeferredToolOutput(part.output) && part.output.archivedProviderMetadata) {
      const stored = archivedSuccess.parse(output)
      return { ...part, ...stored }
    }
    return { ...part, output }
  }
  const failure = archivedFailure.safeParse(output)
  if (!failure.success) return part
  const restored = { ...part, errorText: failure.data.content[0].text }
  if (failure.data.resultProviderMetadata) restored.resultProviderMetadata = failure.data.resultProviderMetadata
  else delete restored.resultProviderMetadata
  return restored
}

function deferredToolRefPartId(part: TerminalTool): string | undefined {
  const result = toolResultValue(part)
  return isDeferredToolOutput(result) ? result.$deferredToolResult.partId : undefined
}

export function hydrateAgentSessionMessageDataTx<T extends AgentSessionMessageData>(
  db: DbOrTx,
  messageId: string,
  data: T,
  partIds?: readonly string[]
): T {
  const parts = data.parts
  if (!parts?.length) return data
  if (!parts.some(hasDeferredResult)) {
    return data
  }
  const stored = db
    .select({
      toolCallId: toolOutputs.toolCallId,
      partId: toolOutputs.partId,
      output: toolOutputs.output
    })
    .from(toolOutputs)
    .where(eq(toolOutputs.messageId, messageId))
    .all()
  if (stored.length === 0) return data
  const outputsByKey = new Map(stored.map((item) => [`${item.toolCallId}\0${item.partId}`, item.output]))
  let hydratedParts: typeof parts | undefined
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (!hasDeferredResult(part)) continue
    const refPartId = deferredToolRefPartId(part) ?? partIds?.[index]
    const specificKey = refPartId ? `${part.toolCallId}\0${refPartId}` : undefined
    const legacyKey = `${part.toolCallId}\0`
    const key =
      specificKey && outputsByKey.has(specificKey) ? specificKey : outputsByKey.has(legacyKey) ? legacyKey : undefined
    if (!key) continue
    hydratedParts ??= [...parts]
    hydratedParts[index] = hydrateResult(part, outputsByKey.get(key))
  }
  return hydratedParts ? { ...data, parts: hydratedParts } : data
}

export function hydrateAgentSessionMessageRowsTx<
  T extends { id: string; data: AgentSessionMessageStoredData & { parts: CherryMessagePart[] }; partIds?: string[] }
>(db: DbOrTx, rows: T[]): T[] {
  const deferredMessageIds: string[] = []
  for (const row of rows) {
    const parts = row.data.parts
    if (!parts?.length) continue
    if (parts.some(hasDeferredResult)) {
      deferredMessageIds.push(row.id)
    }
  }
  if (deferredMessageIds.length === 0) return rows

  const outputsByKey = new Map<string, unknown>()
  for (let index = 0; index < deferredMessageIds.length; index += SQLITE_INARRAY_CHUNK) {
    const stored = db
      .select({
        messageId: toolOutputs.messageId,
        toolCallId: toolOutputs.toolCallId,
        partId: toolOutputs.partId,
        output: toolOutputs.output
      })
      .from(toolOutputs)
      .where(inArray(toolOutputs.messageId, deferredMessageIds.slice(index, index + SQLITE_INARRAY_CHUNK)))
      .all()
    for (const item of stored) {
      outputsByKey.set(`${item.messageId}\0${item.toolCallId}\0${item.partId}`, item.output)
    }
  }
  if (outputsByKey.size === 0) return rows

  return rows.map((row) => {
    const parts = row.data.parts
    if (!parts?.length) return row
    let hydratedParts: typeof parts | undefined
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]
      if (!hasDeferredResult(part)) continue
      const refPartId = deferredToolRefPartId(part) ?? row.partIds?.[index]
      const specificKey = refPartId ? `${row.id}\0${part.toolCallId}\0${refPartId}` : undefined
      const legacyKey = `${row.id}\0${part.toolCallId}\0`
      const key =
        specificKey && outputsByKey.has(specificKey) ? specificKey : outputsByKey.has(legacyKey) ? legacyKey : undefined
      if (!key) continue
      hydratedParts ??= [...parts]
      hydratedParts[index] = hydrateResult(part, outputsByKey.get(key))
    }
    return hydratedParts ? { ...row, data: { ...row.data, parts: hydratedParts } } : row
  })
}

export function hydrateAgentSessionMessagePartRefsTx(
  db: DbOrTx,
  messageId: string,
  parts: CherryMessagePart[],
  partIds: readonly string[] | undefined,
  shouldHydratePart: (part: CherryMessagePart) => boolean
): CherryMessagePart[] {
  const candidates: Array<{ index: number; part: TerminalTool; refPartId: string }> = []
  for (const [index, part] of parts.entries()) {
    if (!hasDeferredResult(part) || !shouldHydratePart(part)) continue
    candidates.push({ index, part, refPartId: deferredToolRefPartId(part) ?? partIds?.[index] ?? '' })
  }
  if (candidates.length === 0) return parts

  const toolCallIds = [...new Set(candidates.map((c) => c.part.toolCallId))]
  const outputsByKey = new Map<string, unknown>()
  for (let i = 0; i < toolCallIds.length; i += SQLITE_INARRAY_CHUNK) {
    const rows = db
      .select({ toolCallId: toolOutputs.toolCallId, partId: toolOutputs.partId, output: toolOutputs.output })
      .from(toolOutputs)
      .where(
        and(
          eq(toolOutputs.messageId, messageId),
          inArray(toolOutputs.toolCallId, toolCallIds.slice(i, i + SQLITE_INARRAY_CHUNK))
        )
      )
      .all()
    for (const row of rows) {
      outputsByKey.set(`${row.toolCallId}\0${row.partId}`, row.output)
    }
  }

  let hydratedParts: CherryMessagePart[] | undefined
  for (const { index, part, refPartId } of candidates) {
    const specificKey = refPartId ? `${part.toolCallId}\0${refPartId}` : undefined
    const legacyKey = `${part.toolCallId}\0`
    const key =
      specificKey && outputsByKey.has(specificKey) ? specificKey : outputsByKey.has(legacyKey) ? legacyKey : undefined
    if (!key) continue
    hydratedParts ??= [...parts]
    hydratedParts[index] = hydrateResult(part, outputsByKey.get(key))
  }
  return hydratedParts ?? parts
}

export function ensureAgentSessionRootTx(db: DbOrTx, sessionId: string): string {
  const root = db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'root')))
    .get()
  if (root) return root.id
  const created = db
    .insert(messages)
    .values({
      sessionId,
      role: 'root',
      data: {},
      status: 'success'
    })
    .returning({ id: messages.id })
    .get()
  db.update(sessions).set({ activeNodeId: created.id }).where(eq(sessions.id, sessionId)).run()
  return created.id
}

export function getAgentSessionHead(db: DbOrTx, sessionId: string): string | null {
  const session = db
    .select({ activeNodeId: sessions.activeNodeId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  if (!session) throw DataApiErrorFactory.notFound('Session', sessionId)
  return session.activeNodeId
}

export function agentSessionPathIds(sessionId: string, head: string) {
  return sql`(with recursive path(id, parent_id) as (
    select id, parent_id from agent_session_message where session_id = ${sessionId} and id = ${head}
      and (not json_valid(data) or json_extract(data, '$.stagedFollowup') is null)
    union
    select m.id, m.parent_id from agent_session_message m join path p on m.id = p.parent_id
      where m.session_id = ${sessionId}
  ) select id from path)`
}

export function agentSessionDescendantIds(sessionId: string, messageId: string) {
  return sql`(with recursive descendants(id) as (
    select id from agent_session_message where session_id = ${sessionId} and id = ${messageId}
    union
    -- CROSS JOIN pins descendants as the outer loop so each step probes parent_idx instead of rescanning the session.
    select m.id from descendants d cross join agent_session_message m on m.parent_id = d.id and m.session_id = ${sessionId}
  ) select id from descendants)`
}

export function readStoredAgentSessionPath(
  db: DbOrTx,
  sessionId: string,
  head?: string | null,
  includePartIds = false
) {
  const selected = head ?? getAgentSessionHead(db, sessionId)
  if (!selected) return []
  const { result: rows, events } = captureMalformedJsonReads(() =>
    db
      .select({ ...getTableColumns(messages), provenance: messageProvenanceSql() })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), inArray(messages.id, agentSessionPathIds(sessionId, selected))))
      .all()
  )
  if (events.length > 0) {
    reportMalformedAgentSessionMessageRows(
      db,
      sessionId,
      rows.map((row) => row.id),
      events
    )
  }
  return attachAgentSessionMessagePartsTx(
    db,
    orderAgentSessionPath(rows, selected)
      .filter((row) => row.role !== 'root')
      .map(({ provenance, ...row }) => ({ ...row, ...(provenance && { provenance }) })),
    includePartIds
  )
}

export function readAgentSessionPath(db: DbOrTx, sessionId: string, head?: string | null, includePartIds = false) {
  return hydrateAgentSessionMessageRowsTx(db, readStoredAgentSessionPath(db, sessionId, head, includePartIds))
}

export function readAgentSessionAncestry(db: DbOrTx, sessionId: string, head: string) {
  const rows = db
    .select({ id: messages.id, parentId: messages.parentId })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), inArray(messages.id, agentSessionPathIds(sessionId, head))))
    .all()
  return orderAgentSessionPath(rows, head)
}

export function orderAgentSessionPath<T extends { id: string; parentId: string | null }>(
  rows: T[],
  selected: string
): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const path: T[] = []
  let row = byId.get(selected)
  while (row) {
    path.push(row)
    byId.delete(row.id)
    row = row.parentId ? byId.get(row.parentId) : undefined
  }
  return path.reverse()
}

export function validateAgentSessionParent(db: DbOrTx, sessionId: string, parentId: string): void {
  if (
    !db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.id, parentId)))
      .get()
  ) {
    throw DataApiErrorFactory.notFound('Message parent', parentId)
  }
}

export function advanceAgentSessionHeadTx(db: DbOrTx, sessionId: string, parentId: string, messageId: string): void {
  db.update(sessions)
    .set({ activeNodeId: messageId })
    .where(and(eq(sessions.id, sessionId), eq(sessions.activeNodeId, parentId)))
    .run()
}

interface VerifiedBranchEntry {
  readonly token: string
  readonly head: string
  readonly ancestors: Set<string>
  /** Oldest boundary ID of a verified `pos`-isolated suffix -> minimum `pos` strictly above that boundary. */
  readonly posSuffixMinByBoundary: Map<string, number>
}

const VERIFIED_BRANCH_CACHE_LIMIT = 16
const verifiedBranchCache = new WeakMap<object, Map<string, VerifiedBranchEntry>>()

export function readBranchCacheToken(db: DbOrTx): string | null {
  const [row] = db.all<{ tc: number; dv: number }>(
    sql`SELECT total_changes() AS tc, (SELECT data_version FROM pragma_data_version) AS dv`
  )
  return row && typeof row.tc === 'number' && typeof row.dv === 'number' ? `${row.tc}:${row.dv}` : null
}

function getOrCreateVerifiedBranch(db: DbOrTx, sessionId: string, head: string, token: string): VerifiedBranchEntry {
  let bySession = verifiedBranchCache.get(db)
  if (!bySession) {
    bySession = new Map()
    verifiedBranchCache.set(db, bySession)
  }
  const existing = bySession.get(sessionId)
  if (existing && existing.token === token && existing.head === head) {
    return existing
  }
  if (bySession.size >= VERIFIED_BRANCH_CACHE_LIMIT) {
    const oldestKey = bySession.keys().next().value
    if (oldestKey !== undefined) bySession.delete(oldestKey)
  }
  const created: VerifiedBranchEntry = {
    token,
    head,
    ancestors: new Set(),
    posSuffixMinByBoundary: new Map()
  }
  bySession.set(sessionId, created)
  return created
}

export function getVerifiedBranchEntry(
  db: DbOrTx,
  sessionId: string,
  head: string,
  token?: string | null
): VerifiedBranchEntry | undefined {
  const resolvedToken = token === undefined ? readBranchCacheToken(db) : token
  if (!resolvedToken) return undefined
  const entry = verifiedBranchCache.get(db)?.get(sessionId)
  return entry && entry.token === resolvedToken && entry.head === head ? entry : undefined
}

export function recordVerifiedBranchAncestors(
  db: DbOrTx,
  sessionId: string,
  head: string,
  ids: Iterable<string>,
  token?: string | null
): void {
  const resolvedToken = token === undefined ? readBranchCacheToken(db) : token
  if (!resolvedToken) return
  const entry = getOrCreateVerifiedBranch(db, sessionId, head, resolvedToken)
  for (const id of ids) entry.ancestors.add(id)
}

export function recordVerifiedPosSuffix(
  db: DbOrTx,
  sessionId: string,
  head: string,
  boundaryId: string,
  minPosAbove: number,
  token?: string | null
): void {
  const resolvedToken = token === undefined ? readBranchCacheToken(db) : token
  if (!resolvedToken) return
  const entry = getOrCreateVerifiedBranch(db, sessionId, head, resolvedToken)
  entry.posSuffixMinByBoundary.set(boundaryId, minPosAbove)
}

export interface AgentSessionPathWalkRow {
  readonly id: string
  readonly parentId: string | null
  readonly role: string
  readonly createdAt: number
}

/**
 * Walks at most `maxNodes` rows backward along `parent_id` without materializing the full branch.
 * Stops early at `root`/missing parent; deduplicates in order so corrupt cycles still terminate.
 */
export function walkAgentSessionPathOrderChunk(
  db: DbOrTx,
  sessionId: string,
  startId: string,
  maxNodes: number,
  requireStartNotStaged: boolean
): { rows: AgentSessionPathWalkRow[]; reachedEnd: boolean } {
  if (maxNodes <= 0) return { rows: [], reachedEnd: false }
  const startFilter = requireStartNotStaged
    ? sql`AND (NOT json_valid(data) OR json_extract(data, '$.stagedFollowup') IS NULL)`
    : sql``
  const raw = db.all<AgentSessionPathWalkRow>(sql`
    WITH RECURSIVE walk(id, parent_id, role, created_at, depth) AS (
      SELECT id, parent_id, role, created_at, 0
      FROM agent_session_message
      WHERE session_id = ${sessionId} AND id = ${startId} ${startFilter}
      UNION ALL
      SELECT m.id, m.parent_id, m.role, m.created_at, w.depth + 1
      FROM walk w
      JOIN agent_session_message m ON m.session_id = ${sessionId} AND m.id = w.parent_id
      WHERE w.parent_id IS NOT NULL AND w.depth < ${maxNodes - 1}
    )
    SELECT id, parent_id AS parentId, role, created_at AS createdAt FROM walk
  `)
  if (raw.length === 0) return { rows: [], reachedEnd: true }
  const seen = new Set<string>()
  const rows: AgentSessionPathWalkRow[] = []
  let hitCycle = false
  for (const row of raw) {
    if (seen.has(row.id)) {
      hitCycle = true
      break
    }
    seen.add(row.id)
    rows.push(row)
  }
  const last = rows.at(-1)
  // Reaching fewer than `maxNodes` rows means the last parent link was NULL or dangling.
  const reachedEnd = hitCycle || !last || last.parentId === null || raw.length < maxNodes
  return { rows, reachedEnd }
}

/** Checks whether `targetId` lies on `head`'s non-staged path within `maxSteps` parent hops. */
export function isAncestorOnAgentSessionPath(
  db: DbOrTx,
  sessionId: string,
  head: string,
  targetId: string,
  maxSteps: number,
  token?: string | null
): 'ancestor' | 'not-ancestor' | 'unknown' {
  const resolvedToken = token === undefined ? readBranchCacheToken(db) : token
  const cached = getVerifiedBranchEntry(db, sessionId, head, resolvedToken)
  if (cached?.ancestors.has(targetId)) return 'ancestor'
  const raw = db.all<{ id: string; parentId: string | null }>(sql`
    WITH RECURSIVE walk(id, parent_id, depth) AS (
      SELECT id, parent_id, 0
      FROM agent_session_message
      WHERE session_id = ${sessionId} AND id = ${head}
        AND (NOT json_valid(data) OR json_extract(data, '$.stagedFollowup') IS NULL)
      UNION ALL
      SELECT m.id, m.parent_id, w.depth + 1
      FROM walk w
      JOIN agent_session_message m ON m.session_id = ${sessionId} AND m.id = w.parent_id
      WHERE w.id != ${targetId} AND w.parent_id IS NOT NULL AND w.depth < ${maxSteps}
    )
    SELECT id, parent_id AS parentId FROM walk
  `)
  if (raw.length === 0) return 'not-ancestor'
  const seen = new Set<string>()
  for (const row of raw) {
    if (seen.has(row.id)) {
      recordVerifiedBranchAncestors(db, sessionId, head, seen, resolvedToken)
      return 'not-ancestor'
    }
    seen.add(row.id)
    if (row.id === targetId) {
      recordVerifiedBranchAncestors(db, sessionId, head, seen, resolvedToken)
      return 'ancestor'
    }
  }
  recordVerifiedBranchAncestors(db, sessionId, head, seen, resolvedToken)
  const last = raw.at(-1)!
  if (last.parentId === null || raw.length <= maxSteps) return 'not-ancestor'
  return 'unknown'
}
