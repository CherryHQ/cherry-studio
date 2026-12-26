import path from 'node:path'
import { addAbortSignal } from 'node:stream'
import { buffer as readStreamToBuffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import type { CoordinatorArtifactRegistration } from '@data/db/schemas/agentSessionMessage'
import type { AssistantWorkRow } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import {
  authorizedMaterialWorkTx,
  coordinatorResultFilePartsTx,
  coordinatorUploadRefsTx,
  hasMaterialFileRefTx,
  historicalMaterialWorksTx,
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
  verifyMaterialWorkTx,
  workspaceFileUrl
} from '@data/services/assistantMaterials'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import { assertCoordinatorTurn, readScheduledCoordinateTx, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import { resolveWorkspaceFile } from '@main/ai/channels'
import { getLiveCoordinatorToolScope } from '@main/ai/runtime/piDurable/durableCoordinatorToolScope'
import type { Disposable } from '@main/core/lifecycle'
import {
  openPersonalAssistantWorkspaceFile,
  personalAssistantWorkspaceFilePath,
  resolveWorkspaceFileProjectTx
} from '@main/services/file'
import { type FileAttachment, MAX_FILE_SIZE_BYTES } from '@main/utils/downloadAsBase64'
import { isOutsidePath, lstat, openReadableFileSnapshot, type ReadableFileSnapshot, realpath } from '@main/utils/file'
import type { DeliveryPayload } from '@shared/ai/agentSessionDelivery'
import type { ReportArtifactsInput } from '@shared/ai/builtinTools'
import { DataApiError, type ErrorCode } from '@shared/data/api/errors'
import type { PaPlanSource } from '@shared/data/api/schemas/paSchedules'
import type { FileEntryId } from '@shared/data/types/file'
import type { CherryMessagePart, FileUIPart, TextUIPart } from '@shared/data/types/message'
import { readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema, type AbsoluteFilePath } from '@shared/types/file'

import {
  collectAssistantFileAttachments,
  coordinatorFileReferences,
  coordinatorSourceFiles as sourceFiles,
  createAssistantFileAttachmentHandle,
  formatCoordinatorAttachments,
  isAssistantFileAttachmentHandle,
  type SourceFile
} from './assistantFileAttachments'
import type { FileAttachmentRef } from './attachmentTypes'

const logger = loggerService.withContext('CoordinatorMaterials')

type MaterialSelection = { attachments?: readonly string[] } & (
  | { message: string }
  | { message?: string; acceptance: string }
)

export class InvalidWorkMaterialError extends DataApiError<ErrorCode.NOT_FOUND> {
  constructor() {
    const error = unavailableMaterial()
    super(error.code, error.message, error.status, error.details)
  }
}

type PreparedSource =
  | ReturnType<typeof pickedWorkspaceSourceTx>
  | { kind: 'upload'; fileEntryId: string }
  | { kind: 'workspace'; originalPath: AbsoluteFilePath; canonicalPath: AbsoluteFilePath; workspace: AbsoluteFilePath }

interface PreparedFile {
  part: FileUIPart
  selection: string
  authorizedSource: PreparedSource
  fileEntryId: string
}

export interface PreparedMaterials {
  source: MaterialSourceIdentity
  selection: MaterialSelection
  instructions: string[]
  files: PreparedFile[]
}

export function coordinatorAttachmentLabels(body: readonly CherryMessagePart[] = []): string[] {
  return formatCoordinatorAttachments(sourceFiles(body))
}

function deliveryInstructions(
  body: readonly CherryMessagePart[],
  input: MaterialSelection,
  scheduled: boolean
): string[] {
  if (!('acceptance' in input)) return [input.message]

  const text = body.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
  // The delivery writer trims each part. Keep the original whitespace inside the request boundaries.
  const request = scheduled
    ? `Scheduled instruction:\n${text}\nEnd of scheduled instruction.`
    : `User request:\n${text}\nEnd of user request.`
  return [
    ...(text ? [request] : []),
    ...(input.message ? [`Coordinator assignment:\n${input.message}`] : []),
    `Acceptance criteria:\n${input.acceptance}`
  ]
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

async function withSelectedSnapshot<T>(
  requestedPath: string,
  picked: ReturnType<typeof pickedWorkspaceSourceTx> | undefined,
  consume: (snapshot: ReadableFileSnapshot) => Promise<T>
): Promise<T> {
  const live = picked && (await openPersonalAssistantWorkspaceFile(picked.workspacePath, picked.grant))
  const snapshot = live?.opened ?? (await openReadableFileSnapshot(AbsoluteFilePathSchema.parse(requestedPath)))
  try {
    const result = await consume(snapshot)
    live?.assertCurrent()
    return result
  } finally {
    await snapshot.close()
  }
}

async function readSelectedFile(
  part: FileUIPart,
  requestedPath: string,
  snapshot: ReadableFileSnapshot
): Promise<FileAttachment> {
  if (snapshot.size > MAX_FILE_SIZE_BYTES) throw unavailableMaterial()
  const bytes = await readStreamToBuffer(snapshot.createReadStream())
  if (bytes.length !== snapshot.size) throw unavailableMaterial()
  return {
    filename: part.filename || path.basename(requestedPath),
    data: bytes.toString('base64'),
    media_type: part.mediaType,
    size: bytes.length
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
): Promise<PreparedFile> {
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
      if (grant.picked) {
        authorizedSource = grant.picked
      } else if (grant.entry.origin === 'external') {
        const match = await matchesDirectSource(grant, filename)
        if (!match) throw unavailableMaterial()
        authorizedSource = {
          kind: 'workspace',
          workspace: match.workspace,
          originalPath: match.original,
          canonicalPath: filename
        }
      } else {
        authorizedSource = { kind: 'upload', fileEntryId: upload }
      }
    } else {
      if (!stillUploaded(tx, source.sourceRef, part, upload)) throw unavailableMaterial()
      authorizedSource = { kind: 'upload', fileEntryId: upload }
    }
    fileEntryId = upload
  } else {
    const originalPath = workspacePartPath(part)
    if (originalPath) {
      const workspace = readMaterialWorkspaceTx(tx, source.sessionId)
      const canonicalPath = await canonicalWorkspaceFile(workspace, originalPath)
      authorizedSource = { kind: 'workspace', originalPath, canonicalPath, workspace }
    } else {
      authorizedSource = pickedWorkspaceSourceTx(tx, source, part)
    }
    const entry = await files.ensureExternalEntry({
      externalPath: authorizedSource.canonicalPath,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    fileEntryId = entry.id
  }

  const file = await files.getById(fileEntryId)
  const metadata = await files.getMetadata(fileEntryId)
  if (metadata.kind !== 'file') throw unavailableMaterial()
  return {
    selection,
    authorizedSource,
    fileEntryId,
    part: withCherryMeta(
      {
        type: 'file',
        url:
          authorizedSource.kind === 'picked' ? workspaceFileUrl(authorizedSource.grant.id) : files.getUrl(fileEntryId),
        filename: file.ext ? `${file.name}.${file.ext}` : file.name,
        mediaType: metadata.mime
      },
      { fileEntryId }
    )
  }
}

function selectFiles<T extends SourceFile>(sources: readonly T[], attachments?: readonly string[]) {
  const available = new Map(sources.map((source) => [source.id, source]))
  return [...new Set(attachments)].map((id) => {
    const source = available.get(id)
    if (!source) throw new InvalidWorkMaterialError()
    return source
  })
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
  const selected = selectFiles(files, input.attachments)
  const multiple = files.length > 1 || files.some(({ id }) => id !== 'f1')
  return {
    instructions: deliveryInstructions(body, input, !!origin.scheduledRun),
    attachments: selected.map(({ id, filePart }) => ({
      name: filePart.filename ?? 'file',
      ...(multiple && { position: Number(id.slice(1)) })
    })),
    materialIdentity: selected.map(({ filePart }) => [
      filePart.filename,
      readCherryMeta(filePart)?.fileEntryId ?? workspacePartPath(filePart) ?? filePart.url
    ])
  }
}

function trustedWorkspaceFileTx(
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
  const { workspacePath, revision } = resolveWorkspaceFileProjectTx(tx, workspaceId)
  return { grant, workspacePath, revision }
}

function pickedWorkspaceSourceTx(tx: DbOrTx, source: MaterialSourceIdentity, part: FileUIPart) {
  const { sessionId, sourceRef } = source
  const project = assistantPublicationService.inputProjectTx(tx, sessionId, sourceRef)
  if (!project) throw unavailableMaterial()
  const { grant, workspacePath, revision } = trustedWorkspaceFileTx(tx, sessionId, sourceRef, part, project.workspaceId)
  if (revision !== project.revision) throw unavailableMaterial()
  const canonicalPath = personalAssistantWorkspaceFilePath(workspacePath, grant)
  return { kind: 'picked' as const, grant, workspacePath, workspaceId: project.workspaceId, canonicalPath }
}

// A forwarded picker URL still names the original input, never an independent grant to an external entry.
function deliveredPickerSourceTx(
  tx: DbOrTx,
  original: AssistantWorkRow,
  active: FileUIPart[],
  delivered: FileUIPart,
  fileEntryId: string
) {
  const part = active.find((file) => file.url === delivered.url)
  if (!part) throw unavailableMaterial()
  const picked = pickedWorkspaceSourceTx(tx, { sessionId: original.ownerSessionId, sourceRef: original.sourceId }, part)
  const entry = readMaterialFileEntryTx(tx, fileEntryId)
  if (
    original.workspaceId !== picked.workspaceId ||
    entry?.origin !== 'external' ||
    entry.externalPath !== picked.canonicalPath
  )
    throw unavailableMaterial()
  return picked
}

function selectedPlanFileTx(tx: DbOrTx, sessionId: string, sourceRef: string, ref: string) {
  const body = readMaterialSourcePartsTx(tx, { sessionId, sourceRef })
  return selectFiles(sourceFiles(body), [ref])[0].filePart
}

export function readPaWorkspaceFileTx(tx: DbOrTx, source: PaPlanSource, workspaceId?: string) {
  const { sessionId, sourceRef, ref, workspaceFileId } = source
  const filePart = selectedPlanFileTx(tx, sessionId, sourceRef, ref)
  const match = trustedWorkspaceFileTx(tx, sessionId, sourceRef, filePart, workspaceId)
  if (workspaceFileId !== match.grant.id) throw unavailableMaterial()
  return { grant: match.grant, workspacePath: match.workspacePath }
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
  const { grant } = trustedWorkspaceFileTx(tx, sessionId, sourceRef, filePart, workspaceId)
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
  return formatCoordinatorAttachments(scheduledUploadsTx(tx, plan))
}

/** Preserve source-local positions for persisted plans, approval identities and dispatch retries. */
export function resolveMaterialSelections(origin: TrustedTurn, attachments?: readonly string[]) {
  if (!attachments?.length) return attachments
  const { files } = dispatchMaterialsTx(application.get('DbService').getDb(), origin)
  const choices = new Map<string, string>()
  for (const { source, ref } of coordinatorFileReferences(files)) {
    choices.set(source.ref, source.ref)
    choices.set(ref, source.ref)
  }
  return attachments.map((ref) => {
    const id = choices.get(ref)
    if (!id) throw new InvalidWorkMaterialError()
    return id
  })
}

export async function prepareMaterials(origin: TrustedTurn, selection: MaterialSelection): Promise<PreparedMaterials> {
  assertCoordinatorTurn(origin)
  const db = application.get('DbService').getDb()
  const { source, body, files: available } = dispatchMaterialsTx(db, origin)
  const instructions = deliveryInstructions(body, selection, !!origin.scheduledRun)
  const files = await Promise.all(
    selectFiles(available, selection.attachments).map(({ id, filePart, source }) =>
      prepareFile(db, source, id, filePart)
    )
  )
  assertCoordinatorTurn(origin)
  return { source, selection, instructions, files }
}

export function coordinatorMaterialPayload({ instructions, files }: PreparedMaterials): DeliveryPayload {
  return {
    parts: [...instructions.map((text): TextUIPart => ({ type: 'text', text })), ...files.map(({ part }) => part)]
  }
}

/** The delivery writer creates refs from the clean parts. Confirm them and the source in the same transaction. */
export function bindMaterialsTx(tx: DbOrTx, deliveryId: string, materials: PreparedMaterials): void {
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
  if (
    materials.source.sourceRef !== sourceRef ||
    materials.source.sessionId !== work.ownerSessionId ||
    !isDeepStrictEqual(materials.instructions, deliveryInstructions(body, materials.selection, !!directSchedule))
  )
    throw unavailableMaterial()
  const original = work.parentDeliveryId ? authorizedMaterialWorkTx(tx, work.parentDeliveryId) : work
  if (!original) throw unavailableMaterial()
  const selections = new Map(
    (directSchedule ? (originFiles ?? []) : sourceFiles(body)).map(({ id, filePart }) => [id, filePart])
  )
  for (const material of materials.files) {
    const { authorizedSource, fileEntryId, selection } = material
    if (!hasMaterialFileRefTx(tx, deliveryId, fileEntryId)) throw unavailableMaterial()
    const selected = selections.get(selection)
    if (!selected) throw unavailableMaterial()
    if (
      work.parentDeliveryId &&
      (readCherryMeta(selected)?.fileEntryId !== fileEntryId || !hasMaterialFileRefTx(tx, sourceRef, fileEntryId))
    )
      throw unavailableMaterial()
    if (authorizedSource.kind === 'upload') {
      const valid = originFiles
        ? originFiles.some(({ filePart, source }) => stillUploaded(tx, source.sourceRef, filePart, fileEntryId))
        : stillUploaded(tx, sourceRef, selected, fileEntryId)
      if (authorizedSource.fileEntryId !== fileEntryId || !valid) throw unavailableMaterial()
      continue
    }
    if (scheduled) throw unavailableMaterial()
    const active = work.parentDeliveryId
      ? sourceFiles(
          readMaterialSourcePartsTx(tx, { sessionId: original.ownerSessionId, sourceRef: original.sourceId })
        ).map(({ filePart }) => filePart)
      : [selected]
    if (authorizedSource.kind === 'picked') {
      if (
        (work.parentDeliveryId && selected.url !== material.part.url) ||
        !isDeepStrictEqual(deliveredPickerSourceTx(tx, original, active, material.part, fileEntryId), authorizedSource)
      )
        throw unavailableMaterial()
    } else if (
      !active.some((file) => workspacePartPath(file) === authorizedSource.originalPath) ||
      readMaterialWorkspaceTx(tx, original.ownerSessionId) !== authorizedSource.workspace ||
      readMaterialFileEntryTx(tx, fileEntryId)?.externalPath !== authorizedSource.canonicalPath
    ) {
      throw unavailableMaterial()
    }
  }
}

type MaterialAccess = 'read' | 'save'

function materialReadGrant(
  sessionId: string,
  deliveryId: string,
  requestedPath: string,
  access: MaterialAccess = 'read'
) {
  const db = application.get('DbService').getDb()
  const work = assistantWorkService.byDeliveryTx(db, deliveryId)
  if (!work || work.sessionId !== sessionId) return
  verifyMaterialWorkTx(db, work)
  return materialReadGrantForWork(db, work, requestedPath, access)
}

function materialReadGrantForWork(db: DbOrTx, work: AssistantWorkRow, requestedPath: string, access: MaterialAccess) {
  const { sessionId, deliveryId } = work
  const files = application.get('FileManager')
  const delivered = readMaterialPartsTx(db, sessionId, deliveryId).find((part): part is FileUIPart => {
    if (part.type !== 'file') return false
    const id = readCherryMeta(part)?.fileEntryId
    if (!id || !hasMaterialFileRefTx(db, deliveryId, id)) return false
    return !!readMaterialFileEntryTx(db, id) && files.getPhysicalPath(id) === requestedPath
  })
  if (!delivered) return
  const fileEntryId = readCherryMeta(delivered)!.fileEntryId!
  const original = work.parentDeliveryId ? authorizedMaterialWorkTx(db, work.parentDeliveryId) : work
  if (!original) return
  const scheduled = personalAssistantService.assertScheduledWorkTx(db, work)
  const entry = readMaterialFileEntryTx(db, fileEntryId)!
  const grant = { db, work: original, deliveryId, requestedPath, fileEntryId, part: delivered, entry }
  // Only a managed upload handed to this message can be read independently of upstream attachment refs.
  if (entry.origin === 'internal' && !scheduled && access === 'read') {
    return { ...grant, source: [], picked: undefined }
  }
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
  const source = { sessionId: original.ownerSessionId, sourceRef: original.sourceId }
  const filesInSource = scheduled
    ? scheduledUploadsTx(db, scheduled.plan)
    : sourceFiles(readMaterialSourcePartsTx(db, source)).map((file) => ({ ...file, source }))
  if (
    entry.origin === 'internal' &&
    !filesInSource.some(({ filePart, source }) => stillUploaded(db, source.sourceRef, filePart, fileEntryId))
  )
    return
  // External entries must match either the delivered local path or the original picker's private URL.
  let picked: ReturnType<typeof pickedWorkspaceSourceTx> | undefined
  if (entry.origin === 'external' && localFilePartPath(delivered) !== requestedPath) {
    if (scheduled) throw unavailableMaterial()
    picked = deliveredPickerSourceTx(
      db,
      original,
      filesInSource.map(({ filePart }) => filePart),
      delivered,
      fileEntryId
    )
  }
  return { ...grant, source: filesInSource, picked }
}

interface LiveAttachmentLookup {
  reference: string
  /** A read hint requires one matching file in the current input. Saving may resolve historical uploads. */
  allowDisplayName?: 'hint' | 'resolve'
  access: MaterialAccess
}

function isExactRead(lookup: LiveAttachmentLookup) {
  return lookup.access === 'read' && !lookup.allowDisplayName && isAssistantFileAttachmentHandle(lookup.reference)
}

function matchesAttachmentPart(
  part: FileUIPart,
  lookup?: Pick<LiveAttachmentLookup, 'reference' | 'allowDisplayName'>
): boolean {
  if (!lookup) return true
  const id = readCherryMeta(part)?.fileEntryId
  return Boolean(
    id &&
    (createAssistantFileAttachmentHandle(id) === lookup.reference ||
      (lookup.allowDisplayName && (part.filename || 'file') === lookup.reference))
  )
}

function historicalMaterialReadGrants(
  sessionId: string,
  deliveryId: string,
  requestedPath?: string,
  lookup?: LiveAttachmentLookup
) {
  const db = application.get('DbService').getDb()
  const works = historicalMaterialWorksTx(db, sessionId, deliveryId, { exactRead: !!lookup && isExactRead(lookup) })
  if (!works.length) return []
  const seen = new Set(
    readMaterialPartsTx(db, sessionId, deliveryId).flatMap((part) =>
      part.type === 'file' ? [readCherryMeta(part)?.fileEntryId] : []
    )
  )
  const grants: NonNullable<ReturnType<typeof materialReadGrant>>[] = []
  const files = application.get('FileManager')
  for (const work of works) {
    for (const part of readMaterialPartsTx(db, sessionId, work.deliveryId)) {
      if (part.type !== 'file') continue
      const id = readCherryMeta(part)?.fileEntryId
      if (!id || seen.has(id)) continue
      // A newer explicit selection owns this ID even when its grant has since been revoked.
      seen.add(id)
      if (!matchesAttachmentPart(part, lookup) || readMaterialFileEntryTx(db, id)?.origin !== 'internal') continue
      const physicalPath = files.getPhysicalPath(id)
      if (requestedPath && physicalPath !== requestedPath) continue
      try {
        const grant = materialReadGrantForWork(db, work, physicalPath, lookup?.access ?? 'read')
        if (grant?.fileEntryId === id) grants.push(grant)
      } catch (error) {
        if (!isUnavailableMaterial(error)) throw error
      }
    }
  }
  return grants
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

async function readGrantedMaterial<T>(
  readGrant: () => ReturnType<typeof materialReadGrant>,
  requestedPath: string,
  consume: (part: FileUIPart, path: string, snapshot: ReadableFileSnapshot) => Promise<T>
): Promise<T | undefined> {
  const grant = readGrant()
  if (!grant) return
  const direct = grant.entry.origin === 'external' && !grant.picked
  const matched = direct ? await matchesDirectSource(grant, requestedPath) : undefined
  if (direct && !matched) return

  const result = await withSelectedSnapshot(requestedPath, grant.picked, (snapshot) =>
    consume(grant.part, requestedPath, snapshot)
  )
  if (matched && (await canonicalWorkspaceFile(matched.workspace, matched.original)) !== requestedPath) return
  const current = readGrant()
  if (current?.deliveryId !== grant.deliveryId || current.fileEntryId !== grant.fileEntryId) return
  if (grant.picked) return isDeepStrictEqual(current.picked, grant.picked) ? result : undefined
  if (matched) {
    return readMaterialWorkspaceTx(current.db, current.work.ownerSessionId) === matched.workspace &&
      current.source.some(({ filePart }) => workspacePartPath(filePart) === matched.original)
      ? result
      : undefined
  }
  return result
}

/** Exact-file access, after the calling tool binds `deliveryId` to its live root execution. */
async function readCoordinatorMaterial(
  deliveryId: string,
  sessionId: string,
  requestedPath: string,
  handle?: string
): Promise<FileAttachment | undefined> {
  try {
    return await readGrantedMaterial(
      () =>
        materialReadGrant(sessionId, deliveryId, requestedPath) ??
        historicalMaterialReadGrants(
          sessionId,
          deliveryId,
          requestedPath,
          handle ? { reference: handle, access: 'read' } : undefined
        )[0],
      requestedPath,
      readSelectedFile
    )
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
  const result = await withSelectedSnapshot(requestedPath, undefined, (snapshot) =>
    readSelectedFile(part, requestedPath, snapshot)
  )
  return liveCoordinatorDeliveryId(sessionId) === receiptId && granted() ? result : undefined
}

type LiveMaterialScope = { deliveryId?: string; isCurrent: () => boolean }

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

interface LiveAttachment extends FileAttachmentRef {
  upload?: {
    assertCurrent(): Promise<void>
    readDocument(): Promise<FileAttachment>
  }
}

/** The native host also binds assistant file tools and document reads to this root call. */
export async function readLiveCoordinatorMaterial(
  sessionId: string,
  requestedPath: string,
  handle?: string
): Promise<FileAttachment | undefined> {
  const delivery = liveCoordinatedDelivery(sessionId)
  const scope = getLiveCoordinatorToolScope(sessionId)
  if (!delivery || !matchesLiveScope(scope, delivery.id)) return
  const result = delivery.deliveryInReplyTo
    ? await readReceiptMaterial(delivery.id, sessionId, requestedPath)
    : await readCoordinatorMaterial(delivery.id, sessionId, requestedPath, handle)
  return matchesLiveScope(scope, delivery.id) && liveCoordinatorDeliveryId(sessionId) === delivery.id
    ? result
    : undefined
}

/** Feed live external bytes to existing entry-based tools without reopening the source path. */
export async function withLiveCoordinatorAttachmentSnapshot<T>(
  sessionId: string,
  attachment: FileAttachmentRef,
  signal: AbortSignal,
  consumeSnapshot: (snapshot: FileAttachmentRef) => Promise<T>
): Promise<T> {
  const files = application.get('FileManager')
  const delivery = liveCoordinatedDelivery(sessionId)
  const scope = getLiveCoordinatorToolScope(sessionId)
  if (!delivery || delivery.deliveryInReplyTo || !matchesLiveScope(scope, delivery.id)) throw unavailableMaterial()
  const sourcePath = files.getPhysicalPath(attachment.fileEntryId)
  const readGrant = () => {
    if (!matchesLiveScope(scope, delivery.id) || liveCoordinatorDeliveryId(sessionId) !== delivery.id) return
    const grant = materialReadGrant(sessionId, delivery.id, sourcePath)
    return grant?.fileEntryId === attachment.fileEntryId && grant.entry.origin === 'external' ? grant : undefined
  }
  const entry = readGrant()?.entry
  if (!entry) throw unavailableMaterial()
  signal.throwIfAborted()
  const snapshot = await files.createInternalEntry({
    source: 'bytes',
    data: new Uint8Array(0),
    name: entry.name,
    ext: entry.ext,
    cleanupPolicy: 'delete_when_unreferenced'
  })
  let retention: Disposable | undefined
  try {
    retention = files.retainTemporaryEntry(snapshot.id)
    const copied = await readGrantedMaterial(readGrant, sourcePath, async (_part, _path, source) => {
      signal.throwIfAborted()
      const output = await files.createWriteStream(snapshot.id)
      // Abort the source only. Let the file manager settle an atomic commit already in progress.
      await pipeline(addAbortSignal(signal, source.createReadStream()), output)
      const stored = await files.getById(snapshot.id)
      return stored.origin === 'internal' && stored.size === source.size
    })
    if (!copied) throw unavailableMaterial()
    signal.throwIfAborted()
    return await consumeSnapshot({ ...attachment, fileEntryId: snapshot.id })
  } finally {
    try {
      await files.deleteUnreferencedInternalEntry(snapshot.id)
    } catch (error) {
      logger.warn('Could not discard a temporary work material', { error })
    } finally {
      retention?.dispose()
    }
  }
}

async function liveInputRef(
  sessionId: string,
  deliveryId: string,
  part: FileUIPart,
  access: MaterialAccess
): Promise<FileAttachmentRef | undefined> {
  try {
    const id = readCherryMeta(part)?.fileEntryId
    const db = application.get('DbService').getDb()
    if (!id || !readMaterialFileEntryTx(db, id)) return
    const requestedPath = application.get('FileManager').getPhysicalPath(id)
    const grant = materialReadGrant(sessionId, deliveryId, requestedPath, access)
    if (grant?.fileEntryId !== id) return
    if (!(await isRegularMaterialFile(requestedPath))) return
    const current = materialReadGrant(sessionId, deliveryId, requestedPath, access)
    if (current?.fileEntryId !== id) return
    const external = current.entry.origin === 'external'
    if (external && !current.picked && !(await matchesDirectSource(current, requestedPath))) return
    return {
      fileEntryId: id,
      handle: createAssistantFileAttachmentHandle(id),
      displayName: part.filename || 'file',
      ...(external && { readCurrent: true })
    }
  } catch (error) {
    if (isUnavailableMaterial(error)) return
    throw error
  }
}

function historicalUploadSource(
  tx: DbOrTx,
  sessionId: string,
  inputRefs: readonly string[],
  handle: string,
  sourceId?: string
) {
  const binding = personalAssistantService.getCoordinatorBindingTx(tx, sessionId)
  if (!binding) return undefined
  const admitted = (id: string) =>
    binding.workspaceId
      ? personalAssistantService.isProjectUserInputTx(tx, binding, id)
      : personalAssistantService.isCoordinatorUserInput(sessionId, id, tx)
  if (!inputRefs.every(admitted)) return undefined
  return coordinatorUploadRefsTx(tx, sessionId, inputRefs, sourceId).find(
    ({ id, fileEntryId }) => fileEntryId && createAssistantFileAttachmentHandle(fileEntryId) === handle && admitted(id)
  )?.id
}

/** An empty list deliberately suppresses the ordinary history fallback for this turn. */
export async function liveCoordinatedAttachments(
  sessionId: string,
  lookup?: LiveAttachmentLookup
): Promise<LiveAttachment[] | undefined> {
  const scope = getLiveCoordinatorToolScope(sessionId)
  const hint = lookup?.allowDisplayName === 'hint'
  if (scope?.inputRefs) {
    const tx = application.get('DbService').getDb()
    const files = application.get('FileManager')
    const matches: LiveAttachment[] = []
    const { inputRefs } = scope
    const exactRead = lookup && isExactRead(lookup)
    const input = (sourceRef: string) => ({ sourceRef, parts: readMaterialSourcePartsTx(tx, { sessionId, sourceRef }) })
    const sources = inputRefs.map(input)
    // Current selections shadow history even after token removal or revocation.
    if (
      exactRead &&
      !sources.some(({ parts }) => parts.some((part) => part.type === 'file' && matchesAttachmentPart(part, lookup)))
    ) {
      const source = historicalUploadSource(tx, sessionId, inputRefs, lookup.reference)
      if (source) sources.push(input(source))
    }
    for (const { sourceRef, parts } of sources) {
      const candidates = sourceFiles(parts).filter(({ filePart }) => matchesAttachmentPart(filePart, lookup))
      if (!candidates.length) continue
      if (hint && (matches.length || candidates.length > 1)) return []
      const part = candidates[0].filePart
      const id = readCherryMeta(part)?.fileEntryId
      // A revoked namesake must not redirect a hint to a different input.
      if (!id || !stillUploaded(tx, sourceRef, part, id)) {
        if (hint) return []
        continue
      }
      const filename = files.getPhysicalPath(id)
      const handle = createAssistantFileAttachmentHandle(id)
      const assertCurrent = async () => {
        if (!(await isRegularMaterialFile(filename)) || !scope.isCurrent() || !stillUploaded(tx, sourceRef, part, id))
          throw unavailableMaterial()
        if (!inputRefs.includes(sourceRef) && !historicalUploadSource(tx, sessionId, inputRefs, handle, sourceRef))
          throw unavailableMaterial()
        if (
          !collectAssistantFileAttachments([{ id: sourceRef, role: 'user', parts: input(sourceRef).parts }]).some(
            (ref) => ref.fileEntryId === id
          )
        )
          throw unavailableMaterial()
      }
      await assertCurrent()
      matches.push({
        fileEntryId: id,
        handle,
        displayName: part.filename || 'file',
        ...(exactRead && {
          upload: {
            assertCurrent,
            async readDocument() {
              const result = await withSelectedSnapshot(filename, undefined, (snapshot) =>
                readSelectedFile(part, filename, snapshot)
              )
              await assertCurrent()
              return result
            }
          }
        })
      })
      if (!hint) break
    }
    return matches
  }
  const delivery = liveCoordinatedDelivery(sessionId)
  if (!delivery) return
  if (!matchesLiveScope(scope, delivery.id)) return []
  try {
    const db = application.get('DbService').getDb()
    if (!authorizedMaterialWorkTx(db, delivery.deliveryInReplyTo ?? delivery.id)) return []
    let candidates: (FileAttachmentRef | undefined)[]
    if (delivery.deliveryInReplyTo) {
      const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, delivery.id, db)
      const parts = receipt?.status === 'delivering' ? coordinatorResultFilePartsTx(db, receipt.requestId) : []
      const files = application.get('FileManager')
      candidates = await Promise.all(
        parts
          .filter((part) => matchesAttachmentPart(part, lookup))
          .map(async (part) => {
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
      // A handle in this delivery takes precedence over history, including when it is no longer valid.
      const exact = lookup ? files.filter((part) => matchesAttachmentPart(part, { reference: lookup.reference })) : []
      const selected = exact.length ? exact : files.filter((part) => matchesAttachmentPart(part, lookup))
      const history =
        exact.length || hint ? [] : historicalMaterialReadGrants(sessionId, delivery.id, undefined, lookup)
      const [current, available] = await Promise.all([
        Promise.all(selected.map((part) => liveInputRef(sessionId, delivery.id, part, lookup?.access ?? 'read'))),
        Promise.all(
          history.map(async (grant) =>
            (await isRegularMaterialFile(AbsoluteFilePathSchema.parse(grant.requestedPath))) ? grant : undefined
          )
        )
      ])
      const latest = new Map(
        available.some(Boolean)
          ? historicalMaterialReadGrants(sessionId, delivery.id, undefined, lookup).map((grant) => [
              grant.fileEntryId,
              grant.deliveryId
            ])
          : []
      )
      candidates = [
        ...current,
        ...available.flatMap((grant): FileAttachmentRef[] =>
          grant && latest.get(grant.fileEntryId) === grant.deliveryId
            ? [
                {
                  fileEntryId: grant.fileEntryId,
                  handle: createAssistantFileAttachmentHandle(grant.fileEntryId),
                  displayName: grant.part.filename || 'file'
                }
              ]
            : []
        )
      ]
    }
    if (hint && candidates.length !== 1) return []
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
  const db = application.get('DbService').getDb()
  const request = liveCoordinatedDelivery(context.sessionId, db)
  if (!request || request.deliveryInReplyTo) return
  if (!matchesLiveScope(scope, request.id)) throw unavailableMaterial()
  const work = authorizedMaterialWorkTx(db, request.id)
  if (work?.agentId !== context.agentId) throw unavailableMaterial()
  const assertCurrent = (tx: DbOrTx) => {
    const latest = liveCoordinatedDelivery(context.sessionId, tx)
    if (
      !matchesLiveScope(scope, request.id) ||
      latest?.id !== request.id ||
      latest.deliveryTurnRef !== request.deliveryTurnRef
    )
      throw unavailableMaterial()
    verifyMaterialWorkTx(tx, work)
    return latest
  }
  return withCoordinatorArtifactSnapshots(
    context.sessionId,
    artifacts,
    signal,
    assertCurrent,
    (tx, prepared, latest) => {
      recordCoordinatorArtifactsTx(tx, latest, prepared)
      return prepared.map(({ fileEntryId }) => fileEntryId)
    }
  )
}

/** Keep temporary snapshots alive through the transaction that binds them to the authorized message. */
export async function withCoordinatorArtifactSnapshots<Authorization, T>(
  sessionId: string,
  artifacts: ReportArtifactsInput['artifacts'],
  signal: AbortSignal,
  assertCurrent: (tx: DbOrTx) => Authorization,
  commit: (tx: DbOrTx, prepared: CoordinatorArtifactRegistration[], authority: Authorization) => T
): Promise<T> {
  const database = application.get('DbService')
  const db = database.getDb()
  signal.throwIfAborted()
  if (!artifacts.length) return database.withWriteTx((tx) => commit(tx, [], assertCurrent(tx)))
  const workspace = readMaterialWorkspaceTx(db, sessionId)
  const check = (tx: DbOrTx) => {
    signal.throwIfAborted()
    if (readMaterialWorkspaceTx(tx, sessionId) !== workspace) throw unavailableMaterial()
    return assertCurrent(tx)
  }
  const selected = new Map(
    artifacts.map(({ path: artifact }) => [path.relative(workspace, path.resolve(workspace, artifact)), artifact])
  )
  const files = application.get('FileManager')
  const prepared: CoordinatorArtifactRegistration[] = []
  const retains: { id: FileEntryId; retention: Disposable }[] = []
  try {
    for (const [relative, artifact] of selected) {
      check(db)
      if (!relative || isOutsidePath(relative)) throw unavailableMaterial()
      const source = await resolveWorkspaceFile(workspace, artifact)
      check(db)
      const ext = path.extname(source.filename)
      const file = await files.createInternalEntry({
        source: 'bytes',
        data: Buffer.from(source.data, 'base64'),
        name: path.basename(source.filename, ext),
        ext: ext ? ext.slice(1) : null,
        cleanupPolicy: 'delete_when_unreferenced'
      })
      retains.push({ id: file.id, retention: files.retainTemporaryEntry(file.id) })
      check(db)
      prepared.push({ path: relative, fileEntryId: file.id, mediaType: source.media_type, url: files.getUrl(file.id) })
    }
    return database.withWriteTx((tx) => commit(tx, prepared, check(tx)))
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
