import { and, eq, isNull, sql } from 'drizzle-orm'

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

import { publishCoordinatorDelivery } from './coordinatorEvents'
import { closeExpiredScheduleAssignmentTx, closeFailedProjectStartTx } from './coordinatorReply'

function deliveryTx(tx: DbOrTx, sessionId: string, id: string) {
  return tx
    .select({ status: inputs.deliveryStatus })
    .from(inputs)
    .where(and(eq(inputs.sessionId, sessionId), eq(inputs.id, id)))
    .get()
}

function hasPendingHelpTx(tx: DbOrTx, work: AssistantWorkRow) {
  return tx
    .select({ id: inputs.id })
    .from(inputs)
    .where(
      and(
        eq(inputs.sessionId, work.ownerSessionId),
        eq(inputs.deliverySenderSessionId, work.sessionId),
        sql`${inputs.deliveryStatus} IN ('accepted', 'delivering')`,
        sql`json_extract(${inputs.delivery}, '$.projectEvent.kind') = 'progress'`,
        sql`json_extract(${inputs.delivery}, '$.projectEvent.startId') = ${work.deliveryId}`,
        sql`json_extract(${inputs.delivery}, '$.projectEvent.recordOnly') IS NULL`
      )
    )
    .all()
    .some(({ id }) => pa.verifyProjectProgressTx(tx, work, id))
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
      (scheduled && assignment.deadlineAt <= now) ||
      assignment.projectRevision !== scope.revision
    )
      return 'unresolved' as const
    if (start.status !== 'consumed' && start.status !== 'failed') return
    const children = pa.assignmentChildrenStateTx(tx, work)
    if (children === 'pending') return
    if (children === 'unverified') return 'unresolved' as const
    if (start.status === 'failed') return scheduled ? ('unresolved' as const) : ('failed-start' as const)
    if (start.envelope.outcome !== 'success') return 'unresolved' as const
    if (!scheduled && hasPendingHelpTx(tx, work)) return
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
      if (check !== 'unresolved' && check !== 'failed-start') return check
      const assignment = readAssignmentTx(tx, work.deliveryId)
      if (!assignment || assignment.outcome) return
      if (check === 'failed-start')
        return closeFailedProjectStartTx(tx, work, assignment) ?? needsReview(tx, work.deliveryId)
      if (!works.isScheduledDeliveryTx(tx, work.deliveryId)) return needsReview(tx, work.deliveryId)
      return closeExpiredScheduleAssignmentTx(tx, work, assignment)
    })
    if (!result) continue
    changed = true
    if (result.notice) {
      messages.publishDeliveryChanges([result.notice])
      publishCoordinatorDelivery('receipt', result.notice)
    }
  }
  if (changed) publications.notify()
}
