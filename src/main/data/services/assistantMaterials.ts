import { and, desc, eq, inArray, isNotNull, isNull, lt, not, or, sql } from 'drizzle-orm'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import {
  type CoordinatorArtifactRegistration,
  agentSessionMessagePartTable as parts,
  agentSessionMessageTable as messages
} from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable as environments } from '@data/db/schemas/agentWorkspaceEnvironment'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable as refs } from '@data/db/schemas/fileRelations'
import {
  type AssistantWorkspaceFile,
  type AssistantWorkRow,
  assistantWorkTable as works
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import { readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema, type AbsoluteFilePath } from '@shared/types/file'

import { agentSessionPathIds, getAgentSessionHead } from './agentSessionMessageTree'
import { readAssignmentTx } from './assistantAssignments'
import { assistantWorkService } from './AssistantWorkService'
import { coordinatedMessageSql } from './coordinatedMessageVisibility'
import { personalAssistantService } from './PersonalAssistantService'

export function workspaceFileUrl(id: string) {
  return `cherry-pa-workspace:${id}`
}

export function matchesWorkspaceFilePart(part: FileUIPart, source: AssistantWorkspaceFile) {
  const meta = readCherryMeta(part)
  return (
    meta?.fileTokenSourceId === source.id &&
    !meta.fileEntryId &&
    !meta.originalPath &&
    part.url === workspaceFileUrl(source.id) &&
    part.filename === source.filename
  )
}

export interface MaterialSourceIdentity {
  sessionId: string
  sourceRef: string
}

export function unavailableMaterial() {
  return DataApiErrorFactory.notFound('Selected work material')
}

export function isUnavailableMaterial(error: unknown): boolean {
  return isDataApiError(error) && (error.code === ErrorCode.NOT_FOUND || error.code === ErrorCode.CONFLICT)
}

export function readMaterialPartsTx(tx: DbOrTx, sessionId: string, messageId: string): CherryMessagePart[] {
  return tx
    .select({ part: parts.payload })
    .from(parts)
    .where(and(eq(parts.sessionId, sessionId), eq(parts.messageId, messageId)))
    .orderBy(parts.seq)
    .all()
    .map(({ part }) => part)
}

export function readMaterialSourcePartsTx(tx: DbOrTx, source: MaterialSourceIdentity): CherryMessagePart[] {
  const row = tx
    .select({ id: messages.id, status: messages.deliveryStatus })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, source.sessionId),
        eq(messages.id, source.sourceRef),
        eq(messages.role, 'user'),
        eq(messages.status, 'success')
      )
    )
    .get()
  if (!row) throw unavailableMaterial()
  if (row.status) {
    const root = authorizedMaterialWorkTx(tx, source.sourceRef)
    if (!root || root.sessionId !== source.sessionId || !readAssignmentTx(tx, source.sourceRef))
      throw unavailableMaterial()
  }
  return readMaterialPartsTx(tx, source.sessionId, source.sourceRef)
}

export function readMaterialFileEntryTx(tx: DbOrTx, fileEntryId: string) {
  return tx
    .select()
    .from(fileEntryTable)
    .where(and(eq(fileEntryTable.id, fileEntryId), isNull(fileEntryTable.deletedAt)))
    .get()
}

export function hasMaterialFileRefTx(tx: DbOrTx, messageId: string, fileEntryId: string): boolean {
  return Boolean(
    tx
      .select({ id: refs.id })
      .from(refs)
      .where(and(eq(refs.sourceId, messageId), eq(refs.fileEntryId, fileEntryId), eq(refs.role, 'attachment')))
      .get()
  )
}

// Check placed inputs and uploads on the same visible branch, without loading unrelated message bodies.
export function coordinatorUploadRefsTx(
  tx: DbOrTx,
  sessionId: string,
  inputRefs: readonly string[],
  sourceId?: string
) {
  const head = getAgentSessionHead(tx, sessionId)
  if (!head || !inputRefs.length) return []
  const rows = tx
    .select({ id: messages.id, fileEntryId: refs.fileEntryId })
    .from(messages)
    .leftJoin(refs, and(eq(messages.id, refs.sourceId), eq(refs.role, 'attachment')))
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'user'),
        or(inArray(messages.id, [...inputRefs]), sourceId ? eq(messages.id, sourceId) : isNotNull(refs.fileEntryId)),
        sql`json_extract(${messages.data}, '$.paInput.id') = ${messages.id}`,
        sql`json_extract(${messages.data}, '$.stagedFollowup') IS NULL`,
        sql`json_extract(${messages.data}, '$.coordinatorInput') IS NULL`,
        not(coordinatedMessageSql()),
        inArray(messages.id, agentSessionPathIds(sessionId, head, { stopAtContextBoundary: true }))
      )
    )
    .all()
  if (!inputRefs.every((input) => rows.some(({ id }) => id === input))) return []
  return rows.filter(({ id }) => !inputRefs.includes(id))
}

