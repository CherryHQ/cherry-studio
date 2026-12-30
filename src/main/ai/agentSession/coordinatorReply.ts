import { createHash } from 'node:crypto'

import { and, desc, eq, isNull, or, sql } from 'drizzle-orm'

import { application } from '@application'
import {
  agentSessionMessageTable as inputs,
  type CoordinatorArtifactRegistration
} from '@data/db/schemas/agentSessionMessage'
import {
  assistantAssignmentTable as assignments,
  assistantWorkTable as works,
  type AssistantAssignmentRow,
  type AssistantWorkRow
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { confirmedStartFailureTx, currentChildWorkTx, readAssignmentTx } from '@data/services/assistantAssignments'
import {
  artifactMessageTx,
  assignmentDraftTx,
  coordinatorResultFilePartsTx,
  hasMaterialFileRefTx,
  readMaterialFileEntryTx,
  readMaterialPartsTx,
  recordCoordinatorArtifactsTx
} from '@data/services/assistantMaterials'
import { projectWorkTitleTx } from '@data/services/AssistantPublicationService'
import { assistantWorkService as workService } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { DataApiErrorFactory, isDataApiError } from '@shared/data/api/errors'
import { readCherryMeta } from '@shared/data/types/uiParts'

import { publishCoordinatorDelivery } from './coordinatorEvents'
import type { ResultAttachment } from './coordinatorPublication'
import { assertCoordinatorTurn, type TrustedTurn } from './paAccess'

export type ParentReply = {
  assignment_id?: string
  message: string
  final: boolean
  needs_attention?: boolean
  outcome?: NonNullable<AssistantAssignmentRow['outcome']>
  attachments?: readonly ResultAttachment[]
}

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Current project assignment')
}

function candidatesTx(tx: DbOrTx, origin: TrustedTurn, closed = false) {
  const binding = pa.getCoordinatorBindingTx(tx, origin.sessionId)
  if (!binding?.workspaceId) return []
  const source = pa.projectTurnTx(tx, origin.sessionId, origin.sourceRef, origin.turnRef)
  if (!source) return []
  const global = pa.getGlobalBindingTx(tx)
  if (!global) return []
  const publicSource = workService.isPublicTx(tx, source.parent)
  return tx
    .select({ work: works, obligation: assignments })
    .from(assignments)
    .innerJoin(works, eq(works.deliveryId, assignments.deliveryId))
    .leftJoin(inputs, eq(inputs.id, assignments.finalDeliveryId))
    .where(
      and(
        eq(works.ownerSessionId, global.mainSessionId),
        eq(works.sessionId, origin.sessionId),
        eq(works.workspaceId, binding.workspaceId),
        or(
          isNull(assignments.outcome),
          closed
            ? and(
                eq(inputs.deliveryInReplyTo, works.deliveryId),
                sql`json_extract(${inputs.delivery}, '$.projectEvent.sourceId') = ${origin.sourceRef}`,
                sql`json_extract(${inputs.data}, '$.deliveryReplyAnchor') = ${origin.turnRef}`
              )
            : undefined
        )
      )
    )
    .orderBy(works.createdAt, works.deliveryId)
    .all()
    .flatMap(({ work, obligation }) => {
      const same = source.parent.deliveryId === work.deliveryId
      if (!same) {
        const canShare = source.mode === 'active' || (source.mode === 'replay' && !!obligation.finalDeliveryId)
        if (!canShare || !publicSource || !workService.isPublicTx(tx, work)) return []
      }
      if (
        !obligation.outcome &&
        (obligation.needsReview ||
          ((!same || !publicSource) && obligation.deadlineAt <= Date.now()) ||
          (obligation.projectRevision !== source.project.revision && source.mode !== 'settle'))
      )
        return []
      try {
        const start = workService.verifyTx(tx, work, global.mainSessionId, origin.sessionId)
        if (start.envelope.sender.agentId !== global.agentId) return []
        const choice = {
          assignment_id: work.deliveryId,
          work_id: work.workRef,
          title: projectWorkTitleTx(tx, work),
          acceptance: obligation.acceptance,
          revision: work.revision
        }
        return [{ work, obligation, choice, status: start.status, publicSource }]
      } catch (error) {
        if (isDataApiError(error)) return []
        throw error
      }
    })
}

