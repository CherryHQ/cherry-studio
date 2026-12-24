import { and, desc, eq, sql, isNotNull } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import mime from 'mime'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import {
  type AssistantWorkspaceFile,
  assistantWorkTable as assignments,
  type AssistantWorkRow
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory, isDataApiError } from '@shared/data/api/errors'
import type {
  AssistantConversation,
  AssistantDestination,
  AssistantEntry,
  WorkArtifact,
  WorkCardData,
  WorkSelection
} from '@shared/data/api/schemas/personalAssistant'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'

import { readAssignmentTx, readJointWorkTx } from './assistantAssignments'
import {
  declarationsTx,
  type AssistantDeclaration,
  assistantDeclarationTools,
  readDeclaration
} from './assistantDeclarations'
import {
  coordinatorResultFilePartsTx,
  matchesWorkspaceFilePart,
  hasMaterialFileRefTx,
  readMaterialFileEntryTx,
  readMaterialPartsTx
} from './assistantMaterials'
import { readProjectTx, findProjectTx } from './assistantProjects'
import { assistantWorkService as works } from './AssistantWorkService'
import { getDataService } from './dataServiceRegistry'
import { type CoordinatorBinding, personalAssistantService as pa } from './PersonalAssistantService'

const replies = alias(messages, 'pa_reply')
type Response = {
  kind: 'answer' | 'progress' | 'notice'
  work?: AssistantWorkRow
  attachments?: readonly string[]
  covered?: string[]
}

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Assistant request')
}

function inputTx(tx: DbOrTx, sessionId: string, sourceId: string) {
  return tx
    .select({ data: messages.data })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.id, sourceId), eq(messages.role, 'user')))
    .get()?.data.paInput
}

/** Only a request admitted in this project shares its card title. A workspace alone can include older global work. */
export function projectWorkTitleTx(tx: DbOrTx, work: AssistantWorkRow): string {
  if (inputTx(tx, work.ownerSessionId, work.sourceId)?.project?.workspaceId === work.workspaceId) return work.title
  const assignment = readAssignmentTx(tx, work.deliveryId)
  if (assignment) return assignment.acceptance.slice(0, 140)
  const part = readMaterialPartsTx(tx, work.sessionId, work.deliveryId).find(
    (part) => part.type === 'text' && part.text.trim()
  )
  return part?.type === 'text' ? part.text.trim().slice(0, 140) : ''
}

function originalResultTx(tx: DbOrTx, work: AssistantWorkRow) {
  return declarationsTx(tx, work.ownerSessionId, [work.sourceId]).find(
    (row) =>
      row.workRef === work.workRef && row.revision === work.revision && row.kind === 'answer' && row.files?.length
  )
}

// A result can be published on its original request or a sibling receipt in another turn.
function coveredAnswerTx(tx: DbOrTx, work: AssistantWorkRow, ids = [work.deliveryId]) {
  const { ownerSessionId, sourceId } = work
  const receipts = tx
    .select({ id: messages.id })
    .from(assignments)
    .innerJoin(
      messages,
      and(eq(messages.sessionId, ownerSessionId), eq(messages.deliveryInReplyTo, assignments.deliveryId))
    )
    .where(and(eq(assignments.ownerSessionId, ownerSessionId), eq(assignments.sourceId, sourceId)))
    .all()
  if (!receipts.length) return
  return declarationsTx(tx, ownerSessionId, [sourceId, ...receipts.map((r) => r.id)]).find(
    (row) => row.kind === 'answer' && row.members?.some((id) => ids.includes(id))
  )
}

function answeredTx(tx: DbOrTx, sessionId: string, sourceId: string) {
  return declarationsTx(tx, sessionId, [sourceId]).some((row) => row.kind !== 'progress')
}

function receiptTx(tx: DbOrTx, work: AssistantWorkRow) {
  return tx
    .select({ id: messages.id, status: messages.deliveryStatus })
    .from(messages)
    .where(and(eq(messages.sessionId, work.ownerSessionId), eq(messages.deliveryInReplyTo, work.deliveryId)))
    .get()
}