export function readMaterialWorkspaceTx(tx: DbOrTx, sessionId: string): AbsoluteFilePath {
  const workspace = tx
    .select({ path: agentWorkspaceTable.path, environment: environments.path })
    .from(agentWorkspaceTable)
    .innerJoin(agentSessionTable, eq(agentSessionTable.workspaceId, agentWorkspaceTable.id))
    .leftJoin(environments, eq(agentSessionTable.environmentId, environments.id))
    .where(and(eq(agentSessionTable.id, sessionId), isNull(agentSessionTable.deletedAt)))
    .get()
  const parsed = AbsoluteFilePathSchema.safeParse(workspace?.environment ?? workspace?.path)
  if (!parsed.success) throw unavailableMaterial()
  return parsed.data
}

export function readCoordinatedMaterialDeliveryTx(tx: DbOrTx, sessionId: string, turnRef: string) {
  const delivery = tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.deliveryTurnRef, turnRef),
        eq(messages.deliveryStatus, 'delivering')
      )
    )
    .get()
  return delivery?.delivery?.coordinated ? delivery : undefined
}

function verifyMaterialWorkRevisionTx(tx: DbOrTx, work: AssistantWorkRow, requireCurrent: boolean): void {
  const request = assistantWorkService.verifyTx(tx, work, work.ownerSessionId, work.sessionId, requireCurrent)
  const binding = personalAssistantService.getCoordinatorBindingTx(tx, work.ownerSessionId)
  const parent = readAssignmentTx(tx, work.parentDeliveryId ?? work.deliveryId)
  const scheduled = personalAssistantService.assertScheduledWorkTx(tx, work)
  if (parent?.outcome === 'cancelled') throw unavailableMaterial()
  if (
    binding?.mainSessionId !== work.ownerSessionId ||
    binding.agentId !== request.envelope.sender.agentId ||
    (binding.workspaceId &&
      (work.workspaceId !== binding.workspaceId ||
        (!work.parentDeliveryId &&
          !scheduled &&
          !personalAssistantService.isProjectUserInputTx(tx, binding, work.sourceId))))
  )
    throw unavailableMaterial()
}

export function verifyMaterialWorkTx(tx: DbOrTx, work: AssistantWorkRow): void {
  verifyMaterialWorkRevisionTx(tx, work, true)
}

export function authorizedMaterialWorkTx(
  tx: DbOrTx,
  requestId: string,
  requireCurrent = true
): AssistantWorkRow | undefined {
  const work = assistantWorkService.byDeliveryTx(tx, requestId)
  if (!work) return
  try {
    verifyMaterialWorkRevisionTx(tx, work, requireCurrent)
    return work
  } catch (error) {
    if (isUnavailableMaterial(error)) return
    throw error
  }
}

