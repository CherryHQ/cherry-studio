import { and, asc, eq, isNull } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import type { AgentTaskRunRow } from '@data/db/schemas/agentTaskRun'
import {
  assistantAssignmentTable as assignments,
  assistantWorkTable as works
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { readMaterialPartsTx } from '@data/services/assistantMaterials'

const replies = alias(messages, 'scheduled_review_receipts')
const sources = alias(messages, 'scheduled_review_sources')

/** The identity comes from the accepted work, never from text in an assistant reply. */
export function hasScheduledWorkTx(tx: DbOrTx, run: AgentTaskRunRow) {
  if (!run.inputMessageId || !run.targetSessionId) return false
  return Boolean(
    tx
      .select({ id: works.deliveryId })
      .from(works)
      .where(
        and(
          eq(works.ownerSessionId, run.targetSessionId),
          eq(works.sourceId, run.inputMessageId),
          isNull(works.parentDeliveryId)
        )
      )
      .get()
  )
}

export interface ScheduleReview {
  readyAt: number
  results: { item: number; status: string; text?: string }[]
}

/** Collect terminal receipts from the issuing private branch. Progress is never a completion. */
export function scheduledReviewTx(tx: DbOrTx, run: AgentTaskRunRow): ScheduleReview | undefined {
  if (
    run.reasonCode !== 'awaiting-work' ||
    run.status !== 'running' ||
    !run.targetSessionId ||
    !run.inputMessageId ||
    !run.assistantMessageId
  )
    return
  const rows = tx
    .select({ work: works, assignment: assignments, receipt: replies, source: sources, request: messages })
    .from(works)
    .innerJoin(sources, and(eq(sources.id, works.sourceId), eq(sources.sessionId, works.ownerSessionId)))
    .leftJoin(messages, and(eq(messages.id, works.deliveryId), eq(messages.sessionId, works.sessionId)))
    .leftJoin(assignments, eq(assignments.deliveryId, works.deliveryId))
    .leftJoin(
      replies,
      and(eq(replies.deliveryInReplyTo, works.deliveryId), eq(replies.sessionId, works.ownerSessionId))
    )
    .where(
      and(
        eq(works.ownerSessionId, run.targetSessionId),
        eq(works.sourceId, run.inputMessageId),
        isNull(works.parentDeliveryId)
      )
    )
    .orderBy(asc(works.item))
    .all()
  if (!rows.length) return
  let readyAt = run.createdAt
  const perItem = Math.min(16_000, Math.floor(48_000 / rows.length))
  const results: ScheduleReview['results'] = []
  for (const { work, assignment, receipt, source, request } of rows) {
    if (assignment && !assignment.outcome && !assignment.needsReview) return
    if (!assignment && (request?.deliveryStatus === 'accepted' || request?.deliveryStatus === 'delivering')) return
    const from = receipt?.delivery
    const sameBranch =
      source.data.managedScheduleRunId === run.id &&
      source.replyId === run.assistantMessageId &&
      source.contextId &&
      receipt?.parentId === run.assistantMessageId &&
      receipt.contextId === source.contextId &&
      receipt.data.managedScheduleRunId === run.id
    const verified =
      sameBranch &&
      receipt?.role === 'user' &&
      receipt.status === 'success' &&
      receipt.deliveryStatus === 'consumed' &&
      from?.coordinated &&
      from.sender.sessionId === work.sessionId &&
      from.sender.agentId === work.agentId &&
      from.receiver.sessionId === run.targetSessionId &&
      from.receiver.agentId === run.agentId &&
      receipt.deliverySenderSessionId === work.sessionId &&
      (assignment
        ? assignment.finalDeliveryId === receipt.id &&
          from.projectEvent?.kind === 'final' &&
          from.projectEvent.startId === work.deliveryId
        : !from.projectEvent &&
          from.outcome &&
          request?.delivery?.outcome === from.outcome &&
          (from.outcome !== 'success' || request.replyId === from.sourceMessageId))
    readyAt = Math.max(readyAt, receipt?.createdAt ?? request?.updatedAt ?? work.createdAt)
    const status = verified ? (assignment?.outcome ?? from?.outcome ?? 'unavailable') : 'unavailable'
    if (!receipt || (status !== 'success' && status !== 'partial')) {
      results.push({ item: work.item, status })
      continue
    }
    const text = readMaterialPartsTx(tx, run.targetSessionId, receipt.id)
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n')
    const excerpt = text.slice(0, perItem)
    results.push({ item: work.item, status: excerpt.length < text.length ? 'partial' : status, text: excerpt })
  }
  const manifest = rows.find((row) => row.work.jointItems)?.work.jointItems
  manifest?.forEach((_title, index) => {
    if (!results.some((item) => item.item === index + 1)) results.push({ item: index + 1, status: 'unassigned' })
  })
  return { readyAt, results }
}