export function listParentAssignments(origin: TrustedTurn) {
  assertCoordinatorTurn(origin)
  const tx = application.get('DbService').getDb()
  return candidatesTx(tx, origin).map(({ work, choice, status, publicSource }) => {
    if (!publicSource || status === 'accepted') return choice
    // A sibling may receive its own report without becoming a dispatch or cancellation target.
    const results = assignmentFilesTx(tx, origin, work).map(({ name, delivery_id, file_entry_id }) => ({
      name,
      delivery_id,
      file_entry_id
    }))
    return results.length ? { ...choice, results } : choice
  })
}

export class InvalidReplyError extends Error {}

export class AssignmentChoiceRequired extends Error {
  readonly code = 'AMBIGUOUS_TARGET'
  constructor(readonly choices: ReturnType<typeof listParentAssignments>) {
    super('Select a current assignment_id.')
  }
}

export class AssignmentNotReady extends Error {
  constructor(readonly code: 'CHILD_WORK_PENDING' | 'CHILD_RESULT_UNVERIFIED') {
    super(
      code === 'CHILD_WORK_PENDING'
        ? 'Child work or a reply is pending. Report progress if helpful, then end this turn. Do not poll or redispatch.'
        : 'A child result could not be verified. Check the existing work and report the gap without repeating the action.'
    )
  }
}

function assignmentFilesTx(tx: DbOrTx, origin: TrustedTurn, parent: AssistantWorkRow) {
  const candidates: (ResultAttachment & { name: string; artifact: CoordinatorArtifactRegistration })[] = []
  const draft = assignmentDraftTx(tx, parent)
  for (const artifact of draft?.data.coordinatorArtifacts ?? []) {
    if (!draft || !artifact.path.startsWith(parent.deliveryId + '/')) continue
    const file = readMaterialFileEntryTx(tx, artifact.fileEntryId)
    if (file?.origin !== 'internal' || !hasMaterialFileRefTx(tx, draft.id, file.id)) continue
    candidates.push({
      delivery_id: parent.deliveryId,
      file_entry_id: file.id,
      name: file.ext ? file.name + '.' + file.ext : file.name,
      artifact
    })
  }
  for (const row of currentChildWorkTx(tx, parent.deliveryId)) {
    if (row.ownerSessionId !== origin.sessionId) continue
    const receipt = tx
      .select({ id: inputs.id })
      .from(inputs)
      .where(and(eq(inputs.sessionId, origin.sessionId), eq(inputs.deliveryInReplyTo, row.deliveryId)))
      .get()
    if (!receipt) continue
    const result = pa.readCoordinatorReceipt(origin.sessionId, receipt.id, tx)
    if (result?.outcome !== 'success' || (result.status !== 'consumed' && receipt.id !== origin.sourceRef)) continue
    for (const file of coordinatorResultFilePartsTx(tx, row.deliveryId)) {
      const fileEntryId = readCherryMeta(file)?.fileEntryId
      if (!fileEntryId || !hasMaterialFileRefTx(tx, receipt.id, fileEntryId)) continue
      candidates.push({
        delivery_id: row.deliveryId,
        file_entry_id: fileEntryId,
        name: file.filename || 'file',
        artifact: { fileEntryId, mediaType: file.mediaType, url: file.url, path: row.workRef + '/' + fileEntryId }
      })
    }
  }
  return candidates
}

function returnFilesTx(
  tx: DbOrTx,
  origin: TrustedTurn,
  parent: AssistantWorkRow,
  filesToReturn: readonly ResultAttachment[]
) {
  if (!filesToReturn.length) return []
  if (new Set(filesToReturn.map((file) => file.file_entry_id)).size !== filesToReturn.length) unavailable()
  const candidates = assignmentFilesTx(tx, origin, parent)
  const selected = filesToReturn.map(
    (file) =>
      candidates.find((row) => row.delivery_id === file.delivery_id && row.file_entry_id === file.file_entry_id)
        ?.artifact ?? unavailable()
  )
  const start = artifactMessageTx(tx, origin.sessionId, parent.deliveryId)
  recordCoordinatorArtifactsTx(tx, start, selected)
  const files = coordinatorResultFilePartsTx(tx, parent.deliveryId)
  return selected.map(
    (entry) => files.find((file) => readCherryMeta(file)?.fileEntryId === entry.fileEntryId) ?? unavailable()
  )
}

