import { and, desc, eq, sql, isNotNull } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { memoize, once } from 'es-toolkit'
import mime from 'mime'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import {
  type AssistantWorkspaceFile,
  assistantWorkTable as assignments,
  type AssistantWorkRow
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { AgentSessionDeliveryEnvelopeSchema } from '@shared/ai/agentSessionDelivery'
import { DataApiErrorFactory, isDataApiError } from '@shared/data/api/errors'
import type {
  AssistantConversation,
  AssistantDestination,
  AssistantEntry,
  ConversationQuery,
  WorkArtifact,
  WorkCardData,
  WorkSelection,
  WorkWorktreeData
} from '@shared/data/api/schemas/personalAssistant'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'

import { readAssignmentTx } from './assistantAssignments'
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
import {
  flushQuietHoursBriefsTx,
  hasBufferedQuietHoursItemsTx,
  isWithinQuietHours,
  listQuietHoursBriefEntriesTx
} from './paQuietHours'
import { readPaQuietHoursTx } from './paSettings'
import { type CoordinatorBinding, personalAssistantService as pa } from './PersonalAssistantService'

const replies = alias(messages, 'pa_reply')
type Response = {
  kind: 'answer' | 'progress' | 'notice'
  work?: AssistantWorkRow
  files?: AssistantDeclaration['files']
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

function publishedResult(rows: ReturnType<typeof declarationsTx>, work: AssistantWorkRow, artifacts: WorkArtifact[]) {
  const ids = new Set(artifacts.map((file) => file.fileEntryId))
  return rows.find(
    (row) =>
      row.kind === 'answer' &&
      row.workRef === work.workRef &&
      row.revision === work.revision &&
      row.files?.some((file) => file.deliveryId === work.deliveryId && ids.has(file.fileEntryId))
  )
}

// A result can be published on its original request or a sibling receipt in another turn.
function coveredAnswersTx(tx: DbOrTx, work: AssistantWorkRow, ids = [work.deliveryId]) {
  const { ownerSessionId, sourceId } = work
  const receipts = tx
    .select({ id: messages.id, deliveryId: assignments.deliveryId })
    .from(assignments)
    .innerJoin(
      messages,
      and(eq(messages.sessionId, ownerSessionId), eq(messages.deliveryInReplyTo, assignments.deliveryId))
    )
    .where(and(eq(assignments.ownerSessionId, ownerSessionId), eq(assignments.sourceId, sourceId)))
    .all()
  if (!receipts.length) return []
  const direct = new Set(receipts.filter((r) => ids.includes(r.deliveryId)).map((r) => r.id))
  return declarationsTx(tx, ownerSessionId, [sourceId, ...receipts.map((r) => r.id)]).filter(
    (row) =>
      row.kind === 'answer' &&
      (direct.has(row.sourceId) ||
        row.members?.some((id) => ids.includes(id)) ||
        row.files?.some((file) => file.deliveryId && ids.includes(file.deliveryId)))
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

// The deleted session cannot authorize new work. Only its persisted receipt can describe an earlier delivery.
function retiredReceiptTx(tx: DbOrTx, work: AssistantWorkRow) {
  return tx
    .select({ id: messages.id, data: messages.data })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, work.ownerSessionId),
        eq(messages.deliveryInReplyTo, work.deliveryId),
        eq(messages.deliverySenderSessionId, work.sessionId),
        sql`json_type(${messages.data}, '$.retiredWorkOutcome') = 'text'`
      )
    )
    .get()
}

function verifiedReceiptTx(tx: DbOrTx, work: AssistantWorkRow) {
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
  return { ...receipt, outcome: verified.outcome }
}

export function resolveMaterialFileArtifactTx(tx: DbOrTx, id: string): WorkArtifact | undefined {
  const file = readMaterialFileEntryTx(tx, id)
  if (!file) return
  return {
    fileEntryId: id,
    name: file.ext ? `${file.name}.${file.ext}` : file.name,
    mediaType: mime.getType(file.ext ?? '') ?? 'application/octet-stream'
  }
}

function fileTx(tx: DbOrTx, id: string): WorkArtifact | undefined {
  return resolveMaterialFileArtifactTx(tx, id)
}

function resultsTx(tx: DbOrTx, work: AssistantWorkRow, receiptId: string, requireCurrent = true): WorkArtifact[] {
  return coordinatorResultFilePartsTx(tx, work.deliveryId, requireCurrent).flatMap((part) => {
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

function workFactsTx(
  tx: DbOrTx,
  work: AssistantWorkRow,
  declarations: (owner: string) => ReturnType<typeof declarationsTx>
) {
  const receipt = once(() => verifiedReceiptTx(tx, work))
  const artifacts = once(() => {
    const result = receipt()
    return result ? resultsTx(tx, work, result.id) : []
  })
  const delivered = once(() => {
    if (work.parentDeliveryId) return false
    const result = receipt()
    if (!result) return false
    if (answeredTx(tx, work.ownerSessionId, result.id)) return true
    if (coveredAnswersTx(tx, work).length) return true
    // An original or later input can select an actual result. A work link alone only identifies the subject.
    const files = artifacts()
    return files.length > 0 && !!publishedResult(declarations(work.ownerSessionId), work, files)
  })
  return { work, receipt, artifacts, delivered }
}

type WorkFacts = ReturnType<typeof workFactsTx>

function workCard(tx: DbOrTx, facts: WorkFacts, projectId?: string | null): WorkCardData {
  const { work } = facts
  const card = currentCardTx(tx, facts, projectId)
  if (card.status !== 'running') return card
  const runtime = application.getExisting('AgentSessionRuntimeService')
  const pending = runtime?.pendingWorkInteraction?.(work.deliveryId)
  if (pending) {
    return { ...card, status: 'blocked', blocker: pending === 'question' ? 'awaiting_answer' : 'awaiting_approval' }
  }
  if (card.blocker === 'approval') return { ...card, status: 'blocked' }
  if (!card.blocker) {
    const turnRef = tx
      .select({ turnRef: messages.deliveryTurnRef })
      .from(messages)
      .where(
        and(
          eq(messages.id, work.deliveryId),
          eq(messages.sessionId, work.sessionId),
          eq(messages.deliveryStatus, 'delivering')
        )
      )
      .get()?.turnRef
    const runtimeWithStalled = runtime as
      | { isDeliveryStalled?: (sessionId: string, turnRef: string) => boolean }
      | undefined
    if (turnRef && runtimeWithStalled?.isDeliveryStalled?.(work.sessionId, turnRef)) {
      return { ...card, stalled: true }
    }
  }
  return card
}

function worktreeDataTx(tx: DbOrTx, work: AssistantWorkRow): WorkWorktreeData | undefined {
  if (!work.environmentId) return undefined
  const env = tx
    .select({
      id: agentWorkspaceEnvironmentTable.id,
      path: agentWorkspaceEnvironmentTable.path,
      provisionerStateJson: agentWorkspaceEnvironmentTable.provisionerStateJson,
      releasedAt: agentWorkspaceEnvironmentTable.releasedAt
    })
    .from(agentWorkspaceEnvironmentTable)
    .where(eq(agentWorkspaceEnvironmentTable.id, work.environmentId))
    .get()
  if (!env) return undefined
  let state: Record<string, unknown> | undefined
  if (env.provisionerStateJson) {
    try {
      const parsed = JSON.parse(env.provisionerStateJson)
      if (parsed && typeof parsed === 'object') state = parsed as Record<string, unknown>
    } catch {
      // Ignore malformed provisioner state JSON.
    }
  }
  return {
    environmentId: env.id,
    sessionId: work.sessionId,
    path: env.path,
    ...(typeof state?.repoRoot === 'string' && { repoRoot: state.repoRoot }),
    ...(typeof state?.branch === 'string' && { branch: state.branch }),
    ...(typeof state?.baseRef === 'string' && { baseRef: state.baseRef }),
    releasedAt: env.releasedAt
  }
}

function currentCardTx(tx: DbOrTx, facts: WorkFacts, projectId?: string | null): WorkCardData {
  const { work } = facts
  const { workRef, revision, title, createdAt } = work
  const worktree = worktreeDataTx(tx, work)
  const card: WorkCardData = {
    workRef,
    revision,
    title,
    owner: '',
    createdAt,
    status: 'blocked',
    artifacts: [],
    ...(worktree && { worktree })
  }
  try {
    const request = works.verifyTx(tx, work, work.ownerSessionId, work.sessionId)
    if (projectId) card.workspaceId = projectId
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
    const receipt = facts.receipt()
    if (receipt?.outcome === 'partial') return { ...card, blocker: 'needs_review', artifacts: facts.artifacts() }
    if (receipt?.outcome !== 'success') return { ...card, blocker: 'needs_review' }
    return {
      ...card,
      status: 'completed',
      artifacts: facts.artifacts(),
      ...(request.envelope.approvalUnavailable && { blocker: 'approval' as const }),
      ...(!work.parentDeliveryId &&
        receipt.status === 'consumed' &&
        !facts.delivered() && { blocker: 'needs_review' as const })
    }
  } catch (error) {
    if (!isDataApiError(error)) throw error
    const outcome = retiredReceiptTx(tx, work)?.data.retiredWorkOutcome
    if (outcome === 'success') card.status = 'completed'
    else if (outcome === 'cancelled' || outcome === 'interrupted') card.status = 'cancelled'
    else if (outcome === 'failed') card.status = 'failed'
    return { ...card, blocker: 'unavailable' }
  }
}

function scopedCardTx(tx: DbOrTx, facts: WorkFacts, project: ReturnType<typeof readProjectTx>): WorkCardData {
  const { work } = facts
  const { workspaceId } = project
  const binding = pa.getCoordinatorBindingTx(tx, work.ownerSessionId)
  if (work.workspaceId !== workspaceId || !binding || (binding.workspaceId && binding.workspaceId !== workspaceId))
    unavailable()
  const card = workCard(tx, facts, workspaceId)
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
    ...(canContinue && {
      continuation: binding.workspaceId === undefined ? {} : { coordinatorWorkspaceId: workspaceId }
    })
  }
}

function isVerifiedEventWakeTx(tx: DbOrTx, binding: CoordinatorBinding, sourceId: string): boolean {
  const row = tx
    .select({
      status: messages.deliveryStatus,
      turnRef: messages.deliveryTurnRef,
      inReplyTo: messages.deliveryInReplyTo,
      senderSessionId: messages.deliverySenderSessionId,
      replyId: messages.replyId,
      data: messages.data,
      envelope: messages.delivery
    })
    .from(messages)
    .where(
      and(
        eq(messages.id, sourceId),
        eq(messages.sessionId, binding.mainSessionId),
        eq(messages.role, 'user'),
        eq(messages.status, 'success')
      )
    )
    .get()
  if (
    !row ||
    row.status !== 'delivering' ||
    !row.turnRef ||
    row.replyId !== row.turnRef ||
    row.inReplyTo !== null ||
    row.senderSessionId !== binding.mainSessionId ||
    row.data.locallyHandled ||
    row.data.stagedFollowup ||
    row.data.managedScheduleRunId
  )
    return false
  const parsed = AgentSessionDeliveryEnvelopeSchema.safeParse(row.envelope)
  if (!parsed.success) return false
  const env = parsed.data
  return (
    env.wakeupKind === 'mcp-events' &&
    env.replyPolicy === 'none' &&
    !env.coordinated &&
    !env.delegation &&
    !env.scheduledRun &&
    !env.projectEvent &&
    env.sourceMessageId === null &&
    env.sender.sessionId === binding.mainSessionId &&
    env.sender.agentId === binding.agentId &&
    env.receiver.sessionId === binding.mainSessionId &&
    env.receiver.agentId === binding.agentId
  )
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
    if (
      (kind === undefined || kind === 'notice') &&
      (!isProject || readProjectTx(tx, binding.workspaceId!).state === 'active') &&
      isVerifiedEventWakeTx(tx, binding, sourceId)
    )
      return { eventWake: true as const }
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
    if (!target || 'eventWake' in target || target.work || answeredTx(tx, sessionId, sourceId)) return false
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
  ): Pick<AssistantDeclaration, 'workRef' | 'revision' | 'members'> & {
    previous?: Pick<AssistantDeclaration, 'id' | 'createdAt'> & { text: string }
  } {
    const target = this.recipientTx(tx, sessionId, sourceId, response.kind)
    if (!target) unavailable()
    if ('eventWake' in target) {
      if (response.kind !== 'notice' || response.work || response.covered || response.files?.length) unavailable()
      return {}
    }
    if (target.progress && response.kind !== 'progress') unavailable()
    const { covered, files } = response
    if (covered && (response.kind !== 'answer' || !covered.length || new Set(covered).size !== covered.length))
      unavailable()
    // A file selection names its producers. A text summary explicitly names the results it covers.
    const fileDeliveries = new Set(files?.flatMap((f) => (f.deliveryId ? [f.deliveryId] : [])))
    const ids = covered ?? (fileDeliveries.size ? [...fileDeliveries] : undefined)
    const selected = target.work ?? response.work
    const members = ids?.map((id) => works.byDeliveryTx(tx, id) ?? unavailable()) ?? (selected ? [selected] : [])
    const work = selected ?? members[0]
    if (work && !target.work && target.input.workRef) {
      const { workRef, revision } = target.input
      const ownRevision = work.sourceId === sourceId && revision !== undefined && work.revision === revision + 1
      if (workRef !== work.workRef || (revision !== work.revision && !ownRevision)) unavailable()
    }
    const included = (row: AssistantWorkRow) => members.some((member) => member.deliveryId === row.deliveryId)
    if ((response.work && !included(response.work)) || (target.work && !included(target.work))) unavailable()
    for (const row of members) {
      if (row.parentDeliveryId || !works.isPublicTx(tx, row)) unavailable()
      works.verifyTx(tx, row, sessionId, row.sessionId)
      // A follow-up can request one earlier file. Combining results stays within the original request.
      if ((covered || members.length > 1) && row.sourceId !== (target.work?.sourceId ?? sourceId)) unavailable()
      if (covered && verifiedReceiptTx(tx, row)?.outcome !== 'success') unavailable()
    }
    const result = {
      ...(work && { workRef: work.workRef, revision: work.revision }),
      ...(ids && (covered || ids.length > 1) && { members: ids })
    }
    if (!work || response.kind === 'progress') return result
    // A new user request can resend an earlier file. Retries within that request still share one declaration.
    const prior =
      target.work || covered || (ids && work.sourceId === sourceId)
        ? coveredAnswersTx(tx, work, ids)
        : files
          ? declarationsTx(tx, sessionId, [sourceId])
          : []
    const selectedFiles = new Set(files?.map((file) => file.fileEntryId))
    const overlaps = prior.filter(
      (row) => covered || row.sourceId !== sourceId || row.files?.some((file) => selectedFiles.has(file.fileEntryId))
    )
    if (!overlaps.length) return result
    const [previous] = overlaps
    if (
      overlaps.length === 1 &&
      files &&
      fileDeliveries.size &&
      previous.files?.length === files.length &&
      previous.files.every(
        (file, i) => file.fileEntryId === files[i].fileEntryId && file.deliveryId === files[i].deliveryId
      )
    )
      return { ...result, previous }
    unavailable()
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

  private readonly briefFlushedListeners = new Set<(sessionId: string) => void>()

  onBriefFlushed(listener: (sessionId: string) => void): () => void {
    this.briefFlushedListeners.add(listener)
    return () => {
      this.briefFlushedListeners.delete(listener)
    }
  }

  private flushQuietHoursBriefsIfReady(sessionId: string): boolean {
    const db = application.get('DbService')
    const tx = db.getDb()
    const now = Date.now()
    const quietHours = readPaQuietHoursTx(tx)
    if (quietHours.enabled && isWithinQuietHours(quietHours, now)) return false
    if (!hasBufferedQuietHoursItemsTx(tx, sessionId)) return false
    const flushed = db.withWriteTx((writeTx) =>
      flushQuietHoursBriefsTx(writeTx, sessionId, readPaQuietHoursTx(writeTx), now)
    )
    if (flushed) {
      for (const listener of this.briefFlushedListeners) {
        try {
          listener(sessionId)
        } catch {
          // Listener failures must not fail conversation reads.
        }
      }
    }
    return flushed
  }

  conversation(query?: string | (ConversationQuery & { flushBriefs?: boolean })): AssistantConversation {
    const {
      coordinatorWorkspaceId,
      limit,
      before,
      flushBriefs = true
    } = typeof query === 'string' ? { coordinatorWorkspaceId: query } : (query ?? {})
    const tx = application.get('DbService').getDb()
    const binding = pa.getScopeBindingTx(tx, coordinatorWorkspaceId)
    if (!binding) unavailable()
    const sessionId = binding.mainSessionId
    if (flushBriefs) {
      this.flushQuietHoursBriefsIfReady(sessionId)
    }
    const reader = this.workReaderTx(tx)
    const work =
      coordinatorWorkspaceId === undefined
        ? this.globalWorksTx(tx, reader)
        : this.projectWorksTx(tx, readProjectTx(tx, coordinatorWorkspaceId), [sessionId], reader, true)
    const inputs = tx
      .select({
        id: messages.id,
        userStatus: messages.status,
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
    const declared = reader.declarations(sessionId)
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
    for (const { id, userStatus, replyId, status, data, at } of inputs) {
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
        entry.state = (replyId ? status === 'pending' : userStatus === 'success' && !!data.coordinatorInput)
          ? 'processing'
          : 'retry'
        if (replyId && entry.state === 'processing')
          entry.activity = application
            .getExisting('AgentSessionRuntimeService')
            ?.readAssistantActivity?.(sessionId, id, replyId)
      }
      entries.push(entry)
    }
    const historicalDelivery = memoize((id: string) => {
      const target = works.byDeliveryTx(tx, id)
      if (!target || target.ownerSessionId !== sessionId || target.parentDeliveryId || !works.isPublicTx(tx, target))
        return
      if (coordinatorWorkspaceId !== undefined && target.workspaceId !== coordinatorWorkspaceId) return
      const verified = verifiedReceiptTx(tx, target)
      if (verified) {
        const files = new Set(resultsTx(tx, target, verified.id, false).map((a) => a.fileEntryId))
        if (files.size) return { target, hasFile: (fid: string) => files.has(fid) }
      }
      const receipt = retiredReceiptTx(tx, target)
      return receipt ? { target, hasFile: (fid: string) => hasMaterialFileRefTx(tx, receipt.id, fid) } : undefined
    })
    let group: { sourceId: string; first: AssistantEntry } | undefined
    for (const row of declared) {
      const { id, kind, text, workRef, revision, sourceId, genUi, navigation, quietHoursOverrideSubscriptionId } = row
      const own = bySource.get(sourceId)
      const attached = row.members?.flatMap((id) => {
        const member = works.byDeliveryTx(tx, id)
        return member?.ownerSessionId === sessionId ? [member] : []
      }) ?? [{ workRef, revision }]
      const attachments = (row.files ?? []).flatMap(({ fileEntryId: fid, deliveryId }) => {
        let admitted =
          (!deliveryId && ownsFile(sourceId, fid)) ||
          work.some(
            (card) =>
              attached.some((m) => card.workRef === m.workRef && card.revision === m.revision) &&
              card.artifacts.some((a) => a.fileEntryId === fid)
          )
        if (!admitted && deliveryId) {
          const historical = historicalDelivery(deliveryId)
          admitted =
            !!historical &&
            attached.some(
              (m) => m.workRef === historical.target.workRef && m.revision === historical.target.revision
            ) &&
            historical.hasFile(fid)
        }
        const f = admitted && fileTx(tx, fid)
        return f ? [f] : []
      })
      if (!text && !genUi && !navigation && !attachments.length) continue
      const workspaceId =
        own?.project?.workspaceId ??
        row.workspaceId ??
        work.find((w) => w.workRef === workRef)?.workspaceId ??
        (workRef && revision ? works.byRevisionTx(tx, workRef, revision)?.workspaceId : undefined) ??
        binding.workspaceId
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
        ...(navigation && { navigation }),
        ...(quietHoursOverrideSubscriptionId && { quietHoursOverrideSubscriptionId })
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
    entries.push(...listQuietHoursBriefEntriesTx(tx, sessionId, coordinatorWorkspaceId))
    entries.sort((a, b) => a.createdAt - b.createdAt)
    if (limit === undefined && before === undefined) {
      return { entries, work }
    }
    const filtered = before !== undefined ? entries.filter((entry) => entry.createdAt < before) : entries
    if (limit === undefined || filtered.length <= limit) {
      return { entries: filtered, work, hasMore: false }
    }
    let start = filtered.length - limit
    const boundaryAt = filtered[start].createdAt
    while (start > 0 && filtered[start - 1].createdAt === boundaryAt) {
      start -= 1
    }
    const page = filtered.slice(start)
    if (start === 0) {
      return { entries: page, work, hasMore: false }
    }
    return { entries: page, work, hasMore: true, nextBefore: boundaryAt }
  }

  isWorkDeliveredTx(tx: DbOrTx, work: AssistantWorkRow): boolean {
    return this.workReaderTx(tx).facts(work).delivered()
  }

  works(workspaceId?: string): WorkCardData[] {
    const tx = application.get('DbService').getDb()
    const reader = this.workReaderTx(tx)
    if (workspaceId === undefined) return this.globalWorksTx(tx, reader)
    const project = readProjectTx(tx, workspaceId)
    const global = pa.getGlobalBindingTx(tx, 'empty')
    const owners = [global?.mainSessionId, project.scope.binding === 'bound' ? project.mainSessionId : undefined]
    return this.projectWorksTx(tx, project, owners, reader)
  }

  private globalWorksTx(tx: DbOrTx, reader: ReturnType<typeof this.workReaderTx>) {
    return works
      .listCurrent(globalSession(tx), tx)
      .map(({ work, projectId }) => workCard(tx, reader.facts(work), projectId))
  }

  private projectWorksTx(
    tx: DbOrTx,
    project: ReturnType<typeof readProjectTx>,
    owners: readonly (string | null | undefined)[],
    reader: ReturnType<typeof this.workReaderTx>,
    publicOnly = false
  ): WorkCardData[] {
    return owners
      .flatMap((owner) =>
        owner
          ? works.listCurrent(owner, tx, project.workspaceId).flatMap(({ work }) => {
              if (publicOnly && work.parentDeliveryId) return []
              try {
                return [scopedCardTx(tx, reader.facts(work), project)]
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
    return this.workReaderTx(tx).resolve(workRef, workspaceId).card
  }

  /** Share published files across cards in this synchronous read only. */
  workReaderTx(tx: DbOrTx) {
    const declarations = memoize((sessionId: string) => declarationsTx(tx, sessionId))
    const facts = (work: AssistantWorkRow) => workFactsTx(tx, work, declarations)
    function resolve(workRef: string, workspaceId?: string) {
      const work = works.currentTx(tx, workRef)
      if (!work || !works.isPublicTx(tx, work)) unavailable()
      if (workspaceId === undefined && work.ownerSessionId !== globalSession(tx)) unavailable()
      const current = facts(work)
      const card =
        workspaceId === undefined
          ? workCard(tx, current, findProjectTx(tx, work.workspaceId)?.workspaceId)
          : scopedCardTx(tx, current, readProjectTx(tx, workspaceId))
      return { work, card, delivered: current.delivered }
    }
    return { resolve, declarations, facts }
  }

  workReceiptTx(tx: DbOrTx, work: AssistantWorkRow) {
    const receipt = verifiedReceiptTx(tx, work)
    if (!receipt) return
    const message = readMaterialPartsTx(tx, work.ownerSessionId, receipt.id)
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n')
    return { messageId: receipt.id, outcome: receipt.outcome, message }
  }

  latestWorkReplyTx(tx: DbOrTx, work: AssistantWorkRow): string | undefined {
    const receiptId = receiptTx(tx, work)?.id
    const match = declarationsTx(tx, work.ownerSessionId)
      .filter(
        (row) =>
          (row.kind === 'answer' || row.kind === 'progress') &&
          Boolean(row.text.trim()) &&
          (row.workRef === work.workRef ||
            (receiptId !== undefined && row.sourceId === receiptId) ||
            Boolean(row.members?.includes(work.deliveryId)) ||
            (row.sourceId === work.sourceId && !row.workRef))
      )
      .at(-1)
    return match?.text.trim() || undefined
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
