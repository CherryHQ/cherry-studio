import { readdir } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

import { dialog } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { logFailure } from '@main/core/logger/logFailure'
import { t } from '@main/i18n'
import {
  assertOutsideManagedStorageMutation,
  ContentCommittedMetadataPendingError,
  classifyFileFailure,
  copyFileToClipboard,
  getClipboardCopyStatus,
  dispatchHandle,
  getMetadataByPath,
  isInsideManagedStorage,
  readByPath,
  readChunkByPath,
  safeOpen,
  showInFolder as showPathInFolder,
  writeIfUnchangedByPath
} from '@main/services/file'
import { DirectoryTreeStoppedError, StaleVersionError, type TreeOwner } from '@main/services/file'
import { fileStorage } from '@main/services/FileStorage'
import { validateNotesDirectory } from '@main/services/notesDirectory'
import { copyNew, PathStaleVersionError, probeReadable, read as readFile, stat as fsStat } from '@main/utils/file'
import { readTextFileWithAutoEncoding } from '@main/utils/legacyFile'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'
import type { FileHandle } from '@shared/data/types/file'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { fileRequestSchemas } from '@shared/ipc/schemas/file'
import type { IpcHandlersFor, WindowId } from '@shared/ipc/types'
import { AbsoluteFilePathSchema, type FileStat } from '@shared/types/file'

/**
 * The caller window's WebContents — the directory tree addresses its mutation
 * stream by it (class-B topic stream, see the schema's `FileEventSchemas`).
 * A tree whose owner is not a managed window could never receive a push, so
 * `file.tree.create` refuses instead of leaking a watcher nobody reads.
 */
function senderWebContents(senderId: WindowId | null): Electron.WebContents | undefined {
  return senderId == null ? undefined : application.get('WindowManager').getWindow(senderId)?.webContents
}

function requireManagedSender(senderId: WindowId | null): TreeOwner {
  const webContents = senderWebContents(senderId)
  if (senderId == null || !webContents) throw new Error('file.tree.create requires a managed window sender')
  return { windowId: senderId, webContents }
}

/**
 * Thin adapters for FileManager-backed file routes. Pure SQL file-entry reads stay
 * on DataApi; these handlers cover live FS metadata and user-triggered mutations.
 */
const logger = loggerService.withContext('FileIpc')

