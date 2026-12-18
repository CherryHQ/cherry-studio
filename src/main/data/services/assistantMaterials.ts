import { and, eq, isNull } from 'drizzle-orm'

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
import type { AssistantWorkspaceFile, AssistantWorkRow } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import { readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema, type AbsoluteFilePath } from '@shared/types/file'

import { readAssignmentTx } from './assistantAssignments'
import { assistantWorkService } from './AssistantWorkService'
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

/** A global title can include text that the user never shared with the project. */
export function projectWorkTitleTx(tx: DbOrTx, work: AssistantWorkRow): string {
  const fragments = readMaterialPartsTx(tx, work.sessionId, work.deliveryId).flatMap((part) =>
    part.type === 'text' ? [part.text] : []
  )
  return fragments.some((text) => text.includes(work.title)) ? work.title : (fragments[0]?.trim().slice(0, 140) ?? '')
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

export function verifyMaterialWorkTx(tx: DbOrTx, work: AssistantWorkRow): void {
  const request = assistantWorkService.verifyTx(tx, work, work.ownerSessionId, work.sessionId)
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

export function authorizedMaterialWorkTx(tx: DbOrTx, requestId: string): AssistantWorkRow | undefined {
  const work = assistantWorkService.byDeliveryTx(tx, requestId)
  if (!work) return
  try {
    verifyMaterialWorkTx(tx, work)
    return work
  } catch (error) {
    if (isUnavailableMaterial(error)) return
    throw error
  }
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

export function coordinatorResultFilePartsTx(tx: DbOrTx, requestId: string): FileUIPart[] {
  if (!authorizedMaterialWorkTx(tx, requestId)) return []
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