function jointResponseTx(tx: DbOrTx, sessionId: string, sourceId: string, selectedId?: string) {
  const deliveryId =
    selectedId ??
    tx
      .select({ id: assignments.deliveryId })
      .from(assignments)
      .where(and(eq(assignments.ownerSessionId, sessionId), eq(assignments.sourceId, sourceId)))
      .get()?.id
  if (!deliveryId) return
  const group = readJointWorkTx(tx, deliveryId)
  if (!group) return
  const ids = group.members.flatMap((m) => (m.deliveryId ? [m.deliveryId] : []))
  const sources = new Set([group.sourceId])
  for (const id of ids) {
    const work = works.byDeliveryTx(tx, id)
    if (!work) continue
    sources.add(work.sourceId)
    const receipt = receiptTx(tx, work)
    if (receipt) sources.add(receipt.id)
  }
  const prior = group.ready
    ? declarationsTx(tx, sessionId, [...sources]).find(
        (row) =>
          row.kind !== 'progress' && row.members?.length === ids.length && row.members.every((id, i) => id === ids[i])
      )
    : undefined
  return { ...group, sent: !!prior, prior, ids }
}

function fileTx(tx: DbOrTx, id: string): WorkArtifact | undefined {
  const file = readMaterialFileEntryTx(tx, id)
  if (!file) return
  return {
    fileEntryId: id,
    name: file.ext ? `${file.name}.${file.ext}` : file.name,
    mediaType: mime.getType(file.ext ?? '') ?? 'application/octet-stream'
  }
}

function resultsTx(tx: DbOrTx, work: AssistantWorkRow, receiptId: string): WorkArtifact[] {
  return coordinatorResultFilePartsTx(tx, work.deliveryId).flatMap((part) => {
    const id = readCherryMeta(part)?.fileEntryId
    if (!id || !hasMaterialFileRefTx(tx, receiptId, id)) return []
    return [{ fileEntryId: id, name: part.filename || 'file', mediaType: part.mediaType }]
  })
}

function childApprovalUnavailableTx(tx: DbOrTx, parent: AssistantWorkRow) {
  const candidates = tx
    .select({ child: assignments })
    .from(assignments)
    .innerJoin(messages, eq(messages.id, assignments.deliveryId))
    .where(
      and(
        eq(assignments.parentDeliveryId, parent.deliveryId),
        sql`json_extract(${messages.delivery}, '$.approvalUnavailable') = 1`
      )
    )
    .all()
  return candidates.some(({ child }) => {
    try {
      const { envelope, status } = works.verifyTx(tx, child, parent.sessionId, child.sessionId)
      return status === 'delivering' || (status === 'consumed' && envelope.outcome === 'success')
    } catch (error) {
      // An archived or superseded child cannot change its parent's status.
      if (isDataApiError(error)) return false
      throw error
    }
  })
}

function workCard(tx: DbOrTx, work: AssistantWorkRow, projectId?: string | null): WorkCardData {
  const card = currentCardTx(tx, work, projectId)
  if (card.status !== 'running') return card
  const pending = application.getExisting('AgentSessionRuntimeService')?.pendingWorkInteraction?.(work.deliveryId)
  if (!pending) return card.blocker === 'approval' ? { ...card, status: 'blocked' } : card
  return { ...card, status: 'blocked', blocker: pending === 'question' ? 'awaiting_answer' : 'awaiting_approval' }
}

