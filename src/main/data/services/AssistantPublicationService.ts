import { and, desc, eq, inArray, notLike } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import mime from 'mime'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import {
  type AssistantWorkspaceFile,
  assistantPublicationTable as publications,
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
import { readCherryMeta } from '@shared/data/types/uiParts'

import { agentTaskRunService } from './AgentTaskRunService'
import { agentWorkspaceEnvironmentService } from './AgentWorkspaceEnvironmentService'
import { readAssignmentTx, readJointWorkTx } from './assistantAssignments'
import {
  coordinatorResultFilePartsTx,
  matchesWorkspaceFilePart,
  hasMaterialFileRefTx,
  readMaterialFileEntryTx,
  readMaterialPartsTx
} from './assistantMaterials'
import { readProjectTx, findProjectTx } from './assistantProjects'
import { assistantWorkService as works } from './AssistantWorkService'
import { type CoordinatorBinding, personalAssistantService as pa } from './PersonalAssistantService'

const replies = alias(messages, 'pa_reply')
type Response = {
  text: string
  kind: 'answer' | 'progress' | 'notice'
  work?: AssistantWorkRow
  attachments?: readonly string[]
}

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Assistant request')
}

function inputTx(tx: DbOrTx, sessionId: string, sourceId: string) {
  return tx
    .select()
    .from(publications)
    .where(
      and(eq(publications.sessionId, sessionId), eq(publications.sourceId, sourceId), eq(publications.kind, 'input'))
    )
    .get()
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

const answersRequest = and(
  inArray(publications.kind, ['answer', 'notice']),
  notLike(publications.intent, 'schedule:%')
)!.mapWith(Boolean)

function originalResultTx(tx: DbOrTx, work: AssistantWorkRow) {
  const row = tx
    .select()
    .from(publications)
    .where(
      and(
        eq(publications.sessionId, work.ownerSessionId),
        eq(publications.sourceId, work.sourceId),
        eq(publications.intent, 'response'),
        eq(publications.workRef, work.workRef),
        eq(publications.revision, work.revision)
      )
    )
    .get()
  // A work reference alone can acknowledge acceptance. Only verified output files prove delivery here.
  return row?.files.length ? row : undefined
}

function answeredTx(tx: DbOrTx, sessionId: string, sourceId: string, work?: AssistantWorkRow) {
  const direct = tx
    .select({ id: publications.id })
    .from(publications)
    .where(and(eq(publications.sessionId, sessionId), eq(publications.sourceId, sourceId), answersRequest))
    .get()
  return direct ?? (work && originalResultTx(tx, work))
}

function receiptTx(tx: DbOrTx, work: AssistantWorkRow) {
  return tx
    .select({ id: messages.id, status: messages.deliveryStatus })
    .from(messages)
    .where(and(eq(messages.sessionId, work.ownerSessionId), eq(messages.deliveryInReplyTo, work.deliveryId)))
    .get()
}

function jointResponseTx(tx: DbOrTx, sessionId: string, sourceId: string, work?: AssistantWorkRow) {
  const deliveryId =
    work?.deliveryId ??
    tx
      .select({ id: assignments.deliveryId })
      .from(assignments)
      .where(and(eq(assignments.ownerSessionId, sessionId), eq(assignments.sourceId, sourceId)))
      .get()?.id
  if (!deliveryId) return
  const group = readJointWorkTx(tx, deliveryId)
  if (!group) return
  const intent = 'joint:' + group.members.map((row) => row.deliveryId).join(',')
  const sent =
    group.ready &&
    !!tx
      .select({ id: publications.id })
      .from(publications)
      .where(
        and(
          eq(publications.sessionId, sessionId),
          eq(publications.sourceId, group.sourceId),
          eq(publications.intent, intent)
        )
      )
      .get()
  return { ...group, intent, sent }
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

function workCard(tx: DbOrTx, work: AssistantWorkRow, projectId?: string | null): WorkCardData {
  const card = currentCardTx(tx, work, projectId)
  if (
    card.status === 'running' &&
    application.getExisting('AgentSessionRuntimeService')?.hasPendingWorkApproval?.(work.deliveryId)
  ) {
    return { ...card, status: 'blocked', blocker: 'awaiting_approval' }
  }
  return card
}

function currentCardTx(tx: DbOrTx, work: AssistantWorkRow, projectId?: string | null): WorkCardData {
  const { workRef, revision, title, createdAt } = work
  const card: WorkCardData = { workRef, revision, title, owner: '', createdAt, status: 'blocked', artifacts: [] }
  try {
    const request = works.verifyTx(tx, work, work.ownerSessionId, work.sessionId)
    if (projectId) {
      verifyWorkCheckoutTx(tx, work, request.envelope.checkoutIdentity)
      card.workspaceId = projectId
    }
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
        return { ...card, status: request.status === 'accepted' ? 'accepted' : 'running' }
      }
    }
    if (!assignment && request.status === 'accepted') return { ...card, status: 'accepted' }
    if (!assignment && request.status === 'delivering') return { ...card, status: 'running' }
    const code = request.envelope.error?.code
    if (code === 'EXTERNAL_OUTCOME_UNKNOWN') return { ...card, blocker: 'needs_review' }
    if (!assignment && (code === 'CANCELLED' || request.envelope.outcome === 'interrupted'))
      return { ...card, status: 'cancelled' }
    if (!assignment && (request.status === 'failed' || request.envelope.outcome === 'failed')) {
      return { ...card, status: 'failed', blocker: code === 'APPROVAL_EXPIRED' ? 'approval' : 'execution_failed' }
    }
    const receipt = receiptTx(tx, work)
    const joint = jointResponseTx(tx, work.ownerSessionId, work.sourceId, work)
    const outcome = receipt && pa.readCoordinatorReceipt(work.ownerSessionId, receipt.id, tx)?.outcome
    if (receipt && outcome === 'partial')
      return { ...card, blocker: 'needs_review', artifacts: resultsTx(tx, work, receipt.id) }
    if (!receipt || outcome !== 'success') return { ...card, blocker: 'needs_review' }
    return {
      ...card,
      status: 'completed',
      artifacts: resultsTx(tx, work, receipt.id),
      ...(receipt.status === 'consumed' &&
        (!joint || (joint.ready && !joint.sent)) &&
        !answeredTx(tx, work.ownerSessionId, receipt.id, work) && { blocker: 'needs_review' as const })
    }
  } catch (error) {
    if (!isDataApiError(error)) throw error
    return { ...card, blocker: 'unavailable' }
  }
}

