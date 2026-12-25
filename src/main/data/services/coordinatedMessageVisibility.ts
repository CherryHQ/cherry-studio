import { and, eq, inArray, not, type SQLWrapper, sql } from 'drizzle-orm'

import { application } from '@application'
import { agentSessionTable, ordinarySessionPurposeFilter } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'

import { agentSessionPathIds } from './agentSessionMessageTree'

export function coordinatedDeliverySql(delivery: SQLWrapper) {
  return sql<boolean>`coalesce(${delivery} ->> '$.coordinated', 0) = 1`
}

export function coordinatedMessageSql(
  data: SQLWrapper = messages.data,
  delivery: SQLWrapper = messages.delivery,
  parentId: SQLWrapper = messages.parentId,
  role: SQLWrapper = messages.role
) {
  return sql<boolean>`(
    coalesce(${data} ->> '$.coordinatedWork', 0) = 1 OR ${coordinatedDeliverySql(delivery)} OR
    (${role} = 'assistant' AND EXISTS (
      SELECT 1 FROM agent_session_message AS coordinated_input
      WHERE coordinated_input.id = ${parentId}
        AND ${coordinatedDeliverySql(sql`coordinated_input.delivery`)}
    ))
  )`
}

export function isCoordinatedMessage(sessionId: string, messageId: string): boolean {
  return Boolean(
    application
      .get('DbService')
      .getDb()
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.id, messageId), coordinatedMessageSql()))
      .get()
  )
}

/** Raw session evidence can outlive both the delivery and its assistant row. */
export function hasCoordinatedHistoryTx(tx: DbOrTx, sessionId: string): boolean {
  const work = tx
    .select({ id: assistantWorkTable.deliveryId })
    .from(assistantWorkTable)
    .where(eq(assistantWorkTable.sessionId, sessionId))
    .get()
  return Boolean(
    work ??
    tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), coordinatedMessageSql()))
      .get()
  )
}

export function hasCoordinatedNativeAncestorsTx(tx: DbOrTx, sessionId: string, messageId: string): boolean {
  return Boolean(
    tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          inArray(messages.id, agentSessionPathIds(sessionId, messageId, { stopAtContextBoundary: true })),
          coordinatedMessageSql()
        )
      )
      .get()
  )
}

export function isManagedSessionTx(tx: DbOrTx, sessionId: string): boolean {
  return Boolean(
    tx
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .where(and(eq(agentSessionTable.id, sessionId), not(ordinarySessionPurposeFilter)))
      .get()
  )
}

export function hasRunningCoordinatedDeliveryTx(tx: DbOrTx, sessionId: string): boolean {
  return Boolean(
    tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.deliveryStatus, 'delivering'),
          coordinatedDeliverySql(messages.delivery)
        )
      )
      .get()
  )
}