function currentCardTx(tx: DbOrTx, work: AssistantWorkRow, projectId?: string | null): WorkCardData {
  const { workRef, revision, title, createdAt } = work
  const card: WorkCardData = { workRef, revision, title, owner: '', createdAt, status: 'blocked', artifacts: [] }
  try {
    const request = works.verifyTx(tx, work, work.ownerSessionId, work.sessionId)
    if (projectId) card.workspaceId = projectId
    const missing = readJointWorkTx(tx, work.deliveryId)?.missing
    if (missing?.length) card.missingItems = missing
    card.owner = request.envelope.receiverSnapshot?.agentName ?? ''
    const assignment = readAssignmentTx(tx, work.deliveryId)
    if (assignment) {
      if (assignment.needsReview) return { ...card, blocker: 'needs_review' }
      if (assignment.outcome === 'cancelled') return { ...card, status: 'cancelled' }
      if (assignment.outcome === 'failed') return { ...card, status: 'failed', blocker: 'execution_failed' }
      if (!assignment.outcome) {
        if (request.status === 'failed' && pa.assignmentChildrenStateTx(tx, work) !== 'pending')
          return { ...card, blocker: 'needs_review' }
        if (request.status === 'accepted') return { ...card, status: 'accepted' }
        const blocked = childApprovalUnavailableTx(tx, work)
        return { ...card, status: 'running', ...(blocked && { blocker: 'approval' as const }) }
      }
    }
    if (!assignment && request.status === 'accepted') return { ...card, status: 'accepted' }
    if (!assignment && request.status === 'delivering')
      return {
        ...card,
        status: 'running',
        ...(request.envelope.approvalUnavailable && { blocker: 'approval' as const })
      }
    const code = request.envelope.error?.code
    if (code === 'EXTERNAL_OUTCOME_UNKNOWN') return { ...card, blocker: 'needs_review' }
    if (!assignment && (code === 'CANCELLED' || request.envelope.outcome === 'interrupted'))
      return { ...card, status: 'cancelled' }
    if (!assignment && (request.status === 'failed' || request.envelope.outcome === 'failed')) {
      return { ...card, status: 'failed', blocker: code === 'APPROVAL_EXPIRED' ? 'approval' : 'execution_failed' }
    }
    const receipt = receiptTx(tx, work)
    const joint = jointResponseTx(tx, work.ownerSessionId, work.sourceId, work.deliveryId)
    const outcome = receipt && pa.readCoordinatorReceipt(work.ownerSessionId, receipt.id, tx)?.outcome
    if (receipt && outcome === 'partial')
      return { ...card, blocker: 'needs_review', artifacts: resultsTx(tx, work, receipt.id) }
    if (!receipt || outcome !== 'success') return { ...card, blocker: 'needs_review' }
    return {
      ...card,
      status: 'completed',
      artifacts: resultsTx(tx, work, receipt.id),
      ...(request.envelope.approvalUnavailable && { blocker: 'approval' as const }),
      ...(!work.parentDeliveryId &&
        receipt.status === 'consumed' &&
        !answeredTx(tx, work.ownerSessionId, receipt.id) &&
        !originalResultTx(tx, work) &&
        (joint ? joint.ready && !joint.sent : !coveredAnswerTx(tx, work)) && { blocker: 'needs_review' as const })
    }
  } catch (error) {
    if (!isDataApiError(error)) throw error
    return { ...card, blocker: 'unavailable' }
  }
}

function scopedCardTx(tx: DbOrTx, work: AssistantWorkRow, project: ReturnType<typeof readProjectTx>): WorkCardData {
  const { workspaceId } = project
  const binding = pa.getCoordinatorBindingTx(tx, work.ownerSessionId)
  if (work.workspaceId !== workspaceId || !binding || (binding.workspaceId && binding.workspaceId !== workspaceId))
    unavailable()
  const card = workCard(tx, work, workspaceId)
  if (card.blocker === 'unavailable') unavailable()
  const canContinue =
    project.state === 'active' &&
    project.scope.binding !== 'needs_repair' &&
    !work.parentDeliveryId &&
    (binding.workspaceId === undefined || pa.isProjectUserInputTx(tx, binding, work.sourceId))
  return {
    ...card,
    workspaceId,
    title: projectWorkTitleTx(tx, work),
    missingItems: undefined,
    ...(canContinue && {
      continuation: binding.workspaceId === undefined ? {} : { coordinatorWorkspaceId: workspaceId }
    })
  }
}

function globalSession(tx: DbOrTx) {
  return pa.getGlobalBindingTx(tx)?.mainSessionId ?? unavailable()
}