const handlers: IpcHandlersFor<typeof fileRequestSchemas> = {
  'file.edit.open': async ({ handle }, { senderId }) =>
    application.get('FileEditService').open(requireManagedSender(senderId).windowId, handle),
  'file.edit.read': async ({ editId }, { senderId }) =>
    application.get('FileEditService').read(requireManagedSender(senderId).windowId, editId),
  'file.edit.write': async (input, { senderId }) =>
    application.get('FileEditService').write(requireManagedSender(senderId).windowId, input),
  'file.edit.close': async ({ editId }, { senderId }) =>
    application.get('FileEditService').close(requireManagedSender(senderId).windowId, editId),
  'file.save_stream.open': async (options, { senderId }) =>
    application.get('FileSaveStreamService').open(requireManagedSender(senderId).windowId, options),
  'file.save_stream.write': async ({ streamId, chunk }, { senderId }) =>
    application.get('FileSaveStreamService').write(requireManagedSender(senderId).windowId, streamId, chunk),
  'file.save_stream.finish': async ({ streamId }, { senderId }) =>
    application.get('FileSaveStreamService').finish(requireManagedSender(senderId).windowId, streamId),
  'file.save_stream.abort': async ({ streamId }, { senderId }) =>
    application.get('FileSaveStreamService').abort(requireManagedSender(senderId).windowId, streamId),
  'file.save_text': async ({ name, content }, { senderId }) => {
    const sender = senderWebContents(senderId)
    if (!sender) throw new Error('file.save_text requires a managed window sender')
    return (await fileStorage.save({ sender }, name, content)) !== null
  },
  'file.read': async ({ handle, options }) => {
    const fileManager = application.get('FileManager')
    if (options.mode === 'range') {
      return dispatchHandle(
        handle as FileHandle,
        (entryId) => fileManager.readChunk(entryId, options.offset, options.length),
        (path) => readChunkByPath(path, options.offset, options.length)
      )
    }
    return dispatchHandle(
      handle as FileHandle,
      (entryId) => fileManager.read(entryId, { encoding: options.encoding }),
      (path) =>
        readByPath(path, {
          encoding: options.encoding,
          ...(options.withContentHash && { withContentHash: true })
        })
    )
  },
  'file.read_text': async ({ path, detectEncoding }) =>
    detectEncoding ? readTextFileWithAutoEncoding(path) : readFile(path, { encoding: 'text' }),
  'file.extract_text': async ({ path }) => fileStorage.extractText(path),
  'file.write_if_unchanged': async ({ handle, data, expectedVersion, expectedContentHash }) => {
    try {
      const fileManager = application.get('FileManager')
      return await dispatchHandle(
        handle as FileHandle,
        (entryId) => fileManager.writeIfUnchanged(entryId, data, expectedVersion, expectedContentHash),
        async (path) => {
          await assertOutsideManagedStorageMutation(path)
          return writeIfUnchangedByPath(path, data, expectedVersion, expectedContentHash)
        }
      )
    } catch (error) {
      if (error instanceof PathStaleVersionError || error instanceof StaleVersionError) {
        throw new IpcError(fileErrorCodes.STALE_VERSION, error.message, {
          expected: error.expected,
          current: error.current
        })
      }
      if (error instanceof ContentCommittedMetadataPendingError) {
        throw new IpcError(fileErrorCodes.COMMITTED_METADATA_PENDING, error.message, {
          entryId: error.entryId,
          version: error.version
        })
      }
      throw error
    }
  },
  'file.batch_stat': async ({ paths }) => {
    const uniquePaths = Array.from(new Set(paths))
    const results: Record<string, FileStat | null> = {}
    const concurrency = 16
    let cursor = 0
    const worker = async () => {
      while (cursor < uniquePaths.length) {
        const current = uniquePaths[cursor++]
        try {
          const s = await fsStat(current)
          results[current] = {
            kind: s.isDirectory ? 'directory' : 'file',
            size: s.size,
            createdAt: s.createdAt || s.modifiedAt,
            modifiedAt: s.modifiedAt
          }
        } catch (error) {
          // Missing/inaccessible paths are expected for speculative probes; log only genuine defects.
          const failure = classifyFileFailure(error, true)
          if (failure.kind === 'defect') {
            logFailure(logger, 'File stat failed', error, 'file.batch_stat', failure, 'warn')
          }
          results[current] = null
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, uniquePaths.length) }, worker))
    return results
  },
  'file.batch_get_metadata': async ({ items }) => {
    const fileManager = application.get('FileManager')
    const pairs = await Promise.all(
      items.map(async ({ key, handle }) => {
        try {
          const metadata = await dispatchHandle(
            handle as FileHandle,
            (entryId) => fileManager.getMetadata(entryId),
            getMetadataByPath
          )
          return [key, metadata] as const
        } catch (error) {
          logFailure(
            logger,
            'File metadata unavailable',
            error,
            'file.batch_get_metadata',
            classifyFileFailure(error, handle.kind === 'path'),
            'warn'
          )
          return [key, null] as const
        }
      })
    )
    return Object.fromEntries(pairs)
  },
  'file.get_metadata': async (handle) => {
    const fileManager = application.get('FileManager')
    try {
      return await dispatchHandle(handle as FileHandle, (id) => fileManager.getMetadata(id), getMetadataByPath)
    } catch (error) {
      logFailure(
        logger,
        'File metadata unavailable',
        error,
        'file.get_metadata',
        classifyFileFailure(error, handle.kind === 'path'),
        'warn'
      )
      // Missing / unreadable → null, mirroring batch_get_metadata's per-item null
      // and the former FileStorage.isDirectory swallow. Callers treat null as "no
      // usable file at this path"; genuine transport failures still reject via the
      // framework. Reason (missing vs inaccessible) is intentionally not surfaced —
      // no renderer consumes it (see filemetadata-consumer-audit §9(10)).
      return null
    }
  },
  'file.batch_get_physical_paths': async ({ ids }) => {
    const fileManager = application.get('FileManager')
    const pairs = await Promise.all(
      ids.map(async (id) => {
        try {
          return [id, fileManager.getPhysicalPath(id)] as const
        } catch {
          return [id, null] as const
        }
      })
    )
    return Object.fromEntries(pairs)
  },
  'file.batch_get_dangling_states': async ({ ids }) => application.get('FileManager').batchGetDanglingStates({ ids }),
  'file.get_physical_path': async ({ id }) => application.get('FileManager').getPhysicalPath(id),
  'file.create_internal_entry': async (params) => application.get('FileManager').createInternalEntry(params),
  'file.ensure_external_entry': async (params) => application.get('FileManager').ensureExternalEntry(params),
  'file.batch_create_internal_entries': async ({ items }) =>
    application.get('FileManager').batchCreateInternalEntries(items),
  'file.batch_trash': async ({ ids }) => application.get('FileManager').batchTrash(ids),
  'file.batch_restore': async ({ ids }) => application.get('FileManager').batchRestore(ids),
  'file.batch_permanent_delete_from_trash': async ({ ids, detachReferences }) =>
    detachReferences
      ? application.get('FileManager').batchPermanentDeleteFromTrash(ids, { detachReferences: true })
      : application.get('FileManager').batchPermanentDeleteFromTrash(ids),
  'file.batch_remove_from_library': async ({ ids }) => application.get('FileManager').batchRemoveFromLibrary(ids),
  'file.rename': async ({ id, newName }) => application.get('FileManager').rename(id, newName),
  // Guard the destination only: sources legitimately live inside managed storage
  // (attachments, generated images) and copying reads them without mutating.
  'file.copy': async ({ sourcePath, destPath }, { senderId }) => {
    // Side-effecting route: refuse trusted-but-unmanaged senders (ipc-overview.md §Caller Identity).
    if (senderId == null) throw new Error('file.copy requires a managed window sender')
    await assertOutsideManagedStorageMutation(destPath)
    const managedSource = await isInsideManagedStorage(sourcePath)
    try {
      await copyNew(sourcePath, destPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      let external = !managedSource
      if (managedSource && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(code ?? '')) {
        // copyFile reports both paths; probe the source before blaming the external destination.
        external = (await probeReadable(sourcePath)) === 'readable'
      } else if (['EEXIST', 'ENOSPC', 'EROFS'].includes(code ?? '')) {
        external = true
      }
      logFailure(logger, 'File copy failed', error, 'file.copy', classifyFileFailure(error, external))
      throw error
    }
  },
  'file.open': async (handle) => {
    const fileManager = application.get('FileManager')
    return dispatchHandle(
      handle as FileHandle,
      (entryId) => fileManager.open(entryId, { channel: 'file.open' }),
      (path) => safeOpen(path, { channel: 'file.open' })
    )
  },
  'file.select_folder': async ({ defaultPath, title, canCreateDirectory }) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: title ?? t('dialog.select_folder'),
      properties: canCreateDirectory ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
      defaultPath
    })
    return canceled || !filePaths[0] ? null : AbsoluteFilePathSchema.parse(filePaths[0])
  },
  'file.show_in_folder': async (handle) => {
    const fileManager = application.get('FileManager')
    return dispatchHandle(handle as FileHandle, (entryId) => fileManager.showInFolder(entryId), showPathInFolder)
  },
  'file.copy_to_clipboard': async (handle, { senderId }) => {
    if (senderId == null) throw new Error('file.copy_to_clipboard requires a managed window sender')
    return dispatchHandle(
      handle as FileHandle,
      (id) => application.get('FileManager').copyToClipboard(id),
      copyFileToClipboard
    )
  },
  'file.get_clipboard_status': async (handle) => {
    return dispatchHandle(
      handle as FileHandle,
      async (id) => {
        try {
          return await getClipboardCopyStatus(application.get('FileManager').getPhysicalPath(id))
        } catch (error) {
          if (
            error instanceof DataApiError &&
            error.code === ErrorCode.NOT_FOUND &&
            error.details?.resource === 'FileEntry' &&
            error.details.id === id
          )
            return { ok: false as const, reason: 'missing' as const }
          throw error
        }
      },
      getClipboardCopyStatus
    )
  },
  'file.has_exact_entry': async (path) => (await readdir(dirname(path))).includes(basename(path)),
  'file.validate_notes_directory': async (path) => validateNotesDirectory(path),
  'file.tree.create': async ({ rootPath, options, refresh }, { senderId }) => {
    try {
      return await application
        .get('DirectoryTreeManager')
        .create(requireManagedSender(senderId), rootPath, options, refresh)
    } catch (error) {
      // Shutdown-in-flight, not a failure the user should be toasted about — carry a
      // domain code so the renderer can stay quiet (`error.name` does not survive IpcApi).
      if (error instanceof DirectoryTreeStoppedError) {
        throw new IpcError(fileErrorCodes.DIRECTORY_TREE_STOPPED, error.message)
      }
      throw error
    }
  },
  // Follow-up operations carry the caller's identity: the manager refuses a treeId
  // that belongs to another window, so ownership never rests on the id's secrecy.
  'file.tree.activate': async ({ treeId, revision }, { senderId }) => {
    const owner = senderWebContents(senderId)
    return owner ? application.get('DirectoryTreeManager').activateTree(treeId, revision, owner.id) : false
  },
  'file.tree.dispose': async ({ treeId }, { senderId }) => {
    const owner = senderWebContents(senderId)
    if (owner) application.get('DirectoryTreeManager').dispose(treeId, owner.id)
  },
  'file.tree.rename': async ({ treeId, oldPath, newName }, { senderId }) => {
    const owner = senderWebContents(senderId)
    return owner ? application.get('DirectoryTreeManager').rename(treeId, oldPath, newName, owner.id) : false
  }
}

function usesExternalPath(route: string, input: unknown): boolean {
  if (['file.tree.create', 'file.tree.rename'].includes(route)) return true
  if (!input || typeof input !== 'object') return false
  const handle = 'handle' in input ? input.handle : input
  return !!handle && typeof handle === 'object' && 'kind' in handle && handle.kind === 'path'
}

// Keep classification at the domain boundary; IPC transport only carries the ownership marker.
export const fileHandlers = Object.fromEntries(
  Object.entries(handlers).map(([route, handler]) => [
    route,
    async (input: never, context: Parameters<typeof handler>[1]) => {
      try {
        return await handler(input, context)
      } catch (error) {
        logFailure(
          logger,
          'File operation failed',
          error,
          route,
          classifyFileFailure(error, usesExternalPath(route, input))
        )
        throw error
      }
    }
  ])
) as typeof handlers
