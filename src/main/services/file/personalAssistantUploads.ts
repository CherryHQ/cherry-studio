import { createWriteStream, lstatSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'

import type { WebContents } from 'electron'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { fileEntryService } from '@data/services/FileEntryService'
import { fileRefService } from '@data/services/FileRefService'
import { WindowType } from '@main/core/window/types'
import { canonicalizePathForContainment, isSameOrInside, openReadableFileSnapshot, realpath } from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { FileEntryId } from '@shared/data/types/file'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import { FILE_IPC_MAX_BATCH_CREATE_ITEMS, type PersonalAssistantUploadInput } from '@shared/ipc/schemas/file'
import type { WindowId } from '@shared/ipc/types'
import { AbsoluteFilePathSchema, type AbsoluteFilePath } from '@shared/types/file'

const uploadLifetimeMs = 15 * 60_000
type StoredUpload = { path: AbsoluteFilePath; identity: string; updatedAt: number; expiresAt: number }
const uploads = new WeakMap<WebContents, Map<FileEntryId, StoredUpload>>()
const channelUploads = new WeakMap<object, Map<FileEntryId, StoredUpload>>()

export function requirePersonalAssistantSender(windowId: WindowId | null) {
  const windows = application.get('WindowManager')
  const type = windowId && windows.getWindowType(windowId)
  const sender = windowId ? windows.getWindow(windowId)?.webContents : undefined
  if (!windowId || !sender || sender.isDestroyed() || (type !== WindowType.Main && type !== WindowType.SubWindow))
    throw new IpcError(IpcErrorCode.FORBIDDEN_SENDER)
  return { windowId, sender }
}

function uploadUnavailable(): never {
  throw DataApiErrorFactory.notFound('Personal Assistant upload')
}

function regularFileIdentity(path: AbsoluteFilePath): string {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile()) uploadUnavailable()
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
}

async function createPathUpload(path: AbsoluteFilePath) {
  const physical = await realpath(path)
  const managedRoots = [application.getPath('app.userdata'), application.getPath('feature.files.data')]
  for (const root of managedRoots) {
    const canonical = await canonicalizePathForContainment(root, { allowMissing: true })
    if (!canonical || isSameOrInside(path, root) || isSameOrInside(physical, canonical)) uploadUnavailable()
  }

  const source = await openReadableFileSnapshot(physical)
  const temp = application.getPath('app.temp')
  let staging: string | undefined
  try {
    const identity = regularFileIdentity(physical)
    const stat = lstatSync(physical, { bigint: true })
    if (stat.dev !== source.dev || stat.ino !== source.ino || (await realpath(path)) !== physical) uploadUnavailable()
    await mkdir(temp, { recursive: true })
    staging = await mkdtemp(join(temp, 'pa-upload-'))
    const copy = AbsoluteFilePathSchema.parse(join(staging, basename(path)))
    await pipeline(source.createReadStream(), createWriteStream(copy, { flags: 'wx' }))
    if ((await realpath(path)) !== physical || regularFileIdentity(physical) !== identity) uploadUnavailable()
    return await application.get('FileManager').createInternalEntry({
      source: 'path',
      path: copy,
      cleanupPolicy: 'delete_when_unreferenced'
    })
  } finally {
    await source.close().finally(() => staging && rm(staging, { recursive: true, force: true }))
  }
}

export async function createPersonalAssistantUpload(input: PersonalAssistantUploadInput, windowId: WindowId | null) {
  const owner = requirePersonalAssistantSender(windowId)
  const files = application.get('FileManager')
  const entry =
    input.source === 'path'
      ? await createPathUpload(input.path)
      : await files.createInternalEntry({
          source: 'bytes',
          data: input.data,
          name: input.name,
          ext: input.ext,
          cleanupPolicy: 'delete_when_unreferenced'
        })
  if (owner.sender.isDestroyed()) uploadUnavailable()
  const path = files.getPhysicalPath(entry.id)
  const identity = regularFileIdentity(path)
  let entries = uploads.get(owner.sender)
  if (!entries) {
    entries = new Map()
    uploads.set(owner.sender, entries)
  }
  const now = Date.now()
  for (const [id, item] of entries) {
    if (item.expiresAt <= now) entries.delete(id)
  }
  while (entries.size >= FILE_IPC_MAX_BATCH_CREATE_ITEMS) entries.delete(entries.keys().next().value!)
  entries.set(entry.id, { path, identity, updatedAt: entry.updatedAt, expiresAt: now + uploadLifetimeMs })
  return entry
}