class AssistantPublicationService {
  /** Only the Main-owned admission can create this input marker. A user role alone proves nothing. */
  recordInputTx(
    tx: DbOrTx,
    sessionId: string,
    sourceId: string,
    selection?: WorkSelection,
    workspaceId?: string,
    workspaceFiles?: readonly AssistantWorkspaceFile[]
  ) {
    const binding = pa.getCoordinatorBindingTx(tx, sessionId)
    if (!binding || !pa.isCoordinatorUserInput(sessionId, sourceId, tx)) unavailable()
    if (binding.workspaceId !== undefined && workspaceId !== undefined && binding.workspaceId !== workspaceId)
      unavailable()
    const requestedWorkspace = binding.workspaceId ?? workspaceId
    const selected = selection ? works.currentTx(tx, selection.workRef) : undefined
    if (selection) {
      if (
        !selected ||
        !works.isPublicTx(tx, selected) ||
        selected.revision !== selection.expectedRevision ||
        selected.parentDeliveryId ||
        (requestedWorkspace !== undefined && requestedWorkspace !== selected.workspaceId) ||
        (binding.workspaceId !== undefined && !pa.isProjectUserInputTx(tx, binding, selected.sourceId))
      )
        unavailable()
      works.verifyTx(tx, selected, sessionId, selected.sessionId)
    }
    const effectiveWorkspace = requestedWorkspace ?? selected?.workspaceId
    const project = effectiveWorkspace === undefined ? undefined : findProjectTx(tx, effectiveWorkspace)
    if (workspaceId !== undefined && !project) unavailable()
    if (project && (project.state !== 'active' || project.scope.binding === 'needs_repair'))
      throw DataApiErrorFactory.resourceLocked('Project', project.workspaceId, 'project unavailable')
    const parts = readMaterialPartsTx(tx, sessionId, sourceId)
    if (workspaceFiles?.length) {
      const tokens = new Set(
        parts.flatMap((part) =>
          part.type === 'text'
            ? (readCherryMeta(part)
                ?.composer?.tokens.filter((token) => token.kind === 'file')
                .map((token) => token.id) ?? [])
            : []
        )
      )
      if (
        !project ||
        !workspaceId ||
        selection ||
        workspaceFiles.some(
          (source) =>
            !tokens.has(`file:${source.id}`) ||
            !parts.some((part) => part.type === 'file' && matchesWorkspaceFilePart(part, source))
        )
      )
        unavailable()
    }
    const stored = getDataService('AgentSessionMessageService').recordAssistantInputTx(tx, sessionId, sourceId, {
      id: sourceId,
      ...(project && {
        project: {
          workspaceId: project.workspaceId,
          revision: project.revision,
          ...(workspaceFiles?.length ? { workspaceFiles } : {})
        }
      }),
      ...(selection && { workRef: selection.workRef, revision: selection.expectedRevision })
    })
    if (!stored) unavailable()
  }

  inputProjectTx(tx: DbOrTx, sessionId: string, sourceId: string) {
    const project = inputTx(tx, sessionId, sourceId)?.project
    return project ? { workspaceId: project.workspaceId, revision: project.revision } : undefined
  }

  inputWorkspaceFileTx(tx: DbOrTx, sessionId: string, sourceId: string, workspaceId: string, id: string) {
    if (!pa.isCoordinatorUserInput(sessionId, sourceId, tx)) return
    const project = inputTx(tx, sessionId, sourceId)?.project
    return project?.workspaceId === workspaceId ? project.workspaceFiles?.find((file) => file.id === id) : undefined
  }

  selectionTx(tx: DbOrTx, sessionId: string, sourceId: string): WorkSelection | undefined {
    const input = inputTx(tx, sessionId, sourceId)
    if (input?.workRef && input.revision) return { workRef: input.workRef, expectedRevision: input.revision }
    return undefined
  }

  canPublishProjectInput(binding: CoordinatorBinding, sourceId: string): boolean {
    return (
      binding.workspaceId !== undefined &&
      !!this.recipientTx(application.get('DbService').getDb(), binding.mainSessionId, sourceId)
    )
  }

  /** A completion may publish only for the admitted user input that owns this work. */
  private recipientTx(tx: DbOrTx, sessionId: string, sourceId: string, kind?: Response['kind']) {
    const binding = pa.getCoordinatorBindingTx(tx, sessionId)
    if (!binding) return
    const isProject = binding.workspaceId !== undefined
    const input = inputTx(tx, sessionId, sourceId)
    if (
      binding.workspaceId !== undefined &&
      (input || kind === 'progress') &&
      readProjectTx(tx, binding.workspaceId).state !== 'active'
    )
      return
    if (
      input &&
      pa.isCoordinatorUserInput(sessionId, sourceId, tx) &&
      (!isProject || input.project?.workspaceId === binding.workspaceId)
    )
      return { input }
    const receipt = pa.readCoordinatorReceipt(sessionId, sourceId, tx)
    if (receipt?.status !== 'delivering') return
    const work = works.byDeliveryTx(tx, receipt.requestId)
    if (!work || work.ownerSessionId !== sessionId) return
    if (isProject && (work.parentDeliveryId || !pa.isProjectUserInputTx(tx, binding, work.sourceId))) return
    const progress = receipt.kind === 'progress'
    if (progress && readAssignmentTx(tx, work.deliveryId)?.outcome) return
    const owner = inputTx(tx, sessionId, work.sourceId)
    return owner ? { input: owner, work, progress } : undefined
  }

