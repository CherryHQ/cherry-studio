import path from 'node:path'
import { buffer as readStreamToBuffer } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import type { CoordinatorArtifactRegistration } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import {
  authorizedMaterialWorkTx,
  coordinatorResultFilePartsTx,
  hasMaterialFileRefTx,
  isUnavailableMaterial,
  matchesWorkspaceFilePart,
  type MaterialSourceIdentity,
  readCoordinatedMaterialDeliveryTx,
  readMaterialFileEntryTx,
  readMaterialPartsTx,
  readMaterialSourcePartsTx,
  readMaterialWorkspaceTx,
  recordCoordinatorArtifactsTx,
  unavailableMaterial,
  verifyMaterialWorkTx
} from '@data/services/assistantMaterials'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import { assertCoordinatorTurn, readScheduledCoordinateTx, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import { resolveWorkspaceFile } from '@main/ai/channels'
import { getLiveCoordinatorToolScope } from '@main/ai/runtime/piDurable/durableCoordinatorToolScope'
import type { Disposable } from '@main/core/lifecycle'
import { resolveWorkspaceFileProjectTx } from '@main/services/file'
import { type FileAttachment, MAX_FILE_SIZE_BYTES } from '@main/utils/downloadAsBase64'
import { isOutsidePath, lstat, openReadableFileSnapshot, realpath } from '@main/utils/file'
import type { DeliveryPayload } from '@shared/ai/agentSessionDelivery'
import type { ReportArtifactsInput } from '@shared/ai/builtinTools'
import { DataApiError, DataApiErrorFactory, type ErrorCode } from '@shared/data/api/errors'
import type { PaPlanSource } from '@shared/data/api/schemas/paSchedules'
import type { FileEntryId } from '@shared/data/types/file'
import type { CherryMessagePart, FileUIPart, TextUIPart } from '@shared/data/types/message'
import { readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema, type AbsoluteFilePath } from '@shared/types/file'

import { createAssistantFileAttachmentHandle } from './assistantFileAttachments'
import type { FileAttachmentRef } from './attachmentTypes'
import { collectComposerFileTokenIds, isActiveManagedFilePart } from './composerFileParts'

const logger = loggerService.withContext('CoordinatorMaterials')

interface MaterialSelection {
  attachments?: readonly string[]
  source_excerpts?: readonly string[]
}

export class InvalidWorkMaterialError extends DataApiError<ErrorCode.NOT_FOUND> {
  constructor(readonly field: keyof MaterialSelection) {
    const error = unavailableMaterial()
    super(error.code, error.message, error.status, error.details)
  }
}

interface SourceFile {
  id: string
  filePart: FileUIPart
}

type PreparedSource =
  | { kind: 'upload'; fileEntryId: string }
  | { kind: 'workspace'; originalPath: AbsoluteFilePath; canonicalPath: AbsoluteFilePath; workspace: AbsoluteFilePath }

export type PreparedMaterial = { source: MaterialSourceIdentity } & (
  | { part: TextUIPart }
  | { part: FileUIPart; selection: string; authorizedSource: PreparedSource; fileEntryId: string }
)

/** Labels are local to this input. Parts removed from its composer snapshot remain unselectable. */
function sourceFiles(body: readonly CherryMessagePart[]): SourceFile[] {
  const active = collectComposerFileTokenIds({ id: '', role: 'user', parts: [...body] })
  return body
    .filter((part): part is FileUIPart => part.type === 'file')
    .flatMap((filePart, index) =>
      isActiveManagedFilePart(filePart, active) ? [{ id: `f${index + 1}`, filePart }] : []
    )
}

export function coordinatorAttachmentLabels(body: readonly CherryMessagePart[] = []): string[] {
  return sourceFiles(body).map(({ id, filePart }) => `${id} ${JSON.stringify(filePart.filename ?? 'file')}`)
}

function containsExcerpt(body: readonly CherryMessagePart[], text: string): boolean {
  return text.trim().length > 0 && body.some((part) => part.type === 'text' && part.text.includes(text))
}

function localFilePartPath(part: FileUIPart): AbsoluteFilePath | undefined {
  if (!part.url.startsWith('file://')) return
  try {
    return AbsoluteFilePathSchema.parse(fileURLToPath(part.url))
  } catch {
    return undefined
  }
}

function workspacePartPath(part: FileUIPart): AbsoluteFilePath | undefined {
  const meta = readCherryMeta(part)
  if (!meta?.fileTokenSourceId || !meta.originalPath || meta.fileEntryId) return
  const originalPath = localFilePartPath(part)
  return originalPath === meta.originalPath ? originalPath : undefined
}

async function isRegularMaterialFile(filePath: AbsoluteFilePath): Promise<boolean> {
  return lstat(filePath).then(
    ({ isFile }) => isFile,
    () => false
  )
}

async function readSelectedFile(part: FileUIPart, requestedPath: string): Promise<FileAttachment> {
  const snapshot = await openReadableFileSnapshot(AbsoluteFilePathSchema.parse(requestedPath))
  try {
    if (snapshot.size > MAX_FILE_SIZE_BYTES) throw unavailableMaterial()
    const bytes = await readStreamToBuffer(snapshot.createReadStream())
    return {
      filename: part.filename || path.basename(requestedPath),
      data: bytes.toString('base64'),
      media_type: part.mediaType,
      size: bytes.length
    }
  } finally {
    await snapshot.close()
  }
}

async function canonicalWorkspaceFile(
  workspace: AbsoluteFilePath,
  filePath: AbsoluteFilePath
): Promise<AbsoluteFilePath> {
  const [root, target] = await Promise.all([realpath(workspace), realpath(filePath)])
  const relative = path.relative(root, target)
  if (!relative || isOutsidePath(relative) || !(await isRegularMaterialFile(target))) throw unavailableMaterial()
  return target
}

function stillUploaded(tx: DbOrTx, sourceId: string, filePart: FileUIPart, fileEntryId: string): boolean {
  return (
    readCherryMeta(filePart)?.fileEntryId === fileEntryId &&
    readMaterialFileEntryTx(tx, fileEntryId)?.origin === 'internal' &&
    hasMaterialFileRefTx(tx, sourceId, fileEntryId)
  )
}

async function prepareFile(
  tx: DbOrTx,
  source: MaterialSourceIdentity,
  selection: string,
  part: FileUIPart
): Promise<PreparedMaterial> {
  const files = application.get('FileManager')
  const upload = readCherryMeta(part)?.fileEntryId
  let authorizedSource: PreparedSource
  let fileEntryId: string

  if (upload) {
    const filename = files.getPhysicalPath(upload)
    if (!(await isRegularMaterialFile(filename))) throw unavailableMaterial()
    const forwarding = assistantWorkService.byDeliveryTx(tx, source.sourceRef)
    if (forwarding) {
      const grant = materialReadGrant(source.sessionId, source.sourceRef, filename)
      if (!grant || grant.fileEntryId !== upload || grant.work.deliveryId !== source.sourceRef)
        throw unavailableMaterial()
      if (grant.entry.origin === 'external') {
        const match = await matchesDirectSource(grant, filename)
        if (!match) throw unavailableMaterial()
        authorizedSource = {
          kind: 'workspace',
          workspace: match.workspace,
          originalPath: match.original,
          canonicalPath: filename
        }
      } else {
        if (!grant.source.some(({ filePart, source }) => stillUploaded(tx, source.sourceRef, filePart, upload)))
          throw unavailableMaterial()
        authorizedSource = { kind: 'upload', fileEntryId: upload }
      }
    } else {
      if (!stillUploaded(tx, source.sourceRef, part, upload)) throw unavailableMaterial()
      authorizedSource = { kind: 'upload', fileEntryId: upload }
    }
    fileEntryId = upload
  } else {
    const originalPath = workspacePartPath(part)
    if (!originalPath) throw unavailableMaterial()
    const workspace = readMaterialWorkspaceTx(tx, source.sessionId)
    const canonicalPath = await canonicalWorkspaceFile(workspace, originalPath)
    const entry = await files.ensureExternalEntry({
      externalPath: canonicalPath,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    fileEntryId = entry.id
    authorizedSource = { kind: 'workspace', originalPath, canonicalPath, workspace }
  }

  const file = await files.getById(fileEntryId)
  const metadata = await files.getMetadata(fileEntryId)
  if (metadata.kind !== 'file') throw unavailableMaterial()
  return {
    source,
    selection,
    authorizedSource,
    fileEntryId,
    part: withCherryMeta(
      {
        type: 'file',
        url: files.getUrl(fileEntryId),
        filename: file.ext ? `${file.name}.${file.ext}` : file.name,
        mediaType: metadata.mime
      },
      { fileEntryId }
    )
  }
}

function selectMaterials<T extends SourceFile>(
  body: readonly CherryMessagePart[],
  input: MaterialSelection,
  sources: readonly T[]
) {
  const excerpts = [...new Set(input.source_excerpts)]
  for (const text of excerpts) if (!containsExcerpt(body, text)) throw new InvalidWorkMaterialError('source_excerpts')

  const available = new Map(sources.map((source) => [source.id, source]))
  const selected = [...new Set(input.attachments)].map((id) => {
    const source = available.get(id)
    if (!source) throw new InvalidWorkMaterialError('attachments')
    return source
  })
  return { excerpts, selected }
}

export function coordinatorMaterialSource(tx: DbOrTx, origin: TrustedTurn): MaterialSourceIdentity {
  const { sessionId, sourceRef } = origin
  const binding = personalAssistantService.getCoordinatorBindingTx(tx, sessionId)
  if (
    origin.scheduledRun ||
    !binding?.workspaceId ||
    personalAssistantService.isProjectUserInputTx(tx, binding, sourceRef)
  )
    return { sessionId, sourceRef }
  const assignment = personalAssistantService.readProjectHandoffTx(tx, sessionId, sourceRef)
  if (!assignment) throw unavailableMaterial()
  return { sessionId, sourceRef: assignment.deliveryId }
}

export function describeSelectedMaterials(origin: TrustedTurn, input: MaterialSelection) {
  assertCoordinatorTurn(origin)
  const db = application.get('DbService').getDb()
  const { body, files } = dispatchMaterialsTx(db, origin)
  const { excerpts, selected } = selectMaterials(body, input, files)
  const multiple = files.length > 1 || files.some(({ id }) => id !== 'f1')
  return {
    excerpts: excerpts.map((text) => text.trim()),
    attachments: selected.map(({ id, filePart }) => ({
      name: filePart.filename ?? 'file',
      ...(multiple && { position: Number(id.slice(1)) })
    })),
    materialIdentity: selected.map(({ filePart }) => [
      filePart.filename,
      readCherryMeta(filePart)?.fileEntryId ?? workspacePartPath(filePart)
    ])
  }
}

function trustedWorkspacePlanFileTx(
  tx: DbOrTx,
  sessionId: string,
  sourceRef: string,
  filePart: FileUIPart,
  workspaceId?: string
) {
  const id = readCherryMeta(filePart)?.fileTokenSourceId
  if (!id || !workspaceId) throw unavailableMaterial()
  const grant = assistantPublicationService.inputWorkspaceFileTx(tx, sessionId, sourceRef, workspaceId, id)
  if (!grant || !matchesWorkspaceFilePart(filePart, grant)) throw unavailableMaterial()
  const { workspacePath } = resolveWorkspaceFileProjectTx(tx, workspaceId)
  return { grant, workspacePath }
}

function selectedPlanFileTx(tx: DbOrTx, sessionId: string, sourceRef: string, ref: string) {
  const body = readMaterialSourcePartsTx(tx, { sessionId, sourceRef })
  return selectMaterials(body, { attachments: [ref] }, sourceFiles(body)).selected[0].filePart
}

export function readPaWorkspaceFileTx(tx: DbOrTx, source: PaPlanSource, workspaceId?: string) {
  const { sessionId, sourceRef, ref, workspaceFileId } = source
  const filePart = selectedPlanFileTx(tx, sessionId, sourceRef, ref)
  const match = trustedWorkspacePlanFileTx(tx, sessionId, sourceRef, filePart, workspaceId)
  if (workspaceFileId !== match.grant.id) throw unavailableMaterial()
  return match
}

export function readPaPlanSourceTx(
  tx: DbOrTx,
  sessionId: string,
  sourceRef: string,
  ref: string,
  workspaceId?: string
): PaPlanSource {
  const filePart = selectedPlanFileTx(tx, sessionId, sourceRef, ref)
  const source = { ref, name: filePart.filename ?? 'file', sessionId, sourceRef }
  const fileEntryId = readCherryMeta(filePart)?.fileEntryId
  if (fileEntryId) {
    if (!stillUploaded(tx, sourceRef, filePart, fileEntryId)) throw unavailableMaterial()
    return { ...source, fileEntryId }
  }
  const { grant } = trustedWorkspacePlanFileTx(tx, sessionId, sourceRef, filePart, workspaceId)
  return { ...source, workspaceFileId: grant.id }
}

function scheduledUploadsTx(
  tx: DbOrTx,
  plan: ReturnType<typeof readScheduledCoordinateTx>['plan']
): (SourceFile & { source: MaterialSourceIdentity })[] {
  return plan.sources.flatMap(({ sessionId, sourceRef, ref: id, fileEntryId }) => {
    if (!fileEntryId) return []
    const filePart = selectedPlanFileTx(tx, sessionId, sourceRef, id)
    if (!stillUploaded(tx, sourceRef, filePart, fileEntryId)) throw unavailableMaterial()
    return [{ id, filePart, source: { sessionId, sourceRef } }]
  })
}

function dispatchMaterialsTx(tx: DbOrTx, origin: TrustedTurn) {
  const source = coordinatorMaterialSource(tx, origin)
  if (origin.scheduledRun) {
    const { plan } = readScheduledCoordinateTx(tx, origin)
    const body: CherryMessagePart[] = [{ type: 'text', text: plan.instruction }]
    return { source, body, files: scheduledUploadsTx(tx, plan) }
  }
  const body = readMaterialSourcePartsTx(tx, source)
  return { source, body, files: sourceFiles(body).map((file) => ({ ...file, source })) }
}

export function scheduledDispatchAttachmentLabels(tx: DbOrTx, origin: TrustedTurn): string[] {
  const { plan } = readScheduledCoordinateTx(tx, origin)
  return scheduledUploadsTx(tx, plan).map(({ id, filePart }) => `${id} ${JSON.stringify(filePart.filename ?? 'file')}`)
}

export async function prepareMaterials(origin: TrustedTurn, input: MaterialSelection): Promise<PreparedMaterial[]> {
  assertCoordinatorTurn(origin)
  const db = application.get('DbService').getDb()
  const { source, body, files: available } = dispatchMaterialsTx(db, origin)
  const { excerpts, selected } = selectMaterials(body, input, available)
  const files = await Promise.all(
    selected.map(async ({ id, filePart, source: authorization }) => {
      const prepared = await prepareFile(db, authorization, id, filePart)
      return { ...prepared, source }
    })
  )
  assertCoordinatorTurn(origin)
  return [...excerpts.map((text): PreparedMaterial => ({ source, part: { type: 'text', text } })), ...files]
}

export function coordinatorMaterialPayload(materials: readonly PreparedMaterial[]): DeliveryPayload {
  if (materials.length === 0)
    throw DataApiErrorFactory.validation({ source_excerpts: ['select an excerpt or attachment from this input'] })
  return {
    parts: materials.map(({ part }) => (part.type === 'text' ? { type: 'text', text: part.text.trim() } : part))
  }
}

/** The delivery writer creates refs from the clean parts. Confirm them and the source in the same transaction. */
export function bindMaterialsTx(tx: DbOrTx, deliveryId: string, materials: readonly PreparedMaterial[]): void {
  const work = assistantWorkService.byDeliveryTx(tx, deliveryId)
  if (!work) throw unavailableMaterial()
  verifyMaterialWorkTx(tx, work)
  const delivered = readMaterialPartsTx(tx, work.sessionId, deliveryId)
  const expected = coordinatorMaterialPayload(materials).parts
  if (!isDeepStrictEqual(delivered, expected)) throw unavailableMaterial()
  const sourceRef = work.parentDeliveryId ?? work.sourceId
  const scheduled = personalAssistantService.assertScheduledWorkTx(tx, work)
  const originFiles = scheduled && scheduledUploadsTx(tx, scheduled.plan)
  const directSchedule = scheduled && !work.parentDeliveryId
  const body: CherryMessagePart[] = directSchedule
    ? [{ type: 'text', text: scheduled.plan.instruction }]
    : readMaterialSourcePartsTx(tx, { sessionId: work.ownerSessionId, sourceRef })
  const original = work.parentDeliveryId ? authorizedMaterialWorkTx(tx, work.parentDeliveryId) : work
  if (!original) throw unavailableMaterial()
  const originalBody =
    work.parentDeliveryId && !scheduled
      ? readMaterialSourcePartsTx(tx, { sessionId: original.ownerSessionId, sourceRef: original.sourceId })
      : body
  const selections = new Map(
    (directSchedule ? (originFiles ?? []) : sourceFiles(body)).map(({ id, filePart }) => [id, filePart])
  )
  for (const material of materials) {
    if (material.source.sourceRef !== sourceRef || material.source.sessionId !== work.ownerSessionId)
      throw unavailableMaterial()
    if (!('fileEntryId' in material)) {
      if (!containsExcerpt(body, material.part.text)) throw unavailableMaterial()
      continue
    }
    const { authorizedSource, fileEntryId, selection } = material
    if (!hasMaterialFileRefTx(tx, deliveryId, fileEntryId)) throw unavailableMaterial()
    const selected = selections.get(selection)
    if (!selected) throw unavailableMaterial()
    if (
      work.parentDeliveryId &&
      (readCherryMeta(selected)?.fileEntryId !== fileEntryId || !hasMaterialFileRefTx(tx, sourceRef, fileEntryId))
    )
      throw unavailableMaterial()
    const active = work.parentDeliveryId ? sourceFiles(originalBody).map((item) => item.filePart) : [selected]
    if (authorizedSource.kind === 'upload') {
      const valid = originFiles
        ? originFiles.some(({ filePart, source }) => stillUploaded(tx, source.sourceRef, filePart, fileEntryId))
        : active.some((file) => stillUploaded(tx, original.sourceId, file, fileEntryId))
      if (authorizedSource.fileEntryId !== fileEntryId || !valid) throw unavailableMaterial()
    } else if (
      scheduled ||
      !active.some((file) => workspacePartPath(file) === authorizedSource.originalPath) ||
      readMaterialWorkspaceTx(tx, original.ownerSessionId) !== authorizedSource.workspace ||
      readMaterialFileEntryTx(tx, fileEntryId)?.externalPath !== authorizedSource.canonicalPath
    ) {
      throw unavailableMaterial()
    }
  }
}

function materialReadGrant(sessionId: string, deliveryId: string, requestedPath: string) {
  const db = application.get('DbService').getDb()
  const work = assistantWorkService.byDeliveryTx(db, deliveryId)
  if (!work || work.sessionId !== sessionId) return
  verifyMaterialWorkTx(db, work)
  const files = application.get('FileManager')
  const delivered = readMaterialPartsTx(db, sessionId, deliveryId).find((part): part is FileUIPart => {
    if (part.type !== 'file') return false
    const id = readCherryMeta(part)?.fileEntryId
    if (!id || !hasMaterialFileRefTx(db, deliveryId, id)) return false
    const entry = readMaterialFileEntryTx(db, id)
    if (!entry || files.getPhysicalPath(id) !== requestedPath) return false
    // Rebinding an external entry cannot move the exact path selected for this request.
    return entry.origin !== 'external' || localFilePartPath(part) === requestedPath
  })
  if (!delivered) return
  const fileEntryId = readCherryMeta(delivered)!.fileEntryId!
  // A second hop carries the selected file, never an independent grant to its bytes.
  const original = work.parentDeliveryId ? authorizedMaterialWorkTx(db, work.parentDeliveryId) : work
  if (!original) return
  if (work.parentDeliveryId) {
    const forwarded = readMaterialPartsTx(db, work.ownerSessionId, work.parentDeliveryId)
    if (
      !hasMaterialFileRefTx(db, work.parentDeliveryId, fileEntryId) ||
      !forwarded.some(
        (part) =>
          part.type === 'file' && readCherryMeta(part)?.fileEntryId === fileEntryId && part.url === delivered.url
      )
    )
      return
  }
  const scheduled = personalAssistantService.assertScheduledWorkTx(db, work)
  const source = { sessionId: original.ownerSessionId, sourceRef: original.sourceId }
  return {
    db,
    work: original,
    fileEntryId,
    part: delivered,
    entry: readMaterialFileEntryTx(db, fileEntryId)!,
    source: scheduled
      ? scheduledUploadsTx(db, scheduled.plan)
      : sourceFiles(readMaterialSourcePartsTx(db, source)).map((file) => ({ ...file, source }))
  }
}

async function matchesDirectSource(grant: NonNullable<ReturnType<typeof materialReadGrant>>, requestedPath: string) {
  const workspace = readMaterialWorkspaceTx(grant.db, grant.work.ownerSessionId)
  for (const { filePart } of grant.source) {
    const original = workspacePartPath(filePart)
    if (original && (await canonicalWorkspaceFile(workspace, original).catch(() => undefined)) === requestedPath)
      return { original, workspace }
  }
  return undefined
}

async function readGrantedMaterial(
  sessionId: string,
  deliveryId: string,
  requestedPath: string
): Promise<FileAttachment | undefined> {
  const grant = materialReadGrant(sessionId, deliveryId, requestedPath)
  if (!grant) return
  let result: FileAttachment
  if (grant.entry.origin === 'internal') {
    const hasSource = grant.source.some(({ filePart, source }) =>
      stillUploaded(grant.db, source.sourceRef, filePart, grant.fileEntryId)
    )
    if (!hasSource) return
    result = await readSelectedFile(grant.part, requestedPath)
  } else {
    const matched = await matchesDirectSource(grant, requestedPath)
    if (!matched) return
    const { original, workspace } = matched
    result = await readSelectedFile(grant.part, requestedPath)
    if ((await canonicalWorkspaceFile(workspace, original)) !== requestedPath) return
    const current = materialReadGrant(sessionId, deliveryId, requestedPath)
    return current &&
      readMaterialWorkspaceTx(current.db, current.work.ownerSessionId) === workspace &&
      current.source.some(({ filePart }) => workspacePartPath(filePart) === original)
      ? result
      : undefined
  }
  const current = materialReadGrant(sessionId, deliveryId, requestedPath)
  return current?.source.some(({ filePart, source }) =>
    stillUploaded(current.db, source.sourceRef, filePart, grant.fileEntryId)
  )
    ? result
    : undefined
}

/** Exact-file access, after the calling tool binds `deliveryId` to its live root execution. */
async function readCoordinatorMaterial(
  deliveryId: string,
  sessionId: string,
  requestedPath: string
): Promise<FileAttachment | undefined> {
  try {
    return await readGrantedMaterial(sessionId, deliveryId, requestedPath)
  } catch (error) {
    if (isUnavailableMaterial(error)) return
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return
    throw error
  }
}

async function readReceiptMaterial(
  receiptId: string,
  sessionId: string,
  requestedPath: string
): Promise<FileAttachment | undefined> {
  const db = application.get('DbService').getDb()
  const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, receiptId, db)
  if (receipt?.status !== 'delivering') return
  const files = application.get('FileManager')
  const granted = () =>
    coordinatorResultFilePartsTx(db, receipt.requestId).find((part) => {
      const id = readCherryMeta(part)?.fileEntryId
      return id && hasMaterialFileRefTx(db, receiptId, id) && files.getPhysicalPath(id) === requestedPath
    })
  const part = granted()
  if (!part || !(await isRegularMaterialFile(AbsoluteFilePathSchema.parse(requestedPath)))) return
  const result = await readSelectedFile(part, requestedPath)
  return liveCoordinatorDeliveryId(sessionId) === receiptId && granted() ? result : undefined
}

type LiveMaterialScope = { deliveryId: string; isCurrent: () => boolean }

function liveCoordinatedDelivery(sessionId: string, tx?: DbOrTx) {
  const turn = application.getExisting('AgentSessionRuntimeService')?.getLiveAssistantMessageId?.(sessionId)
  return turn
    ? readCoordinatedMaterialDeliveryTx(tx ?? application.get('DbService').getDb(), sessionId, turn)
    : undefined
}

export function liveCoordinatorDeliveryId(sessionId: string): string | undefined {
  return liveCoordinatedDelivery(sessionId)?.id
}

function matchesLiveScope(scope: LiveMaterialScope | undefined, deliveryId: string): boolean {
  return scope?.deliveryId === deliveryId && scope.isCurrent()
}

/** The native host also binds assistant file tools and document reads to this root call. */
export async function readLiveCoordinatorMaterial(
  sessionId: string,
  requestedPath: string
): Promise<FileAttachment | undefined> {
  const delivery = liveCoordinatedDelivery(sessionId)
  const scope = getLiveCoordinatorToolScope(sessionId)
  if (!delivery || !matchesLiveScope(scope, delivery.id)) return
  const result = delivery.deliveryInReplyTo
    ? await readReceiptMaterial(delivery.id, sessionId, requestedPath)
    : await readCoordinatorMaterial(delivery.id, sessionId, requestedPath)
  return matchesLiveScope(scope, delivery.id) && liveCoordinatorDeliveryId(sessionId) === delivery.id
    ? result
    : undefined
}

async function liveInputRef(
  sessionId: string,
  deliveryId: string,
  part: FileUIPart
): Promise<FileAttachmentRef | undefined> {
  const id = readCherryMeta(part)?.fileEntryId
  const db = application.get('DbService').getDb()
  if (!id || !readMaterialFileEntryTx(db, id)) return
  const requestedPath = application.get('FileManager').getPhysicalPath(id)
  const grant = materialReadGrant(sessionId, deliveryId, requestedPath)
  if (!grant) return
  if (!(await isRegularMaterialFile(requestedPath))) return
  const current = materialReadGrant(sessionId, deliveryId, requestedPath)
  if (!current) return
  const external = current.entry.origin === 'external'
  const valid = external
    ? await matchesDirectSource(current, requestedPath)
    : current.source.some(({ filePart }) => stillUploaded(db, current.work.sourceId, filePart, id))
  return valid
    ? {
        fileEntryId: id,
        handle: createAssistantFileAttachmentHandle(id),
        displayName: part.filename || 'file',
        ...(external && { readCurrent: true })
      }
    : undefined
}

/** An empty list deliberately suppresses the ordinary history fallback for this turn. */
export async function liveCoordinatedAttachments(sessionId: string): Promise<FileAttachmentRef[] | undefined> {
  const delivery = liveCoordinatedDelivery(sessionId)
  if (!delivery) return
  const scope = getLiveCoordinatorToolScope(sessionId)
  if (!matchesLiveScope(scope, delivery.id)) return []
  try {
    const db = application.get('DbService').getDb()
    let candidates: (FileAttachmentRef | undefined)[]
    if (delivery.deliveryInReplyTo) {
      const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, delivery.id, db)
      const parts = receipt?.status === 'delivering' ? coordinatorResultFilePartsTx(db, receipt.requestId) : []
      const files = application.get('FileManager')
      candidates = await Promise.all(
        parts.map(async (part) => {
          const id = readCherryMeta(part)?.fileEntryId
          if (
            !id ||
            !(await isRegularMaterialFile(files.getPhysicalPath(id))) ||
            !hasMaterialFileRefTx(db, delivery.id, id)
          )
            return undefined
          return {
            fileEntryId: id,
            handle: createAssistantFileAttachmentHandle(id),
            displayName: part.filename || 'file'
          }
        })
      )
    } else {
      const files = readMaterialPartsTx(db, sessionId, delivery.id).filter(
        (part): part is FileUIPart => part.type === 'file'
      )
      candidates = await Promise.all(files.map((part) => liveInputRef(sessionId, delivery.id, part)))
    }
    const approved = candidates.filter((ref): ref is FileAttachmentRef => ref !== undefined)
    if (!authorizedMaterialWorkTx(db, delivery.deliveryInReplyTo ?? delivery.id)) return []
    return matchesLiveScope(scope, delivery.id) && liveCoordinatorDeliveryId(sessionId) === delivery.id
      ? [...new Map(approved.map((ref) => [ref.fileEntryId, ref])).values()]
      : []
  } catch (error) {
    if (isUnavailableMaterial(error)) return []
    throw error
  }
}

/** Snapshot only explicitly reported files under the effective execution workspace. */
export async function registerCoordinatorArtifacts(
  context: { sessionId: string; agentId: string },
  { artifacts }: Pick<ReportArtifactsInput, 'artifacts'>,
  signal: AbortSignal,
  scope: LiveMaterialScope | undefined = getLiveCoordinatorToolScope(context.sessionId)
): Promise<string[] | undefined> {
  const database = application.get('DbService')
  const db = database.getDb()
  const request = liveCoordinatedDelivery(context.sessionId, db)
  if (!request || request.deliveryInReplyTo) return
  if (!matchesLiveScope(scope, request.id)) throw unavailableMaterial()
  const work = authorizedMaterialWorkTx(db, request.id)
  if (work?.agentId !== context.agentId) throw unavailableMaterial()
  const workspace = readMaterialWorkspaceTx(db, context.sessionId)
  const selected = new Map(
    artifacts.map(({ path: artifact }) => [path.relative(workspace, path.resolve(workspace, artifact)), artifact])
  )
  const files = application.get('FileManager')
  const prepared: CoordinatorArtifactRegistration[] = []
  const retains: { id: FileEntryId; retention: Disposable }[] = []
  const assertCurrent = (tx: DbOrTx) => {
    signal.throwIfAborted()
    const latest = liveCoordinatedDelivery(context.sessionId, tx)
    if (
      !matchesLiveScope(scope, request.id) ||
      latest?.id !== request.id ||
      latest.deliveryTurnRef !== request.deliveryTurnRef ||
      readMaterialWorkspaceTx(tx, context.sessionId) !== workspace
    )
      throw unavailableMaterial()
    verifyMaterialWorkTx(tx, work)
    return latest
  }
  try {
    for (const [relative, artifact] of selected) {
      assertCurrent(db)
      if (!relative || isOutsidePath(relative)) throw unavailableMaterial()
      const source = await resolveWorkspaceFile(workspace, artifact)
      assertCurrent(db)
      const ext = path.extname(source.filename)
      const file = await files.createInternalEntry({
        source: 'bytes',
        data: Buffer.from(source.data, 'base64'),
        name: path.basename(source.filename, ext),
        ext: ext ? ext.slice(1) : null,
        cleanupPolicy: 'delete_when_unreferenced'
      })
      retains.push({ id: file.id, retention: files.retainTemporaryEntry(file.id) })
      assertCurrent(db)
      prepared.push({ path: relative, fileEntryId: file.id, mediaType: source.media_type, url: files.getUrl(file.id) })
    }
    return database.withWriteTx((tx) => {
      recordCoordinatorArtifactsTx(tx, assertCurrent(tx), prepared)
      return prepared.map(({ fileEntryId }) => fileEntryId)
    })
  } catch (error) {
    for (const { id } of retains) {
      await files.deleteUnreferencedInternalEntry(id).catch((cleanupError: unknown) => {
        logger.warn('Could not discard an uncommitted work artifact', { error: cleanupError })
      })
    }
    throw error
  } finally {
    for (const { retention } of retains) retention.dispose()
  }
}