export function assertPersonalAssistantUploadTx(tx: DbOrTx, windowId: WindowId | undefined, id: FileEntryId) {
  const owner = requirePersonalAssistantSender(windowId ?? null)
  const upload = uploads.get(owner.sender)?.get(id)
  if (!upload || upload.expiresAt <= Date.now()) uploadUnavailable()

  const entry = fileEntryService.findByIdTx(tx, id)
  if (
    !entry ||
    entry.origin !== 'internal' ||
    entry.cleanupPolicy !== 'delete_when_unreferenced' ||
    entry.deletedAt !== undefined ||
    entry.updatedAt !== upload.updatedAt ||
    fileRefService.countPersistentRefsByEntryIdTx(tx, id) !== 0
  )
    uploadUnavailable()
  try {
    if (regularFileIdentity(upload.path) === upload.identity) return entry
  } catch {
    // Missing files and replaced paths are both unavailable to this submission.
  }
  uploadUnavailable()
}

export function consumePersonalAssistantUploads(windowId: WindowId, ids: readonly FileEntryId[]): void {
  const sender = application.get('WindowManager').getWindow(windowId)?.webContents
  if (!sender) return
  const entries = uploads.get(sender)
  for (const id of ids) entries?.delete(id)
}

function recordUploadEntry(
  store: WeakMap<object, Map<FileEntryId, StoredUpload>>,
  ownerKey: object,
  id: FileEntryId,
  item: StoredUpload
): void {
  let entries = store.get(ownerKey)
  if (!entries) {
    entries = new Map()
    store.set(ownerKey, entries)
  }
  const now = Date.now()
  for (const [entryId, existing] of entries) {
    if (existing.expiresAt <= now) entries.delete(entryId)
  }
  while (entries.size >= FILE_IPC_MAX_BATCH_CREATE_ITEMS) entries.delete(entries.keys().next().value!)
  entries.set(id, item)
}

/** Main-only upload registration for authenticated IM channel attachments entering Global PA. */
export async function createPersonalAssistantChannelUpload(
  input: { data: Uint8Array; name: string; ext?: string },
  channelOwner: object
) {
  const files = application.get('FileManager')
  const entry = await files.createInternalEntry({
    source: 'bytes',
    data: input.data,
    name: input.name,
    ext: input.ext ?? null,
    cleanupPolicy: 'delete_when_unreferenced'
  })
  const path = files.getPhysicalPath(entry.id)
  const identity = regularFileIdentity(path)
  recordUploadEntry(channelUploads, channelOwner, entry.id, {
    path,
    identity,
    updatedAt: entry.updatedAt,
    expiresAt: Date.now() + uploadLifetimeMs
  })
  return entry
}

export function assertPersonalAssistantChannelUploadTx(tx: DbOrTx, channelOwner: object, id: FileEntryId) {
  const upload = channelUploads.get(channelOwner)?.get(id)
  if (!upload || upload.expiresAt <= Date.now()) uploadUnavailable()

  const entry = fileEntryService.findByIdTx(tx, id)
  if (
    !entry ||
    entry.origin !== 'internal' ||
    entry.cleanupPolicy !== 'delete_when_unreferenced' ||
    entry.deletedAt !== undefined ||
    entry.updatedAt !== upload.updatedAt ||
    fileRefService.countPersistentRefsByEntryIdTx(tx, id) !== 0
  )
    uploadUnavailable()
  try {
    if (regularFileIdentity(upload.path) === upload.identity) return entry
  } catch {
    // Missing files and replaced paths are both unavailable to this submission.
  }
  uploadUnavailable()
}

export function consumePersonalAssistantChannelUploads(channelOwner: object, ids: readonly FileEntryId[]): void {
  const entries = channelUploads.get(channelOwner)
  for (const id of ids) entries?.delete(id)
}
