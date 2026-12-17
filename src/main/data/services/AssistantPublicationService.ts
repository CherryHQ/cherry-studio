import { and, eq, inArray } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import mime from 'mime'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import {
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

import { readAssignmentTx, readJointWorkTx } from './assistantAssignments'
import {
  coordinatorResultFilePartsTx,
  hasMaterialFileRefTx,
  readMaterialFileEntryTx,
  readMaterialPartsTx,
  projectWorkTitleTx
} from './assistantMaterials'
import { readProjectTx, findProjectTx } from './assistantProjects'
import { assistantWorkService as works } from './AssistantWorkService'
import { personalAssistantService as pa } from './PersonalAssistantService'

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

function answeredTx(tx: DbOrTx, sessionId: string, sourceId: string) {
  return tx
    .select({ id: publications.id })
    .from(publications)
    .where(
      and(
        eq(publications.sessionId, sessionId),
        eq(publications.sourceId, sourceId),
        inArray(publications.kind, ['answer', 'notice'])
      )
    )
    .get()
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
      if (assignment.outcome === 'partial') return { ...card, blocker: 'needs_review' }
      if (!assignment.outcome) {
        if (request.status === 'failed') return { ...card, blocker: 'needs_review' }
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
      return { ...card, status: 'failed', blocker: code?.includes('APPROVAL') ? 'approval' : 'execution_failed' }
    }
    const receipt = receiptTx(tx, work)
    const joint = jointResponseTx(tx, work.ownerSessionId, work.sourceId, work)
    if (!receipt || pa.readCoordinatorReceipt(work.ownerSessionId, receipt.id, tx)?.outcome !== 'success') {
      return { ...card, blocker: 'needs_review' }
    }
    return {
      ...card,
      status: 'completed',
      artifacts: resultsTx(tx, work, receipt.id),
      ...(receipt.status === 'consumed' &&
        (!joint || (joint.ready && !joint.sent)) &&
        !answeredTx(tx, work.ownerSessionId, receipt.id) && { blocker: 'needs_review' as const })
    }
  } catch (error) {
    if (!isDataApiError(error)) throw error
    return { ...card, blocker: 'unavailable' }
  }
}

function globalSession(tx: DbOrTx) {
  return pa.getGlobalBindingTx(tx)?.mainSessionId ?? unavailable()
}

