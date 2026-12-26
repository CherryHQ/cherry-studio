import { and, eq, isNull, sql } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'

import { application } from '@application'
import { agentSessionMessageTable as inputs } from '@data/db/schemas/agentSessionMessage'
import { assistantAssignmentTable as assignments, type AssistantWorkRow } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { classifyDatabaseFailure } from '@data/failureFacts'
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
import { isCancellation } from '@shared/utils/errorReporting'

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
    return { senderAgentId: owner.agentId, senderMessageId: assignment.replyAnchor, parentId }
  } catch (error) {
    if (isDataApiError(error) && error.status < 500) return 'unresolved' as const
    throw error
  }
}

class AssignmentRecoveryError extends Error {}

function reconcileAssignmentTx(tx: DbOrTx, work: AssistantWorkRow) {
  try {
    const check = checkTx(tx, work, Date.now())
    if (!check) return
    const { deliveryId } = work
    if (check === 'unresolved' || check === 'failed-start') {
      const assignment = readAssignmentTx(tx, deliveryId)
      if (!assignment || assignment.outcome) return
      if (check === 'failed-start')
        return closeFailedProjectStartTx(tx, work, assignment) ?? needsReview(tx, deliveryId)
      if (!works.isScheduledDeliveryTx(tx, deliveryId)) return needsReview(tx, deliveryId)
      return closeExpiredScheduleAssignmentTx(tx, work, assignment)
    }
    const notice = messages.acceptCoordinatorNoticeTx(tx, {
      ...check,
      senderSessionId: work.ownerSessionId,
      receiverSessionId: work.sessionId,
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
    if (
      isCancellation(error) ||
      (isDataApiError(error) && error.status >= 500) ||
      error instanceof DrizzleQueryError ||
      classifyDatabaseFailure(error).reason.startsWith('sqlite_')
    )
      throw error
    // Only failures inside this assignment can be deferred. BEGIN, COMMIT and ROLLBACK must still stop the sweep.
    throw new AssignmentRecoveryError('Could not recover project assignment', { cause: error })
  }
}

/** Reconcile durable facts after native recovery. A consumed start is never replayed. */
export async function reconcileAssignments(sessionId?: string): Promise<void> {
  const service = application.get('AgentSessionDeliveryService')
  const paused = () => service.isWriteQuiesced || application.get('AiStreamManager').isWriteQuiesced
  if (paused()) return
  const db = application.get('DbService')
  const open = openAssignmentsTx(db.getDb(), { sessionId })
  const failures: unknown[] = []
  let changed = false
  try {
    for (const { work } of open) {
      if (paused()) break
      let result
      try {
        result = db.withWriteTx((tx) => reconcileAssignmentTx(tx, work))
      } catch (error) {
        if (!(error instanceof AssignmentRecoveryError)) throw error
        failures.push(error.cause)
        continue
      }
      if (!result) continue
      changed = true
      if (result.notice) {
        messages.publishDeliveryChanges([result.notice])
        publishCoordinatorDelivery('receipt', result.notice)
      }
    }
  } catch (error) {
    failures.push(error)
  } finally {
    if (changed) publications.notify()
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, 'Could not recover project assignments')
}
