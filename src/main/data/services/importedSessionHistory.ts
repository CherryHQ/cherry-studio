import { and, eq, gte, inArray, lt, ne, sql, type SQL } from 'drizzle-orm'
import * as z from 'zod'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { appStateTable } from '@data/db/schemas/appState'
import type { DbOrTx } from '@data/db/types'
import { loggerService } from '@logger'
import {
  AgentSessionImportMetadataSchema,
  MessageProvenanceSchema,
  type AgentSessionImportMetadata,
  type MessageProvenance
} from '@shared/data/types/conversationImport'

const logger = loggerService.withContext('DataApi:ImportedSessionHistory')

const sessionPrefix = 'conversation-import:session:'
const messagePrefix = 'conversation-import:message:'
const InitializationSchema = z.strictObject({
  nativeSessionId: z.string().uuid(),
  status: z.enum(['pending', 'ready']),
  messageCount: z.number().int().nonnegative(),
  nativePrefix: z
    .strictObject({ entryCount: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
    .optional()
})
const StateSchema = z.strictObject({
  version: z.literal(1),
  metadata: AgentSessionImportMetadataSchema,
  initialization: InitializationSchema.optional()
})
export type ImportedHistoryState = z.infer<typeof InitializationSchema>

function keyRange(prefix: string) {
  return and(gte(appStateTable.key, prefix), lt(appStateTable.key, prefix + '\uffff'))!
}

function parseImportedJson<T>(value: unknown, schema: z.ZodType<T>, label: string): T | null {
  if (value == null) return null
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value
    const result = schema.safeParse(parsed)
    if (result.success) return result.data
    logger.warn(`Invalid ${label} in app_state`, { error: result.error.message })
    return null
  } catch (error) {
    logger.warn(`Failed to parse ${label} JSON in app_state`, {
      error: error instanceof Error ? error.message : String(error)
    })
    return null
  }
}

export function importedMetadataSql(sessionId: SQL | typeof agentSessionTable.id) {
  return sql<AgentSessionImportMetadata | null>`(SELECT json_extract(value, '$.metadata') FROM app_state WHERE key = ${sessionPrefix} || ${sessionId} AND json_valid(value))`.mapWith(
    (value) => parseImportedJson(value, AgentSessionImportMetadataSchema, 'imported session metadata')
  )
}

export function messageProvenanceSql() {
  return sql<MessageProvenance | null>`(SELECT value FROM app_state WHERE key = ${messagePrefix} || ${agentSessionMessageTable.sessionId} || ':' || ${agentSessionMessageTable.id})`.mapWith(
    (value) => parseImportedJson(value, MessageProvenanceSchema, 'message provenance')
  )
}

export function isCodexSetupMessageSql(): SQL {
  return sql`EXISTS (
    SELECT 1 FROM app_state
    WHERE key = ${messagePrefix} || ${agentSessionMessageTable.sessionId} || ':' || ${agentSessionMessageTable.id}
      AND json_extract(value, '$.source') = 'codex'
      AND json_extract(value, '$.isSetup') = 1
  )`
}

export function findImportedSessionTx(tx: DbOrTx, source: string, originalSessionId: string) {
  return tx
    .select({ session: agentSessionTable })
    .from(appStateTable)
    .innerJoin(
      agentSessionTable,
      eq(agentSessionTable.id, sql`substr(${appStateTable.key}, ${sessionPrefix.length + 1})`)
    )
    .where(
      and(
        keyRange(sessionPrefix),
        sql`json_extract(${appStateTable.value}, '$.metadata.source') = ${source}`,
        sql`json_extract(${appStateTable.value}, '$.metadata.originalSessionId') = ${originalSessionId}`
      )
    )
    .limit(1)
    .get()?.session
}

const ORDERED_IMPORT_SOURCES = new Set(['workbuddy', 'claude-code', 'codex', 'dsh'])

export function hasImportedMessageOrder(db: DbOrTx, sessionId: string): boolean {
  const prefix = messagePrefix + sessionId + ':'
  return Boolean(
    db
      .select({ key: appStateTable.key })
      .from(appStateTable)
      .where(
        and(
          keyRange(prefix),
          sql`json_extract(${appStateTable.value}, '$.source') IN ('workbuddy', 'claude-code', 'codex', 'dsh')`
        )
      )
      .limit(1)
      .get()
  )
}

export function inspectSessionProvenance(db: DbOrTx, sessionId: string): { hasAny: boolean; hasOrdered: boolean } {
  const prefix = messagePrefix + sessionId + ':'
  const first = db
    .select({ source: sql<string | null>`json_extract(${appStateTable.value}, '$.source')` })
    .from(appStateTable)
    .where(keyRange(prefix))
    .limit(1)
    .get()
  if (!first) return { hasAny: false, hasOrdered: false }
  if (first.source && ORDERED_IMPORT_SOURCES.has(first.source)) return { hasAny: true, hasOrdered: true }
  return { hasAny: true, hasOrdered: hasImportedMessageOrder(db, sessionId) }
}

export function setImportedMetadataTx(tx: DbOrTx, sessionId: string, metadata: AgentSessionImportMetadata): void {
  tx.insert(appStateTable)
    .values({
      key: sessionPrefix + sessionId,
      value: { version: 1, metadata: AgentSessionImportMetadataSchema.parse(metadata) }
    })
    .run()
}

export function setMessageProvenanceTx(
  tx: DbOrTx,
  sessionId: string,
  messageId: string,
  provenance: MessageProvenance
): void {
  tx.insert(appStateTable)
    .values({
      key: messagePrefix + sessionId + ':' + messageId,
      value: { source: provenance.source, sourceOrder: provenance.sourceOrder, isSetup: provenance.isSetup }
    })
    .run()
}

export function deleteMessageProvenanceTx(tx: DbOrTx, sessionId: string, messageId: string): void {
  tx.delete(appStateTable)
    .where(eq(appStateTable.key, messagePrefix + sessionId + ':' + messageId))
    .run()
}

export function deleteMessageProvenancesTx(tx: DbOrTx, sessionId: string, messageIds: readonly string[]): void {
  if (messageIds.length === 0) return
  for (let i = 0; i < messageIds.length; i += 500) {
    const keys = messageIds.slice(i, i + 500).map((id) => messagePrefix + sessionId + ':' + id)
    tx.delete(appStateTable).where(inArray(appStateTable.key, keys)).run()
  }
}

export function refreshImportedHistoryMessageCountTx(tx: DbOrTx, sessionId: string): void {
  const row = tx
    .select()
    .from(appStateTable)
    .where(eq(appStateTable.key, sessionPrefix + sessionId))
    .get()
  if (!row) return
  const state = StateSchema.parse(row.value)
  if (state.initialization) {
    state.initialization.messageCount = tx
      .select({ count: sql<number>`count(*)` })
      .from(agentSessionMessageTable)
      .where(and(eq(agentSessionMessageTable.sessionId, sessionId), ne(agentSessionMessageTable.role, 'root')))
      .get()!.count
    tx.update(appStateTable).set({ value: state }).where(eq(appStateTable.key, row.key)).run()
  }
}

export function getImportedHistoryState(db: DbOrTx, sessionId: string): ImportedHistoryState | undefined {
  const row = db
    .select()
    .from(appStateTable)
    .where(eq(appStateTable.key, sessionPrefix + sessionId))
    .get()
  return row ? StateSchema.parse(row.value).initialization : undefined
}
export function queueImportedHistoryTx(
  tx: DbOrTx,
  sessionId: string,
  nativeSessionId: string,
  messageCount: number
): void {
  tx.update(appStateTable)
    .set({
      value: sql`json_set(${appStateTable.value}, '$.initialization', json(${JSON.stringify({ nativeSessionId, status: 'pending', messageCount })}))`
    })
    .where(eq(appStateTable.key, sessionPrefix + sessionId))
    .run()
}
export function completeImportedHistoryTx(tx: DbOrTx, sessionId: string, state: ImportedHistoryState): void {
  tx.update(appStateTable)
    .set({
      value: sql`json_set(${appStateTable.value}, '$.initialization', json(${JSON.stringify({ ...state, status: 'ready' })}))`
    })
    .where(eq(appStateTable.key, sessionPrefix + sessionId))
    .run()
}
export function deleteImportedHistoryTx(tx: DbOrTx, sessionIds: readonly string[]): void {
  for (const id of sessionIds) {
    tx.delete(appStateTable)
      .where(eq(appStateTable.key, sessionPrefix + id))
      .run()
    tx.delete(appStateTable)
      .where(keyRange(messagePrefix + id + ':'))
      .run()
  }
}