class AssistantPublicationService {
  /** Only the Main-owned admission can create this input marker. A user role alone proves nothing. */
  recordInputTx(tx: DbOrTx, sessionId: string, sourceId: string, selection?: WorkSelection, workspaceId?: string) {
    if (globalSession(tx) !== sessionId || !pa.isCoordinatorUserInput(sessionId, sourceId, tx)) unavailable()
    const selected = selection ? works.currentTx(tx, selection.workRef) : undefined
    if (selection) {
      if (
        !selected ||
        selected.revision !== selection.expectedRevision ||
        (workspaceId !== undefined && workspaceId !== selected.workspaceId)
      )
        unavailable()
      works.verifyTx(tx, selected, sessionId, selected.sessionId)
    }
    const effectiveWorkspace = workspaceId ?? selected?.workspaceId
    const project = effectiveWorkspace === undefined ? undefined : findProjectTx(tx, effectiveWorkspace)
    if (workspaceId !== undefined && !project) unavailable()
    if (project && (project.state !== 'active' || project.scope.binding === 'needs_repair'))
      throw DataApiErrorFactory.resourceLocked('Project', project.workspaceId, 'project unavailable')
    const parts = readMaterialPartsTx(tx, sessionId, sourceId)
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
        project: project ? { workspaceId: project.workspaceId, revision: project.revision } : null,
        text,
        files,
        workRef: selection?.workRef,
        revision: selection?.expectedRevision
      })
      .run()
  }

  inputProjectTx(tx: DbOrTx, sessionId: string, sourceId: string) {
    return inputTx(tx, sessionId, sourceId)?.project ?? undefined
  }

  selectionTx(tx: DbOrTx, sessionId: string, sourceId: string): WorkSelection | undefined {
    const input = inputTx(tx, sessionId, sourceId)
    if (input?.workRef && input.revision) return { workRef: input.workRef, expectedRevision: input.revision }
    return undefined
  }

  /** A completion may publish only for the admitted user input that owns this work. */
  private recipientTx(tx: DbOrTx, sessionId: string, sourceId: string) {
    if (globalSession(tx) !== sessionId) return
    const input = inputTx(tx, sessionId, sourceId)
    if (input && pa.isCoordinatorUserInput(sessionId, sourceId, tx)) return { input }
    const receipt = pa.readCoordinatorReceipt(sessionId, sourceId, tx)
    if (receipt?.status !== 'delivering') return
    const work = works.byDeliveryTx(tx, receipt.requestId)
    if (!work || work.ownerSessionId !== sessionId) return
    const owner = inputTx(tx, sessionId, work.sourceId)
    const progress = receipt.kind === 'progress'
    if (progress && readAssignmentTx(tx, work.deliveryId)?.outcome) return
    return owner ? { input: owner, work, progress } : undefined
  }

  claimMissingTx(tx: DbOrTx, sessionId: string, sourceId: string) {
    const target = this.recipientTx(tx, sessionId, sourceId)
    if (!target || target.progress || answeredTx(tx, sessionId, sourceId)) return false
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
    const target = this.recipientTx(tx, sessionId, sourceId)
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
    for (const row of members) works.verifyTx(tx, row, sessionId, row.sessionId)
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
    const row = tx
      .select()
      .from(publications)
      .where(
        and(eq(publications.sessionId, sessionId), eq(publications.sourceId, sourceId), eq(publications.intent, intent))
      )
      .get()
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

  conversation(): AssistantConversation {
    const tx = application.get('DbService').getDb()
    const sessionId = globalSession(tx)
    const rows = tx
      .select({ row: publications, replyId: messages.replyId, status: replies.status, data: messages.data })
      .from(publications)
      .innerJoin(messages, and(eq(messages.id, publications.sourceId), eq(messages.sessionId, publications.sessionId)))
      .leftJoin(replies, and(eq(replies.id, messages.replyId), eq(replies.sessionId, messages.sessionId)))
      .where(eq(publications.sessionId, sessionId))
      .orderBy(publications.id)
      .all()
    const covered = new Set(
      rows.filter(({ row }) => row.kind === 'answer' || row.kind === 'notice').map(({ row }) => row.sourceId)
    )
    const accepted = tx
      .select({ sourceId: assignments.sourceId })
      .from(assignments)
      .where(eq(assignments.ownerSessionId, sessionId))
      .all()
    for (const { sourceId } of accepted) covered.add(sourceId)
    const work = this.works()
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
      const attachments = row.files.flatMap((id, index) => {
        if (kind === 'input' && !hasMaterialFileRefTx(tx, sourceId, id)) return []
        if (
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
      return works.listCurrent(globalSession(tx), tx).map(({ work, projectId }) => currentCardTx(tx, work, projectId))
    const project = readProjectTx(tx, workspaceId)
    const global = pa.getGlobalBindingTx(tx)
    const owners = [global?.mainSessionId, project.scope.binding === 'bound' ? project.mainSessionId : undefined]
    return owners
      .flatMap((owner) =>
        owner
          ? works.listCurrent(owner, tx, workspaceId).flatMap(({ work }) => {
              const card = currentCardTx(tx, work)
              return card.blocker === 'unavailable'
                ? []
                : [{ ...card, missingItems: undefined, workspaceId, title: projectWorkTitleTx(tx, work) }]
            })
          : []
      )
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  work(workRef: string, workspaceId?: string) {
    const tx = application.get('DbService').getDb()
    const work = works.currentTx(tx, workRef)
    if (!work) unavailable()
    if (workspaceId === undefined) {
      if (work.ownerSessionId !== globalSession(tx)) unavailable()
      return currentCardTx(tx, work, findProjectTx(tx, work.workspaceId)?.workspaceId)
    }
    const project = readProjectTx(tx, workspaceId)
    const owner = pa.getCoordinatorBinding(work.ownerSessionId, tx)
    if (
      work.workspaceId !== workspaceId ||
      !owner ||
      (owner.workspaceId !== undefined && owner.mainSessionId !== project.mainSessionId)
    )
      unavailable()
    const card = currentCardTx(tx, work)
    if (card.blocker === 'unavailable') unavailable()
    return { ...card, missingItems: undefined, workspaceId, title: projectWorkTitleTx(tx, work) }
  }

  links() {
    const tx = application.get('DbService').getDb()
    return works.listLinked(globalSession(tx)).map(({ id, name }) => ({ id, name }))
  }

  destination(sessionId: string): AssistantDestination {
    const tx = application.get('DbService').getDb()
    try {
      if (pa.isOrdinarySession(sessionId, tx)) return { kind: 'ordinary' }
      const owner = globalSession(tx)
      if (sessionId === owner) return { kind: 'personal-assistant' }
      const match = works.listCurrent(owner, tx).find(({ work }) => work.sessionId === sessionId)
      if (match) {
        works.verifyTx(tx, match.work, owner, sessionId)
        return { kind: 'work-card', workRef: match.work.workRef }
      }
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