export function latestProjectProgressTx(tx: DbOrTx, work: AssistantWorkRow) {
  const row = tx
    .select({ id: inputs.id })
    .from(inputs)
    .where(
      and(
        eq(inputs.sessionId, work.ownerSessionId),
        sql`json_extract(${inputs.delivery}, '$.projectEvent.kind') = 'progress'`,
        sql`json_extract(${inputs.delivery}, '$.projectEvent.startId') = ${work.deliveryId}`
      )
    )
    .orderBy(desc(inputs.createdAt), desc(inputs.id))
    .limit(1)
    .get()
  if (!row || !pa.verifyProjectProgressTx(tx, work, row.id)) return
  const [part] = readMaterialPartsTx(tx, work.ownerSessionId, row.id)
  return part?.type === 'text' ? { message_id: row.id, message: part.text } : undefined
}

function reportTx(
  tx: DbOrTx,
  work: AssistantWorkRow,
  obligation: AssistantAssignmentRow,
  sourceId: string,
  senderMessageId: string,
  input: ParentReply,
  origin?: TrustedTurn
) {
  const kind = input.final ? 'final' : 'progress'
  const needsAttention = !input.final && input.needs_attention === true
  const message = input.message.trim()
  if (!message) unavailable()
  if (input.final !== (input.outcome !== undefined))
    throw new InvalidReplyError('Include outcome for final=true. Omit outcome for a progress report.')
  if (input.attachments?.length && (!origin || (input.outcome !== 'success' && input.outcome !== 'partial')))
    throw new InvalidReplyError('Return attachments only with a final success or partial outcome.')
  const startId = work.deliveryId
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        kind,
        sourceId,
        startId,
        message,
        input.outcome,
        input.attachments?.map((file) => [file.delivery_id, file.file_entry_id]) ?? [],
        // Preserve existing fingerprints while allowing an identical update to request help.
        ...(needsAttention ? ['needs_attention'] : [])
      ])
    )
    .digest('base64url')
  const receipt = (deliveryId: string) => ({ assignmentId: startId, deliveryId })
  if (obligation.finalDeliveryId) {
    const final = tx
      .select({ delivery: inputs.delivery })
      .from(inputs)
      .where(eq(inputs.id, obligation.finalDeliveryId))
      .get()
    if (final?.delivery?.projectEvent?.fingerprint !== fingerprint) unavailable()
    return { result: receipt(obligation.finalDeliveryId) }
  }
  if (!input.final) {
    const seen = tx
      .select({ id: inputs.id })
      .from(inputs)
      .where(
        and(
          eq(inputs.sessionId, work.ownerSessionId),
          eq(inputs.deliverySenderSessionId, work.sessionId),
          sql`json_extract(${inputs.delivery},'$.projectEvent.fingerprint')=${fingerprint}`
        )
      )
      .get()
    if (seen) return { result: receipt(seen.id) }
  }
  if (input.final && origin) {
    const children = pa.assignmentChildrenStateTx(tx, work, origin.sourceRef)
    if (children === 'pending') throw new AssignmentNotReady('CHILD_WORK_PENDING')
    if (children === 'unverified' && input.outcome === 'success')
      throw new AssignmentNotReady('CHILD_RESULT_UNVERIFIED')
  }
  const files = origin && input.attachments ? returnFilesTx(tx, origin, work, input.attachments) : []
  const parentId = messages.coordinatorReceiptParentTx(
    tx,
    work.ownerSessionId,
    obligation.replyAnchor,
    startId,
    work.sessionId
  )
  const notice = messages.acceptCoordinatorNoticeTx(tx, {
    senderAgentId: work.agentId,
    senderSessionId: work.sessionId,
    senderMessageId,
    receiverSessionId: work.ownerSessionId,
    parentId,
    projectEvent: {
      kind,
      startId,
      sourceId,
      fingerprint,
      ...(!input.final && !needsAttention && { recordOnly: true as const })
    },
    ...(input.final && { inReplyTo: startId }),
    parts: [{ type: 'text', text: message }, ...files]
  })
  if (input.final) {
    const written = tx
      .update(assignments)
      .set({ outcome: input.outcome, finalDeliveryId: notice.id, needsReview: false })
      .where(and(eq(assignments.deliveryId, startId), isNull(assignments.outcome)))
      .run()
    if (written.changes !== 1) unavailable()
    messages.retirePendingProjectProgressTx(tx, work.ownerSessionId, work.sessionId, startId)
  }
  return { result: receipt(notice.id), notice }
}