  claimMissingTx(tx: DbOrTx, sessionId: string, sourceId: string) {
    const target = this.recipientTx(tx, sessionId, sourceId)
    if (!target || target.work || answeredTx(tx, sessionId, sourceId)) return false
    if (
      tx
        .select({ id: assignments.deliveryId })
        .from(assignments)
        .where(and(eq(assignments.ownerSessionId, sessionId), eq(assignments.sourceId, sourceId)))
        .get()
    )
      return false
    return getDataService('AgentSessionMessageService').claimAssistantCorrectionTx(tx, sessionId, sourceId)
  }

  authorizeDeclarationTx(
    tx: DbOrTx,
    sessionId: string,
    sourceId: string,
    response: Response
  ): Pick<AssistantDeclaration, 'workRef' | 'revision' | 'members'> {
    const target = this.recipientTx(tx, sessionId, sourceId, response.kind)
    if (!target || (target.progress && response.kind !== 'progress')) unavailable()
    const { covered } = response
    if (covered && (response.kind !== 'answer' || !covered.length || new Set(covered).size !== covered.length))
      unavailable()
    const selected = target.work ?? response.work
    // A follow-up can reference a previous result without reopening its joint delivery.
    const selectedId =
      target.work?.deliveryId ?? (response.work?.sourceId === sourceId ? response.work.deliveryId : covered?.[0])
    const joint = response.kind === 'progress' ? undefined : jointResponseTx(tx, sessionId, sourceId, selectedId)
    if (joint && !joint.ready) unavailable()
    if (joint && covered && (covered.length !== joint.ids.length || covered.some((id) => !joint.ids.includes(id))))
      unavailable()
    const memberIds = joint?.ids ?? covered
    const members = memberIds?.map((id) => works.byDeliveryTx(tx, id) ?? unavailable()) ?? (selected ? [selected] : [])
    const allowed = (row: AssistantWorkRow) => members.some((member) => member.deliveryId === row.deliveryId)
    if ((response.work && !allowed(response.work)) || (target.work && !allowed(target.work))) unavailable()
    if (selected && !target.work && target.input.workRef) {
      const { workRef, revision } = target.input
      const ownRevision = selected.sourceId === sourceId && revision !== undefined && selected.revision === revision + 1
      if (workRef !== selected.workRef || (revision !== selected.revision && !ownRevision)) unavailable()
    }
    for (const row of members) {
      if (row.parentDeliveryId || !works.isPublicTx(tx, row)) unavailable()
      works.verifyTx(tx, row, sessionId, row.sessionId)
      if (covered) {
        if (row.sourceId !== (target.work?.sourceId ?? sourceId)) unavailable()
        // Revisions on the same input can inherit different joint commitments.
        if (row.deliveryId !== selectedId && readJointWorkTx(tx, row.deliveryId)?.sourceId !== joint?.sourceId)
          unavailable()
        const receipt = receiptTx(tx, row)
        if (!receipt || pa.readCoordinatorReceipt(sessionId, receipt.id, tx)?.outcome !== 'success') unavailable()
      }
    }
    const work = covered ? (selected ?? members[0]) : members[0]
    if (!joint && work && response.kind !== 'progress' && (covered || target.work)) {
      const prior = coveredAnswerTx(tx, work, covered)
      if (prior && (covered || prior.sourceId !== sourceId)) unavailable()
    }
    if (response.attachments?.length) {
      if (!work) unavailable()
      const ids = new Set(members.flatMap((row) => currentCardTx(tx, row).artifacts.map((f) => f.fileEntryId)))
      if (
        new Set(response.attachments).size !== response.attachments.length ||
        response.attachments.some((id) => !ids.has(id))
      )
        unavailable()
    }
    if (joint?.prior && (covered || joint.prior.sourceId !== sourceId)) unavailable()
    // A later receipt may replay the same selected files, but cannot publish a second outcome.
    if (
      target.work &&
      response.kind !== 'progress' &&
      !response.attachments?.length &&
      originalResultTx(tx, target.work)
    )
      unavailable()
    return { ...(work && { workRef: work.workRef, revision: work.revision }), ...(memberIds && { members: memberIds }) }
  }