function verifyWorkCheckoutTx(tx: DbOrTx, work: AssistantWorkRow, checkoutIdentity: string | undefined) {
  if (!work.environmentId) return
  try {
    if (
      agentWorkspaceEnvironmentService.checkoutIdentityTx(tx, work.environmentId, work.workspaceId) === checkoutIdentity
    )
      return
  } catch (error) {
    if (!isDataApiError(error)) throw error
  }
  unavailable()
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
      const request = works.verifyTx(tx, selected, sessionId, selected.sessionId)
      verifyWorkCheckoutTx(tx, selected, request.envelope.checkoutIdentity)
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
    const text = parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n')
    const files = parts.flatMap((p) => {
      const id = p.type === 'file' && readCherryMeta(p)?.fileEntryId
      return id && hasMaterialFileRefTx(tx, sourceId, id) ? [id] : []
    })
    tx.insert(publications)
      .values({
        sessionId,
        sourceId,
        kind: 'input',
        intent: 'input',
        project: project
          ? {
              workspaceId: project.workspaceId,
              revision: project.revision,
              ...(workspaceFiles?.length ? { workspaceFiles } : {})
            }
          : null,
        text,
        files,
        workRef: selection?.workRef,
        revision: selection?.expectedRevision
      })
      .run()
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
    if (!target || target.progress || answeredTx(tx, sessionId, sourceId, target.work)) return false
    const group = jointResponseTx(tx, sessionId, sourceId, target.work)
    if (group && (!group.ready || group.sent)) return false
    if (
      !target.work &&
      tx
        .select({ id: assignments.deliveryId })
        .from(assignments)
        .where(and(eq(assignments.ownerSessionId, sessionId), eq(assignments.sourceId, sourceId)))
        .get()
    )
      return false
    return !!tx
      .insert(publications)
      .values({ sessionId, sourceId, kind: 'correction', intent: 'correction' })
      .onConflictDoNothing({ target: [publications.sessionId, publications.sourceId, publications.intent] })
      .returning({ id: publications.id })
      .get()
  }

  publishTx(tx: DbOrTx, sessionId: string, sourceId: string, response: Response) {
    const target = this.recipientTx(tx, sessionId, sourceId, response.kind)
    if (!target || !response.text.trim() || (target.progress && response.kind !== 'progress')) unavailable()
    const joint = response.kind === 'progress' ? undefined : jointResponseTx(tx, sessionId, sourceId, target.work)
    if (joint && !joint.ready) unavailable()
    const selected = target.work ?? response.work
    const members = joint
      ? joint.members.map((member) => {
          const row = member.deliveryId && works.byDeliveryTx(tx, member.deliveryId)
          if (!row) unavailable()
          return row
        })
      : selected
        ? [selected]
        : []
    const allowed = (row: AssistantWorkRow) => members.some((member) => member.deliveryId === row.deliveryId)
    if ((response.work && !allowed(response.work)) || (target.work && !allowed(target.work))) unavailable()
    if (selected && !target.work && target.input.workRef) {
      const { workRef, revision } = target.input
      const ownRevision = selected.sourceId === sourceId && revision !== null && selected.revision === revision + 1
      if (workRef !== selected.workRef || (revision !== selected.revision && !ownRevision)) unavailable()
    }
    for (const row of members) {
      if (row.parentDeliveryId || !works.isPublicTx(tx, row)) unavailable()
      works.verifyTx(tx, row, sessionId, row.sessionId)
    }
    // Anchor a joint response to the same first item regardless of receipt order.
    const work = members[0]
    if (joint) sourceId = joint.sourceId
    const files: string[] = []
    if (response.attachments?.length) {
      if (!work) unavailable()
      const artifacts = members.flatMap((row) => currentCardTx(tx, row).artifacts)
      for (const label of response.attachments) {
        const file = artifacts.find((artifact) => artifact.fileEntryId === label)
        if (!file || files.includes(file.fileEntryId)) unavailable()
        files.push(file.fileEntryId)
      }
    }
    const { kind, text } = response
    const intent =
      kind === 'progress' ? (work ? `progress:${work.workRef}:${work.revision}` : kind) : (joint?.intent ?? 'response')
    const workRef = work?.workRef ?? null
    const revision = work?.revision ?? null
    const previous = tx
      .select()
      .from(publications)
      .where(
        and(eq(publications.sessionId, sessionId), eq(publications.sourceId, sourceId), eq(publications.intent, intent))
      )
      .get()
    const row = previous ?? (target.work && intent === 'response' ? originalResultTx(tx, target.work) : undefined)
    if (row) {
      if (
        row.kind !== kind ||
        row.workRef !== workRef ||
        row.revision !== revision ||
        row.text !== text ||
        JSON.stringify(row.files) !== JSON.stringify(files)
      )
        throw DataApiErrorFactory.conflict('This response has already been published.', 'Answer')
      return row.id
    }
    return tx
      .insert(publications)
      .values({ sessionId, sourceId, kind, intent, workRef, revision, text, files })
      .returning({ id: publications.id })
      .get().id
  }

  publishScheduleNoticeTx(
    tx: DbOrTx,
    input: { runId: string; sessionId: string; sourceId: string; workspaceId?: string; text: string; files: string[] }
  ): string {
    const binding = pa.getCoordinatorBindingTx(tx, input.sessionId)
    if (!binding || (binding.workspaceId && binding.workspaceId !== input.workspaceId) || !input.text.trim())
      unavailable()
    if (
      !tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.sessionId, input.sessionId), eq(messages.id, input.sourceId), eq(messages.role, 'user')))
        .get()
    )
      unavailable()
    const project = input.workspaceId ? findProjectTx(tx, input.workspaceId) : undefined
    if (input.workspaceId && !project) unavailable()
    const intent = `schedule:${input.runId}`
    const values = {
      sessionId: input.sessionId,
      sourceId: input.sourceId,
      kind: 'notice' as const,
      intent,
      text: input.text,
      files: input.files,
      project: project && { workspaceId: project.workspaceId, revision: project.revision }
    }
    const existing = tx
      .select()
      .from(publications)
      .where(
        and(
          eq(publications.sessionId, input.sessionId),
          eq(publications.sourceId, input.sourceId),
          eq(publications.intent, intent)
        )
      )
      .get()
    if (existing) {
      if (existing.text !== values.text || JSON.stringify(existing.files) !== JSON.stringify(values.files))
        throw DataApiErrorFactory.conflict('The confirmed schedule notice has different content.', 'Schedule notice')
      return existing.id
    }
    return tx.insert(publications).values(values).returning({ id: publications.id }).get().id
  }

  conversation(coordinatorWorkspaceId?: string): AssistantConversation {
    const tx = application.get('DbService').getDb()
    const binding = pa.getScopeBindingTx(tx, coordinatorWorkspaceId)
    if (!binding) unavailable()
    const sessionId = binding.mainSessionId
    const rows = tx
      .select({
        row: publications,
        replyId: messages.replyId,
        status: replies.status,
        data: messages.data,
        answersRequest
      })
      .from(publications)
      .innerJoin(messages, and(eq(messages.id, publications.sourceId), eq(messages.sessionId, publications.sessionId)))
      .leftJoin(replies, and(eq(replies.id, messages.replyId), eq(replies.sessionId, messages.sessionId)))
      .where(eq(publications.sessionId, sessionId))
      .orderBy(publications.id)
      .all()
    const covered = new Set(rows.filter((item) => item.answersRequest).map(({ row }) => row.sourceId))
    const accepted = tx
      .select({ sourceId: assignments.sourceId })
      .from(assignments)
      .where(eq(assignments.ownerSessionId, sessionId))
      .all()
    for (const { sourceId } of accepted) covered.add(sourceId)
    const work =
      coordinatorWorkspaceId === undefined
        ? this.works()
        : this.projectWorksTx(tx, readProjectTx(tx, coordinatorWorkspaceId), [sessionId], true)
    const entries: AssistantEntry[] = []
    for (const { row, replyId, status, data } of rows) {
      if (row.kind === 'correction') continue
      const { id, kind, text, createdAt, workRef, revision, sourceId } = row
      const sources =
        row.files.length && row.intent.startsWith('joint:')
          ? row.intent
              .slice('joint:'.length)
              .split(',')
              .flatMap((id) => {
                const member = works.byDeliveryTx(tx, id)
                return member?.ownerSessionId === sessionId ? [member] : []
              })
          : [{ workRef, revision }]
      const scheduled = row.intent.startsWith('schedule:')
        ? agentTaskRunService.getManagedRunTx(tx, row.intent.slice('schedule:'.length))
        : null
      const attachments = row.files.flatMap((id, index) => {
        if (kind === 'input' && !hasMaterialFileRefTx(tx, sourceId, id)) return []
        if (
          scheduled &&
          (scheduled.localPublicationId !== row.id ||
            scheduled.reportSessionId !== row.sessionId ||
            !scheduled.assistantMessageId ||
            !hasMaterialFileRefTx(tx, scheduled.assistantMessageId, id))
        )
          return []
        if (
          !scheduled &&
          kind !== 'input' &&
          !work.some(
            (card) =>
              sources.some((member) => member.workRef === card.workRef && member.revision === card.revision) &&
              card.artifacts.some((artifact) => artifact.fileEntryId === id)
          )
        )
          return []
        const file = fileTx(tx, id)
        if (!file) return []
        return kind === 'input' && row.files.length > 1 ? { ...file, position: index + 1 } : file
      })
      const entry: AssistantEntry = {
        id,
        kind,
        text,
        createdAt,
        attachments,
        ...(row.project && { workspaceId: row.project.workspaceId }),
        ...(kind === 'input' && row.project?.workspaceFiles?.length
          ? { workspaceFiles: row.project.workspaceFiles.map(({ filename }) => filename) }
          : {}),
        ...(workRef && revision ? { workRef, revision } : {})
      }
      if (kind === 'input' && !covered.has(sourceId)) {
        entry.state = (replyId ? status === 'pending' : !!data.coordinatorInput) ? 'processing' : 'retry'
      }
      entries.push(entry)
    }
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

  links() {
    const tx = application.get('DbService').getDb()
    return works.listLinked(globalSession(tx)).map(({ id, name }) => ({ id, name }))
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
      const request = works.verifyTx(tx, work, owner.mainSessionId, sessionId)
      verifyWorkCheckoutTx(tx, work, request.envelope.checkoutIdentity)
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
  notify() {
    notifyDataApiDataChange(this.effects())
  }
}
export const assistantPublicationService = new AssistantPublicationService()