function publish(report: ReturnType<typeof reportTx>) {
  if (report.notice) {
    messages.publishDeliveryChanges([report.notice])
    if (!report.notice.delivery?.projectEvent?.recordOnly) publishCoordinatorDelivery('receipt', report.notice)
  }
  return report.result
}

export async function replyToParent(origin: TrustedTurn, input: ParentReply) {
  assertCoordinatorTurn(origin)
  if (
    application.get('AiStreamManager').isWriteQuiesced ||
    application.get('AgentSessionDeliveryService').isWriteQuiesced
  )
    unavailable()
  const report = application.get('DbService').withWriteTx((tx) => {
    assertCoordinatorTurn(origin)
    const available = candidatesTx(tx, origin, true)
    if (!input.assignment_id && available.length > 1) {
      const choices = available.filter(({ obligation }) => !obligation.outcome).map(({ choice }) => choice)
      if (!choices.length) unavailable()
      throw new AssignmentChoiceRequired(choices)
    }
    const match = input.assignment_id
      ? available.find(({ choice }) => choice.assignment_id === input.assignment_id)
      : available[0]
    if (match?.status === 'accepted')
      throw new InvalidReplyError(
        'This assignment has not started yet. Wait for its input. Do not poll or redirect the report.'
      )
    if (!match)
      throw new InvalidReplyError(
        'No eligible assignment. Use the assignment_id from list_work.assignments for this input. Do not repeat closed work.'
      )
    if (
      !match.obligation.outcome &&
      pa.projectTurnTx(tx, origin.sessionId, origin.sourceRef, origin.turnRef)?.mode === 'settle' &&
      !input.final
    )
      unavailable()
    // Private schedules already own their wake-up policy. Reuse the same progress record on a retry.
    const attentionQueued = !input.final && input.needs_attention ? match.publicSource : undefined
    const effective = attentionQueued === false ? { ...input, needs_attention: false } : input
    const report = reportTx(tx, match.work, match.obligation, origin.sourceRef, origin.turnRef, effective, origin)
    return { ...report, attentionQueued }
  })
  return { ...publish(report), attentionQueued: report.attentionQueued }
}

export function closeFailedProjectStartTx(tx: DbOrTx, work: AssistantWorkRow, assignment: AssistantAssignmentRow) {
  if (
    assignment.deliveryId !== work.deliveryId ||
    assignment.reviewDeliveryId ||
    !confirmedStartFailureTx(tx, work.deliveryId)
  )
    return
  return reportTx(tx, work, assignment, work.deliveryId, work.deliveryId, {
    final: true,
    outcome: 'failed',
    message: 'The project assignment could not start.'
  })
}

/** Private obligations have no public review card. Close an unresolvable one at its original private anchor. */
export function closeExpiredScheduleAssignmentTx(
  tx: DbOrTx,
  work: AssistantWorkRow,
  assignment: AssistantAssignmentRow
) {
  if (!workService.isScheduledDeliveryTx(tx, work.deliveryId) || assignment.deliveryId !== work.deliveryId)
    unavailable()
  return reportTx(tx, work, assignment, work.deliveryId, work.deliveryId, {
    final: true,
    outcome: 'cancelled',
    message: 'The scheduled assignment could no longer be verified.'
  })
}

export function closeWorkspaceAssignmentTx(tx: DbOrTx, work: AssistantWorkRow, assignment: AssistantAssignmentRow) {
  reportTx(tx, work, assignment, work.deliveryId, work.deliveryId, {
    final: true,
    outcome: 'cancelled',
    message: 'The workspace was deleted before the project assignment finished.'
  })
}

export function closeCancelledAssignment(origin: TrustedTurn, work: AssistantWorkRow) {
  const report = application.get('DbService').withWriteTx((tx) => {
    assertCoordinatorTurn(origin, { interactiveOnly: true })
    workService.verifyTx(tx, work, origin.sessionId, work.sessionId)
    const assignment = readAssignmentTx(tx, work.deliveryId)
    if (!assignment || assignment.outcome) return
    return reportTx(tx, work, assignment, work.deliveryId, work.deliveryId, {
      final: true,
      outcome: 'cancelled',
      message: 'The requester cancelled the project assignment.'
    })
  })
  if (report) publish(report)
}
