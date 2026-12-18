import { and, eq, isNull } from 'drizzle-orm'

import { application } from '@application'
import { agentSessionMessageTable as inputs } from '@data/db/schemas/agentSessionMessage'
import { assistantAssignmentTable as assignments, type AssistantWorkRow } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import {
  activeAssignmentDeliveryTx,
  currentChildWorkTx,
  openAssignmentsTx,
  readAssignmentTx
} from '@data/services/assistantAssignments'
import { readProjectTx } from '@data/services/assistantProjects'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'

import { closeExpiredScheduleAssignmentTx } from './coordinatorReply'

function deliveryTx(tx: DbOrTx, sessionId: string, id: string) {
  return tx
    .select({ status: inputs.deliveryStatus })
    .from(inputs)
    .where(and(eq(inputs.sessionId, sessionId), eq(inputs.id, id)))
    .get()
}

function waitForChildrenTx(tx: DbOrTx, work: AssistantWorkRow) {
  for (const child of currentChildWorkTx(tx, work.deliveryId)) {
    const request = works.verifyTx(tx, child, work.sessionId, child.sessionId)
    if (request.status === 'accepted' || request.status === 'delivering') return 'pending'
    const reply = tx
      .select({ id: inputs.id, status: inputs.deliveryStatus })
      .from(inputs)
      .where(and(eq(inputs.sessionId, work.sessionId), eq(inputs.deliveryInReplyTo, child.deliveryId)))
      .get()
    if (!reply || reply.status === 'failed' || request.envelope.error?.code === 'EXTERNAL_OUTCOME_UNKNOWN')
      return 'uncertain'
    if (reply.status === 'accepted' || reply.status === 'delivering') return 'pending'
  }
  return 'settled'
}

function needsReview(tx: DbOrTx, deliveryId: string) {
  tx.update(assignments)
    .set({ needsReview: true })
    .where(and(eq(assignments.deliveryId, deliveryId), isNull(assignments.outcome)))
    .run()
  return { notice: undefined }
}

function checkTx(tx: DbOrTx, work: AssistantWorkRow, now: number) {
  const { sessionId, deliveryId, ownerSessionId } = work
  const assignment = readAssignmentTx(tx, deliveryId)
  if (!assignment || assignment.outcome || works.currentTx(tx, work.workRef)?.deliveryId !== deliveryId) return
  try {
    const scheduled = works.isScheduledDeliveryTx(tx, deliveryId)
    if (assignment.needsReview && !scheduled) return
    if (scheduled) {
      if (
        activeAssignmentDeliveryTx(tx, work) ||
        currentChildWorkTx(tx, deliveryId).some(
          (child) => deliveryTx(tx, child.sessionId, child.deliveryId)?.status === 'delivering'
        )
      )
        return
      try {
        pa.assertScheduledWorkTx(tx, work)
      } catch (error) {
        if (isDataApiError(error) && error.code === ErrorCode.RESOURCE_LOCKED) return
        throw error
      }
    }
    const scope = readProjectTx(tx, work.workspaceId)
    if (scope.state !== 'active') return
    if (assignment.needsReview) return 'unresolved' as const
    const start = works.verifyTx(tx, work, ownerSessionId, sessionId)
    const owner = pa.getGlobalBindingTx(tx)
    if (
      !owner ||
      owner.mainSessionId !== ownerSessionId ||
      owner.agentId !== start.envelope.sender.agentId ||
      assignment.deadlineAt <= now ||
      assignment.projectRevision !== scope.revision ||
      start.status === 'failed'
    )
      return 'unresolved' as const
    if (start.status !== 'consumed') return
    if (start.envelope.outcome !== 'success') return 'unresolved' as const
    const children = waitForChildrenTx(tx, work)
    if (children === 'pending') return
    if (children === 'uncertain') return 'unresolved' as const
    if (assignment.reviewDeliveryId) {
      const prior = deliveryTx(tx, sessionId, assignment.reviewDeliveryId)
      if (prior?.status === 'accepted' || prior?.status === 'delivering') return
      return 'unresolved' as const
    }
    const parentId = messages.branchTip(sessionId, deliveryId, tx)
    const notice = messages.acceptCoordinatorNoticeTx(tx, {
      senderAgentId: owner.agentId,
      senderSessionId: ownerSessionId,
      senderMessageId: assignment.replyAnchor,
      receiverSessionId: sessionId,
      parentId,
      projectEvent: { kind: 'review', startId: deliveryId, sourceId: work.sourceId, fingerprint: deliveryId },
      content:
        'Review this open assignment once. Use list_work to check accepted items and results. Do not repeat accepted work. Report the verified outcome or a blocker with reply.'
    })
    tx.update(assignments)
      .set({ reviewDeliveryId: notice.id })
      .where(
        and(eq(assignments.deliveryId, deliveryId), isNull(assignments.reviewDeliveryId), isNull(assignments.outcome))
      )
      .run()
    return { notice }
  } catch (error) {
    if (isDataApiError(error)) return 'unresolved' as const
    throw error
  }
}

/** Reconcile durable facts after native recovery. A consumed start is never replayed. */
export async function reconcileAssignments(sessionId?: string): Promise<void> {
  const service = application.get('AgentSessionDeliveryService')
  if (service.isWriteQuiesced || application.get('AiStreamManager').isWriteQuiesced) return
  const db = application.get('DbService')
  const open = openAssignmentsTx(db.getDb(), { sessionId })
  let changed = false
  for (const { work } of open) {
    const result = db.withWriteTx((tx) => {
      const check = checkTx(tx, work, Date.now())
      if (check !== 'unresolved') return check
      if (!works.isScheduledDeliveryTx(tx, work.deliveryId)) return needsReview(tx, work.deliveryId)
      const assignment = readAssignmentTx(tx, work.deliveryId)
      if (!assignment || assignment.outcome) return
      return closeExpiredScheduleAssignmentTx(tx, work, assignment)
    })
    if (!result) continue
    changed = true
    if (result.notice) {
      messages.publishDeliveryChanges([result.notice])
      service.kick(result.notice.sessionId)
    }
  }
  if (changed) publications.notify()
}