  findDeclaredFilesTx(
    tx: DbOrTx,
    sessionId: string,
    sourceId: string,
    files: NonNullable<AssistantDeclaration['files']>,
    target: Pick<AssistantDeclaration, 'workRef' | 'revision' | 'members'>
  ) {
    const recipient = this.recipientTx(tx, sessionId, sourceId)
    if (!recipient) unavailable()
    const previous = recipient.work && originalResultTx(tx, recipient.work)
    const same = (result: AssistantDeclaration) =>
      result.workRef === target.workRef &&
      result.revision === target.revision &&
      result.files?.length === files.length &&
      result.files.every(
        (file, i) => file.fileEntryId === files[i].fileEntryId && file.deliveryId === files[i].deliveryId
      )
    if (previous && !same(previous)) unavailable()
    return previous ?? declarationsTx(tx, sessionId, [sourceId]).find(same)
  }

  /** The schedule run owns the notice. A reminder can have no associated model turn. */
  scheduleDestinationTx(tx: DbOrTx, input: { sessionId: string; sourceId: string; workspaceId?: string }) {
    const binding = pa.getCoordinatorBindingTx(tx, input.sessionId)
    if (
      !binding ||
      (binding.workspaceId && binding.workspaceId !== input.workspaceId) ||
      (input.workspaceId && !findProjectTx(tx, input.workspaceId)) ||
      !tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.sessionId, input.sessionId), eq(messages.id, input.sourceId), eq(messages.role, 'user')))
        .get()
    )
      unavailable()
    return uuidv7()
  }

  conversation(coordinatorWorkspaceId?: string): AssistantConversation {
    const tx = application.get('DbService').getDb()
    const binding = pa.getScopeBindingTx(tx, coordinatorWorkspaceId)
    if (!binding) unavailable()
    const sessionId = binding.mainSessionId
    const work =
      coordinatorWorkspaceId === undefined
        ? this.works()
        : this.projectWorksTx(tx, readProjectTx(tx, coordinatorWorkspaceId), [sessionId], true)
    const inputs = tx
      .select({
        id: messages.id,
        replyId: messages.replyId,
        status: replies.status,
        data: messages.data,
        at: messages.createdAt
      })
      .from(messages)
      .leftJoin(replies, and(eq(replies.id, messages.replyId), eq(replies.sessionId, messages.sessionId)))
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'user'),
          sql`json_type(${messages.data}, '$.paInput') = 'object'`
        )
      )
      .orderBy(messages.createdAt, messages.id)
      .all()
    const declared = declarationsTx(tx, sessionId)
    const covered = new Set(declared.filter((row) => row.kind !== 'progress').map((row) => row.sourceId))
    for (const row of tx
      .select({ source: assignments.sourceId })
      .from(assignments)
      .where(eq(assignments.ownerSessionId, sessionId))
      .all())
      covered.add(row.source)
    const entries: AssistantEntry[] = []
    const bySource = new Map(inputs.map((m) => [m.id, m.data.paInput!]))
    const ownedFiles = new Map<string, Set<string>>()
    const ownsFile = (sourceId: string, fileEntryId: string) => {
      let registered = ownedFiles.get(sourceId)
      if (!registered) {
        const owner = tx
          .select({ data: messages.data })
          .from(messages)
          .where(and(eq(messages.id, sourceId), eq(messages.sessionId, sessionId)))
          .get()
        registered = new Set(owner?.data.coordinatorArtifacts?.map((file) => file.fileEntryId))
        ownedFiles.set(sourceId, registered)
      }
      return registered.has(fileEntryId) && hasMaterialFileRefTx(tx, sourceId, fileEntryId)
    }
    for (const { id, replyId, status, data, at } of inputs) {
      const admission = data.paInput!
      const parts = readMaterialPartsTx(tx, sessionId, id)
      const text = parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
      const files = parts.flatMap((part) => {
        const ref = part.type === 'file' && readCherryMeta(part)?.fileEntryId
        return ref ? [ref] : []
      })
      const attachments = files.flatMap((ref, i) => {
        const f = hasMaterialFileRefTx(tx, id, ref) && fileTx(tx, ref)
        return f ? [files.length > 1 ? { ...f, position: i + 1 } : f] : []
      })
      const entry: AssistantEntry = { id: admission.id, kind: 'input', text, createdAt: at, attachments }
      if (admission.project) {
        entry.workspaceId = admission.project.workspaceId
        if (admission.project.workspaceFiles?.length)
          entry.workspaceFiles = admission.project.workspaceFiles.map((f) => f.filename)
      }
      if (admission.workRef && admission.revision) {
        entry.workRef = admission.workRef
        entry.revision = admission.revision
      }
      if (!covered.has(id)) {
        entry.state = (replyId ? status === 'pending' : !!data.coordinatorInput) ? 'processing' : 'retry'
        if (replyId && entry.state === 'processing')
          entry.activity = application
            .getExisting('AgentSessionRuntimeService')
            ?.readAssistantActivity?.(sessionId, id, replyId)
      }
      entries.push(entry)
    }
    let group: { sourceId: string; first: AssistantEntry } | undefined
    for (const row of declared) {
      const { id, kind, text, workRef, revision, sourceId, genUi, navigation } = row
      const own = bySource.get(sourceId)
      const attached = row.members?.flatMap((id) => {
        const member = works.byDeliveryTx(tx, id)
        return member?.ownerSessionId === sessionId ? [member] : []
      }) ?? [{ workRef, revision }]
      const attachments = (row.files ?? []).flatMap(({ fileEntryId: fid, deliveryId }) => {
        const admitted =
          (!deliveryId && ownsFile(sourceId, fid)) ||
          work.some(
            (card) =>
              attached.some((m) => card.workRef === m.workRef && card.revision === m.revision) &&
              card.artifacts.some((a) => a.fileEntryId === fid)
          )
        const f = admitted && fileTx(tx, fid)
        return f ? [f] : []
      })
      if (!text && !genUi && !navigation && !attachments.length) continue
      const workspaceId =
        own?.project?.workspaceId ?? row.workspaceId ?? work.find((w) => w.workRef === workRef)?.workspaceId
      const entry: AssistantEntry = {
        id,
        kind,
        text,
        createdAt: row.createdAt,
        attachments,
        ...row.reply,
        ...(workspaceId && { workspaceId }),
        ...(workRef && revision && { workRef, revision }),
        ...(genUi && { genUi }),
        ...(navigation && { navigation })
      }
      // Each validated input owns one reply. A single reply can answer several steered inputs.
      if (kind === 'answer' && row.reply) {
        if (group?.sourceId !== sourceId || group.first.workRef !== workRef || group.first.revision !== revision) {
          group = { sourceId, first: entry }
        }
        entry.replyGroupId = group.first.id
      } else {
        group = undefined
      }
      entries.push(entry)
    }
    const notices = tx
      .select({ id: runs.localPublicationId, decision: runs.requestedDelivery, assistant: runs.assistantMessageId })
      .from(runs)
      .where(
        and(
          eq(runs.reportSessionId, sessionId),
          isNotNull(runs.planRevision),
          eq(runs.status, 'completed'),
          eq(runs.report, 'relayed'),
          isNotNull(runs.localPublicationId)
        )
      )
      .all()
    for (const { id, decision, assistant } of notices) {
      if (!id || !decision?.publication || !('text' in decision)) continue
      const { sourceId, workspaceId, at } = decision.publication
      if (
        !tx
          .select({ id: messages.id })
          .from(messages)
          .where(and(eq(messages.sessionId, sessionId), eq(messages.id, sourceId)))
          .get()
      )
        continue
      const attachments = decision.attachments.flatMap((fid) => {
        const f = assistant && hasMaterialFileRefTx(tx, assistant, fid) && fileTx(tx, fid)
        return f ? [f] : []
      })
      entries.push({
        id,
        kind: 'notice',
        text: decision.text,
        createdAt: at,
        attachments,
        ...(workspaceId && { workspaceId })
      })
    }
    entries.sort((a, b) => a.createdAt - b.createdAt)
    return { entries, work }
  }

  works(workspaceId?: string): WorkCardData[] {
    const tx = application.get('DbService').getDb()
    if (workspaceId === undefined)
      return works.listCurrent(globalSession(tx), tx).map(({ work, projectId }) => workCard(tx, work, projectId))
    const project = readProjectTx(tx, workspaceId)
    const global = pa.getGlobalBindingTx(tx, 'empty')
    const owners = [global?.mainSessionId, project.scope.binding === 'bound' ? project.mainSessionId : undefined]
    return this.projectWorksTx(tx, project, owners)
  }

  private projectWorksTx(
    tx: DbOrTx,
    project: ReturnType<typeof readProjectTx>,
    owners: readonly (string | null | undefined)[],
    publicOnly = false
  ): WorkCardData[] {
    return owners
      .flatMap((owner) =>
        owner
          ? works.listCurrent(owner, tx, project.workspaceId).flatMap(({ work }) => {
              if (publicOnly && work.parentDeliveryId) return []
              try {
                return [scopedCardTx(tx, work, project)]
              } catch (error) {
                if (isDataApiError(error)) return []
                throw error
              }
            })
          : []
      )
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  work(workRef: string, workspaceId?: string, tx: DbOrTx = application.get('DbService').getDb()) {
    const work = works.currentTx(tx, workRef)
    if (!work || !works.isPublicTx(tx, work)) unavailable()
    if (workspaceId === undefined) {
      if (work.ownerSessionId !== globalSession(tx)) unavailable()
      return workCard(tx, work, findProjectTx(tx, work.workspaceId)?.workspaceId)
    }
    return scopedCardTx(tx, work, readProjectTx(tx, workspaceId))
  }

  workReceiptTx(tx: DbOrTx, work: AssistantWorkRow) {
    const receipt = receiptTx(tx, work)
    if (!receipt) return
    const verified = pa.readCoordinatorReceipt(work.ownerSessionId, receipt.id, tx)
    if (
      !verified ||
      verified.requestId !== work.deliveryId ||
      verified.workRef !== work.workRef ||
      verified.revision !== work.revision
    )
      return
    const message = readMaterialPartsTx(tx, work.ownerSessionId, receipt.id)
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n')
    return { messageId: receipt.id, outcome: verified.outcome, message }
  }

  destination(sessionId: string): AssistantDestination {
    const tx = application.get('DbService').getDb()
    try {
      if (pa.isOrdinarySession(sessionId, tx)) return { kind: 'ordinary' }
      const global = pa.getGlobalBindingTx(tx, 'empty')
      if (sessionId === global?.mainSessionId) return { kind: 'personal-assistant' }
      const work = tx
        .select()
        .from(assignments)
        .where(eq(assignments.sessionId, sessionId))
        .orderBy(desc(assignments.createdAt), desc(assignments.revision))
        .get()
      if (!work || work.parentDeliveryId || readAssignmentTx(tx, work.deliveryId) || !works.isPublicTx(tx, work))
        unavailable()
      const owner = pa.getCoordinatorBindingTx(tx, work.ownerSessionId)
      if (!owner) unavailable()
      const { workspaceId } = owner
      if (workspaceId && (work.workspaceId !== workspaceId || !pa.isProjectUserInputTx(tx, owner, work.sourceId)))
        unavailable()
      works.verifyTx(tx, work, owner.mainSessionId, sessionId)
      // At launch, route PA-created workers to work details so follow-ups stay in one conversation.
      // Revisit direct worker chat based on how people use PA.
      return { kind: 'work-card', workRef: work.workRef, ...(workspaceId && { workspaceId }) }
    } catch (error) {
      if (!isDataApiError(error)) throw error
    }
    return { kind: 'unavailable' }
  }

  effects(): DataApiDataChangeEffect[] {
    return [
      { endpoint: '/pa/conversation' },
      { endpoint: '/pa/works', kind: 'membership' },
      { endpoint: '/pa/works/:id' },
      { endpoint: '/pa/entry/:sessionId' }
    ]
  }
  notifyCommittedParts(parts: Iterable<CherryMessagePart>) {
    for (const part of parts) {
      if (
        part.type === 'dynamic-tool' &&
        part.state === 'output-available' &&
        !part.preliminary &&
        assistantDeclarationTools.includes(part.toolName) &&
        readDeclaration(part.output)
      ) {
        this.notify()
        return
      }
    }
  }

  notify() {
    notifyDataApiDataChange(this.effects())
  }
}
export const assistantPublicationService = new AssistantPublicationService()