/** Ordinary sessions inherit only exact reads along this work's uninterrupted revision chain. */
export function historicalMaterialWorksTx(
  tx: DbOrTx,
  sessionId: string,
  deliveryId: string,
  { exactRead }: { exactRead: boolean }
): AssistantWorkRow[] {
  const current = assistantWorkService.byDeliveryTx(tx, deliveryId)
  if (
    !current ||
    current.sessionId !== sessionId ||
    current.revision === 1 ||
    (!exactRead && assistantWorkService.targetTx(tx, sessionId)?.purpose !== 'worker') ||
    !assistantWorkService.isPublicTx(tx, current)
  )
    return []
  if (
    current.parentDeliveryId &&
    (!authorizedMaterialWorkTx(tx, current.parentDeliveryId) ||
      readAssignmentTx(tx, current.parentDeliveryId)?.outcome !== null)
  )
    return []

  try {
    verifyMaterialWorkTx(tx, current)
    personalAssistantService.assertWorkDeliveryTx(tx, sessionId, deliveryId, 'delivering')
  } catch (error) {
    if (isDataApiError(error)) return []
    throw error
  }
  const request = tx.select().from(messages).where(eq(messages.id, deliveryId)).get()
  if (!request || !request.deliveryTurnRef || request.replyId !== request.deliveryTurnRef) return []
  const revisions = tx
    .select({ work: works, input: messages })
    .from(works)
    .innerJoin(messages, and(eq(messages.id, works.deliveryId), eq(messages.sessionId, works.sessionId)))
    .where(
      and(
        eq(works.workRef, current.workRef),
        lt(works.revision, current.revision),
        inArray(works.deliveryId, agentSessionPathIds(sessionId, deliveryId, { stopAtContextBoundary: true })),
        inArray(
          works.sourceId,
          agentSessionPathIds(current.ownerSessionId, current.sourceId, { stopAtContextBoundary: true })
        )
      )
    )
    .orderBy(desc(works.revision))
    .all()
  const authorized: AssistantWorkRow[] = []
  let revision = current.revision
  let input = request
  for (const { work, input: previous } of revisions) {
    if (
      work.revision !== revision - 1 ||
      work.ownerSessionId !== current.ownerSessionId ||
      work.sessionId !== current.sessionId ||
      work.agentId !== current.agentId ||
      work.workspaceId !== current.workspaceId ||
      work.environmentId !== current.environmentId ||
      work.parentDeliveryId !== current.parentDeliveryId ||
      !assistantWorkService.isPublicTx(tx, work) ||
      previous.status !== 'success' ||
      previous.deliveryStatus !== 'consumed' ||
      !previous.replyId ||
      input.parentId !== previous.replyId ||
      previous.delivery?.checkoutIdentity !== request.delivery?.checkoutIdentity ||
      (previous.delivery?.outcome !== 'success' && previous.delivery?.outcome !== 'failed') ||
      previous.delivery?.error?.code === 'CANCELLED' ||
      previous.delivery?.delegation
    )
      break
    const reply = tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, previous.replyId),
          eq(messages.sessionId, sessionId),
          eq(messages.parentId, work.deliveryId),
          eq(messages.role, 'assistant'),
          inArray(messages.status, ['success', 'error'])
        )
      )
      .get()
    if (!reply) break
    try {
      verifyMaterialWorkRevisionTx(tx, work, false)
    } catch (error) {
      if (isDataApiError(error)) break
      throw error
    }
    authorized.push(work)
    revision = work.revision
    input = previous
  }
  return authorized
}

export function artifactMessageTx(tx: DbOrTx, sessionId: string, id: string) {
  const row = tx
    .select({ id: messages.id, data: messages.data, replyId: messages.replyId, role: messages.role })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.id, id)))
    .get()
  if (!row) throw unavailableMaterial()
  return row
}

/** Keep private drafts on the assignment's original reply, separate from the files actually returned upstream. */
export function assignmentDraftTx(tx: DbOrTx, assignment: AssistantWorkRow) {
  const { sessionId, deliveryId } = assignment
  const start = artifactMessageTx(tx, sessionId, deliveryId)
  if (!start.replyId) return
  const draft = artifactMessageTx(tx, sessionId, start.replyId)
  if (draft.role !== 'assistant') throw unavailableMaterial()
  return draft
}

export function recordCoordinatorArtifactsTx(
  tx: DbOrTx,
  request: Pick<NonNullable<ReturnType<typeof readCoordinatedMaterialDeliveryTx>>, 'id' | 'data'>,
  artifacts: readonly CoordinatorArtifactRegistration[]
): void {
  const paths = new Set(artifacts.map(({ path }) => path))
  const previous = request.data.coordinatorArtifacts ?? []
  for (const item of previous) {
    if (paths.has(item.path))
      tx.delete(refs)
        .where(and(eq(refs.sourceId, request.id), eq(refs.fileEntryId, item.fileEntryId), eq(refs.role, 'attachment')))
        .run()
  }
  for (const { fileEntryId } of artifacts) {
    if (readMaterialFileEntryTx(tx, fileEntryId)?.origin !== 'internal') throw unavailableMaterial()
    tx.insert(refs).values({ sourceId: request.id, fileEntryId, role: 'attachment' }).run()
  }
  tx.update(messages)
    .set({
      data: {
        ...request.data,
        coordinatorArtifacts: [...previous.filter(({ path }) => !paths.has(path)), ...artifacts]
      }
    })
    .where(eq(messages.id, request.id))
    .run()
}

export function coordinatorResultFilePartsTx(tx: DbOrTx, requestId: string, requireCurrent = true): FileUIPart[] {
  if (!authorizedMaterialWorkTx(tx, requestId, requireCurrent)) return []
  const data = tx.select({ data: messages.data }).from(messages).where(eq(messages.id, requestId)).get()?.data
  return (data?.coordinatorArtifacts ?? []).flatMap(({ fileEntryId, mediaType, url }) => {
    const entry = readMaterialFileEntryTx(tx, fileEntryId)
    if (entry?.origin !== 'internal' || !hasMaterialFileRefTx(tx, requestId, fileEntryId)) return []
    return [
      withCherryMeta(
        {
          type: 'file',
          url,
          mediaType,
          filename: entry.ext ? `${entry.name}.${entry.ext}` : entry.name
        },
        { fileEntryId }
      )
    ]
  })
}
