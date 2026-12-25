import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

import { dialog, type WebContents } from 'electron'
import mime from 'mime'

import { application } from '@application'
import type { AssistantWorkspaceFile } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { workspaceFileUrl } from '@data/services/assistantMaterials'
import { readProjectTx } from '@data/services/assistantProjects'
import { isOutsidePath, openReadableFileSnapshot } from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { FileUIPart } from '@shared/data/types/message'
import { withCherryMeta } from '@shared/data/types/uiParts'
import type { InputFor, WindowId } from '@shared/ipc/types'
import { AbsoluteFilePathSchema, type AbsoluteFilePath } from '@shared/types/file'

import { requirePersonalAssistantSender } from './personalAssistantUploads'

export interface PendingWorkspaceFile {
  workspaceId: string
  projectRevision: number
  workspacePath: AbsoluteFilePath
  source: AssistantWorkspaceFile
  expiresAt: number
  claimed: boolean
}

const grants = new WeakMap<WebContents, PendingWorkspaceFile>()
const registeredSenders = new WeakSet<WebContents>()
const lifetimeMs = 15 * 60_000

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Personal Assistant workspace file')
}

export function resolveWorkspaceFileProjectTx(tx: DbOrTx, workspaceId: string) {
  const project = readProjectTx(tx, workspaceId)
  if (project.state !== 'active' || project.scope.binding === 'needs_repair') unavailable()
  return {
    revision: project.revision,
    workspacePath: AbsoluteFilePathSchema.parse(agentWorkspaceService.getRowByIdTx(tx, workspaceId).path)
  }
}

function inspectWorkspaceFile(
  workspacePath: AbsoluteFilePath,
  source: Pick<AssistantWorkspaceFile, 'canonicalRoot' | 'relativePath'>
) {
  const root = realpathSync.native(workspacePath)
  const file = AbsoluteFilePathSchema.parse(path.resolve(root, source.relativePath))
  const relative = path.relative(root, file)
  if (root !== source.canonicalRoot || !relative || isOutsidePath(relative) || realpathSync.native(file) !== file)
    unavailable()
  const stat = lstatSync(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) unavailable()
  return { file, stat }
}

export function personalAssistantWorkspaceFilePath(workspacePath: AbsoluteFilePath, source: AssistantWorkspaceFile) {
  try {
    return inspectWorkspaceFile(workspacePath, source).file
  } catch {
    unavailable()
  }
}

export async function selectPersonalAssistantWorkspaceFile(
  { workspaceId, suggestion }: InputFor<'ai.personal_assistant.workspace_file.select'>,
  windowId: WindowId | null
) {
  const owner = requirePersonalAssistantSender(windowId)
  const db = application.get('DbService').getDb()
  const { revision, workspacePath } = resolveWorkspaceFileProjectTx(db, workspaceId)
  const canonicalRoot = realpathSync.native(workspacePath)
  const browserWindow = application.get('WindowManager').getWindow(owner.windowId)
  if (!browserWindow) unavailable()
  // A renderer suggestion can position the picker. Only the native selection can grant access.
  if (suggestion && suggestion.expectedRevision !== revision) unavailable()
  const defaultPath = suggestion
    ? inspectWorkspaceFile(workspacePath, {
        canonicalRoot,
        relativePath: path.relative(workspacePath, suggestion.path)
      }).file
    : canonicalRoot
  const { canceled, filePaths } = await dialog.showOpenDialog(browserWindow, {
    defaultPath,
    properties: ['openFile']
  })
  if (canceled) return null
  if (filePaths.length !== 1 || requirePersonalAssistantSender(owner.windowId).sender !== owner.sender) unavailable()
  const current = resolveWorkspaceFileProjectTx(db, workspaceId)
  if (current.revision !== revision || current.workspacePath !== workspacePath) unavailable()

  const picked = AbsoluteFilePathSchema.parse(filePaths[0])
  const id = randomUUID()
  const filename = path.basename(picked)
  const source = { id, filename, canonicalRoot, relativePath: path.relative(canonicalRoot, picked) }
  const { opened, assertCurrent } = await openPersonalAssistantWorkspaceFile(workspacePath, source)
  await opened.close()
  assertCurrent()

  if (requirePersonalAssistantSender(owner.windowId).sender !== owner.sender) unavailable()
  const after = resolveWorkspaceFileProjectTx(db, workspaceId)
  if (after.revision !== revision || after.workspacePath !== workspacePath) unavailable()
  if (grants.get(owner.sender)?.claimed) unavailable()
  if (!registeredSenders.has(owner.sender)) {
    registeredSenders.add(owner.sender)
    owner.sender.once('destroyed', () => grants.delete(owner.sender))
  }
  grants.set(owner.sender, {
    workspaceId,
    projectRevision: revision,
    workspacePath,
    source,
    expiresAt: Date.now() + lifetimeMs,
    claimed: false
  })
  return { id, filename }
}

export function assertClaimedWorkspaceFilesTx(
  tx: DbOrTx,
  windowId: WindowId | undefined,
  workspaceId: string | undefined,
  files: readonly PendingWorkspaceFile[]
) {
  if (!files.length) return
  if (!workspaceId) unavailable()
  const owner = requirePersonalAssistantSender(windowId ?? null)
  const grant = grants.get(owner.sender)
  const project = resolveWorkspaceFileProjectTx(tx, workspaceId)
  for (const file of files) {
    if (
      grant !== file ||
      !file.claimed ||
      file.expiresAt <= Date.now() ||
      file.workspaceId !== workspaceId ||
      file.projectRevision !== project.revision ||
      file.workspacePath !== project.workspacePath
    )
      unavailable()
  }
}

export function claimPersonalAssistantWorkspaceFiles(
  windowId: WindowId,
  workspaceId: string | undefined,
  ids: readonly string[]
) {
  const owner = requirePersonalAssistantSender(windowId)
  const file = grants.get(owner.sender)
  if (
    !file ||
    file.claimed ||
    file.expiresAt <= Date.now() ||
    file.workspaceId !== workspaceId ||
    ids.length !== 1 ||
    ids[0] !== file.source.id
  )
    unavailable()
  inspectWorkspaceFile(file.workspacePath, file.source)
  file.claimed = true
  return {
    files: [file],
    finish(accepted: boolean) {
      if (accepted) grants.delete(owner.sender)
      else file.claimed = false
    }
  }
}

export function workspaceFilePart({ source }: PendingWorkspaceFile): FileUIPart {
  const { id, filename } = source
  return withCherryMeta(
    {
      type: 'file',
      url: workspaceFileUrl(id),
      filename,
      mediaType: mime.getType(filename) ?? 'application/octet-stream'
    },
    { fileTokenSourceId: id }
  )
}

export async function openPersonalAssistantWorkspaceFile(
  workspacePath: AbsoluteFilePath,
  source: AssistantWorkspaceFile
) {
  const { file, stat } = inspectWorkspaceFile(workspacePath, source)
  const opened = await openReadableFileSnapshot(file, { noFollow: true })
  const assertCurrent = () => {
    const { stat: current } = inspectWorkspaceFile(workspacePath, source)
    if (
      current.dev !== opened.dev ||
      current.ino !== opened.ino ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size ||
      current.mtimeNs !== stat.mtimeNs ||
      current.ctimeNs !== stat.ctimeNs
    )
      unavailable()
  }
  try {
    assertCurrent()
    return { opened, assertCurrent }
  } catch (error) {
    await opened.close()
    throw error
  }
}
