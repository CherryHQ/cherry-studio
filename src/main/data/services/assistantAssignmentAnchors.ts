import { and, eq, gt, inArray, isNull, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { chunk } from 'es-toolkit'

import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import {
  assistantAssignmentTable as assignments,
  assistantWorkTable as works
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { readAgentSessionAncestry } from './agentSessionMessageTree'

const delivery = alias(messages, 'assignment_anchor_delivery')
const completion = alias(messages, 'assignment_anchor_completion')
const start = alias(works, 'assignment_accepted_start')
const newer = alias(works, 'assignment_anchor_newer_revision')

function openAssignmentWorkTx(tx: DbOrTx, sessionIds: string[]) {
  return tx
    .select({
      ownerSessionId: works.ownerSessionId,
      sessionId: works.sessionId,
      sourceId: works.sourceId,
      deliveryId: works.deliveryId,
      startId: assignments.deliveryId,
      reviewId: assignments.reviewDeliveryId,
      assignmentReplyAnchor: assignments.replyAnchor,
      deliveryReplyAnchor: sql<string | null>`json_extract(${delivery.data}, '$.deliveryReplyAnchor')`,
      assistantReplyId: delivery.replyId,
      completionId: completion.id
    })
    .from(assignments)
    .innerJoin(start, eq(assignments.deliveryId, start.deliveryId))
    .innerJoin(
      works,
      or(eq(works.deliveryId, assignments.deliveryId), eq(works.parentDeliveryId, assignments.deliveryId))
    )
    .leftJoin(delivery, and(eq(delivery.id, works.deliveryId), eq(delivery.sessionId, works.sessionId)))
    .leftJoin(
      completion,
      and(eq(completion.deliveryInReplyTo, works.deliveryId), eq(completion.sessionId, works.ownerSessionId))
    )
    .where(
      and(
        isNull(assignments.outcome),
        notExists(
          tx
            .select({ id: newer.deliveryId })
            .from(newer)
            .where(and(eq(newer.workRef, start.workRef), gt(newer.revision, start.revision)))
        ),
        or(inArray(works.ownerSessionId, sessionIds), inArray(works.sessionId, sessionIds)),
        or(
          eq(works.deliveryId, assignments.deliveryId),
          notExists(
            tx
              .select({ id: newer.deliveryId })
              .from(newer)
              .where(and(eq(newer.workRef, works.workRef), gt(newer.revision, works.revision)))
          )
        )
      )
    )
}

export function assertNoOpenAssignmentSessionsTx(tx: DbOrTx, sessionIds: readonly string[]): void {
  for (const ids of chunk([...new Set(sessionIds)], 500)) {
    const protectedWork = openAssignmentWorkTx(tx, ids).limit(1).get()
    if (protectedWork) {
      const id = ids.includes(protectedWork.sessionId) ? protectedWork.sessionId : protectedWork.ownerSessionId
      throw DataApiErrorFactory.resourceLocked('Agent session', id, 'an open project assignment')
    }
  }
}

export function changesOpenAssignmentHistoryTx(
  tx: DbOrTx,
  sessionId: string,
  changedIds: readonly string[],
  includeAncestors = false
): boolean {
  const work = openAssignmentWorkTx(tx, [sessionId]).all()
  const anchors = new Set(
    work.flatMap((row) => {
      const isStart = row.deliveryId === row.startId
      const ids = [
        ...(row.ownerSessionId === sessionId
          ? [row.sourceId, row.deliveryReplyAnchor, row.completionId, isStart ? row.assignmentReplyAnchor : null]
          : []),
        ...(row.sessionId === sessionId ? [row.deliveryId, row.assistantReplyId, isStart ? row.reviewId : null] : [])
      ]
      return ids.filter((id): id is string => typeof id === 'string')
    })
  )
  const changed = new Set(changedIds)
  if (changedIds.some((id) => anchors.has(id))) return true
  return (
    includeAncestors &&
    [...anchors].some((anchor) => readAgentSessionAncestry(tx, sessionId, anchor).some(({ id }) => changed.has(id)))
  )
}
