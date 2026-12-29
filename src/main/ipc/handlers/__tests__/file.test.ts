import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MockMainPreferenceService } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { dialog } from 'electron'
import iconv from 'iconv-lite'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as FileFailureModule from '@main/services/file/failureFacts'
import type * as FileDispatchModule from '@main/services/file/internal/dispatch'
import type * as FileUtilsModule from '@main/utils/file'
import { fileRequestSchemas } from '@shared/ipc/schemas/file'
import type { InputFor } from '@shared/ipc/types'
import type { AbsoluteFilePath } from '@shared/types/file'
import { getSentryLogContext } from '@shared/utils/sentry'

const {
  appGetMock,
  clipboardCopyMock,
  clipboardStatusMock,
  assertOutsideManagedStorageMutationMock,
  copyNewMock,
  extractTextMock,
  saveFileMock,
  getMetadataByPathMock,
  readByPathMock,
  readChunkByPathMock,
  safeOpenMock,
  showPathInFolderMock,
  validateNotesDirectoryMock,
  writeIfUnchangedByPathMock
} = vi.hoisted(() => ({
  appGetMock: vi.fn(),
  clipboardCopyMock: vi.fn(),
  clipboardStatusMock: vi.fn(),
  assertOutsideManagedStorageMutationMock: vi.fn(),
  copyNewMock: vi.fn(),
  extractTextMock: vi.fn(),
  saveFileMock: vi.fn(),
  getMetadataByPathMock: vi.fn(),
  readByPathMock: vi.fn(),
  readChunkByPathMock: vi.fn(),
  safeOpenMock: vi.fn(),
  showPathInFolderMock: vi.fn(),
  validateNotesDirectoryMock: vi.fn(),
  writeIfUnchangedByPathMock: vi.fn()
}))
vi.mock('@application', () => ({ application: { get: appGetMock } }))
vi.mock('@main/services/notesDirectory', () => ({ validateNotesDirectory: validateNotesDirectoryMock }))
vi.mock('@main/services/FileStorage', () => ({
  fileStorage: { extractText: extractTextMock, save: saveFileMock }
}))
vi.mock('@main/utils/file', async (importOriginal) => ({
  ...(await importOriginal<typeof FileUtilsModule>()),
  copyNew: copyNewMock
}))
vi.mock('@main/services/file', async () => {
  // dispatchHandle is exercised for real so these tests cover handle routing.
  const { dispatchHandle } = await vi.importActual<typeof FileDispatchModule>('@main/services/file/internal/dispatch')
  const { classifyFileFailure } = await vi.importActual<typeof FileFailureModule>('@main/services/file/failureFacts')
  return {
    classifyFileFailure,
    ContentCommittedMetadataPendingError: class ContentCommittedMetadataPendingError extends Error {
      constructor(
        readonly entryId: string,
        readonly version: { mtime: number; size: number }
      ) {
        super('metadata pending')
      }
    },
    StaleVersionError: class StaleVersionError extends Error {
      constructor(
        readonly expected: { mtime: number; size: number },
        readonly current: { mtime: number; size: number }
      ) {
        super('stale')
      }
    },
    DirectoryTreeStoppedError: class DirectoryTreeStoppedError extends Error {
      constructor() {
        super('DirectoryTreeManager stopped during in-flight builder creation')
      }
    },
    isInsideManagedStorage: vi.fn().mockResolvedValue(false),
    assertOutsideManagedStorageMutation: assertOutsideManagedStorageMutationMock,
    dispatchHandle,
    copyFileToClipboard: clipboardCopyMock,
    getClipboardCopyStatus: clipboardStatusMock,
    getMetadataByPath: getMetadataByPathMock,
    readByPath: readByPathMock,
    readChunkByPath: readChunkByPathMock,
    safeOpen: safeOpenMock,
    showInFolder: showPathInFolderMock,
    writeIfUnchangedByPath: writeIfUnchangedByPathMock
  }
})

import { ContentCommittedMetadataPendingError, DirectoryTreeStoppedError } from '@main/services/file'
import { PathStaleVersionError } from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { fileHandlers } from '../file'

const ids = ['019606a0-0000-7000-8000-000000000001', '019606a0-0000-7000-8000-000000000002']

const metadata = {
  kind: 'file' as const,
  type: 'other' as const,
  size: 12,
  createdAt: 1,
  modifiedAt: 2,
  mime: 'text/plain'
}

const batchResult = { succeeded: [ids[0]], failed: [{ id: ids[1], error: 'failed' }] }
const version = { mtime: 1, size: 4 }

const fileManager = {
  read: vi.fn(),
  getMetadata: vi.fn(),
  getPhysicalPath: vi.fn(),
  batchGetDanglingStates: vi.fn(),
  batchTrash: vi.fn(),
  batchRestore: vi.fn(),
  batchPermanentDeleteFromTrash: vi.fn(),
  batchRemoveFromLibrary: vi.fn(),
  rename: vi.fn(),
  readChunk: vi.fn(),
  open: vi.fn(),
  showInFolder: vi.fn(),
  copyToClipboard: vi.fn(),
  writeIfUnchanged: vi.fn(),
  batchCreateInternalEntries: vi.fn()
}

const directoryTreeManager = {
  create: vi.fn(),
  activateTree: vi.fn(),
  dispose: vi.fn(),
  rename: vi.fn()
}

const fileSaveStreamService = {
  open: vi.fn(),
  write: vi.fn(),
  finish: vi.fn(),
  abort: vi.fn()
}

const senderWebContents = { id: 7 }
const windowManager = { getWindow: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  fileManager.getPhysicalPath.mockReset()
  windowManager.getWindow.mockImplementation((id: string) =>
    id === 'win-1' ? { webContents: senderWebContents } : undefined
  )
  appGetMock.mockImplementation((name: string) => {
    if (name === 'FileManager') return fileManager
    if (name === 'DirectoryTreeManager') return directoryTreeManager
    if (name === 'FileSaveStreamService') return fileSaveStreamService
    if (name === 'WindowManager') return windowManager
    if (name === 'PreferenceService') return MockMainPreferenceService.getInstance()
    throw new Error(`Unexpected application.get(${name})`)
  })
})

const ctx = { senderId: null }
const windowCtx = { senderId: 'win-1' }

describe('fileHandlers', () => {
  it('returns the folder picked in the native dialog and null on cancellation', async () => {
    const defaultPath = '/projects/current' as AbsoluteFilePath
    vi.mocked(dialog.showOpenDialog)
      .mockResolvedValueOnce({ canceled: false, filePaths: ['/projects/new folder'] })
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })

    await expect(fileHandlers['file.select_folder']({ defaultPath }, windowCtx)).resolves.toBe('/projects/new folder')
    expect(dialog.showOpenDialog).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultPath, properties: ['openDirectory'] })
    )
    await expect(fileHandlers['file.select_folder']({}, windowCtx)).resolves.toBeNull()
  })

  it('reads text as UTF-8 unless asked to detect the encoding, and hands documents to the extractor', async () => {
    const text = '编码检测：这是一段用来验证自动识别编码的简体中文文本，长度足够让检测结果稳定。'
    const dir = await mkdtemp(join(tmpdir(), 'file-read-text-'))
    const gbkPath = join(dir, 'gbk.txt') as AbsoluteFilePath
    const utf8Path = join(dir, 'utf8.txt') as AbsoluteFilePath
    await writeFile(gbkPath, iconv.encode(text, 'gbk'))
    await writeFile(utf8Path, text)
    extractTextMock.mockResolvedValueOnce('document text')

    try {
      await expect(fileHandlers['file.read_text']({ path: gbkPath, detectEncoding: true }, ctx)).resolves.toBe(text)
      await expect(fileHandlers['file.read_text']({ path: gbkPath }, ctx)).resolves.not.toBe(text)
      await expect(fileHandlers['file.read_text']({ path: utf8Path }, ctx)).resolves.toBe(text)
      await expect(
        fileHandlers['file.extract_text']({ path: '/docs/report.docx' as AbsoluteFilePath }, ctx)
      ).resolves.toBe('document text')
      expect(extractTextMock).toHaveBeenCalledWith('/docs/report.docx')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('lets a caller title the folder picker and allow creating the target directory in it', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ['/backups/new'] })

    await expect(
      fileHandlers['file.select_folder']({ title: 'Choose a backup folder', canCreateDirectory: true }, windowCtx)
    ).resolves.toBe('/backups/new')
    expect(dialog.showOpenDialog).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Choose a backup folder', properties: ['openDirectory', 'createDirectory'] })
    )
  })

  it('dispatches clipboard copies to the path or entry owner, and refuses unmanaged callers first', async () => {
    const path = '/tmp/physical' as AbsoluteFilePath
    const pathHandle = { kind: 'path' as const, path }
    const entryHandle = { kind: 'entry' as const, entryId: ids[0] } as Parameters<
      (typeof fileHandlers)['file.copy_to_clipboard']
    >[0]
    await fileHandlers['file.copy_to_clipboard'](pathHandle, windowCtx)
    await fileHandlers['file.copy_to_clipboard'](entryHandle, windowCtx)
    expect(clipboardCopyMock.mock.calls.map(([target]) => target)).toEqual([path])
    expect(fileManager.copyToClipboard.mock.calls.map(([id]) => id)).toEqual([ids[0]])
    vi.clearAllMocks()
    await expect(fileHandlers['file.copy_to_clipboard'](entryHandle, ctx)).rejects.toThrow('managed window sender')
    expect(appGetMock).not.toHaveBeenCalled()
    expect(clipboardCopyMock).not.toHaveBeenCalled()
    expect(fileManager.copyToClipboard).not.toHaveBeenCalled()
  })

  it('maps only removed entry errors to missing', async () => {
    const handle = { kind: 'entry', entryId: ids[0] } as Parameters<
      (typeof fileHandlers)['file.get_clipboard_status']
    >[0]
    fileManager.getPhysicalPath.mockImplementationOnce(() => {
      throw DataApiErrorFactory.notFound('FileEntry', ids[0])
    })
    await expect(fileHandlers['file.get_clipboard_status'](handle, ctx)).resolves.toEqual({
      ok: false,
      reason: 'missing'
    })
    fileManager.getPhysicalPath.mockImplementationOnce(() => {
      throw new Error('database failure')
    })
    await expect(fileHandlers['file.get_clipboard_status'](handle, ctx)).rejects.toThrow('database failure')
  })

  it('reads binary content by path through the generic FileHandle route', async () => {
    const result = { content: new Uint8Array([3, 4]), mime: 'text/markdown', version }
    readByPathMock.mockResolvedValueOnce(result)

    await expect(
      fileHandlers['file.read'](
        {
          handle: { kind: 'path', path: '/tmp/report.md' as AbsoluteFilePath },
          options: { mode: 'full', encoding: 'binary' }
        },
        ctx
      )
    ).resolves.toBe(result)

    expect(readByPathMock).toHaveBeenCalledWith('/tmp/report.md', { encoding: 'binary' })
  })

  it('forwards withContentHash to the path read so the hash binds to the returned bytes', async () => {
    const result = {
      content: new Uint8Array([3, 4]),
      mime: 'text/markdown',
      version,
      contentHash: 'xxh3-64:00000000deadbeef'
    }
    readByPathMock.mockResolvedValueOnce(result)

    await expect(
      fileHandlers['file.read'](
        {
          handle: { kind: 'path', path: '/tmp/report.md' as AbsoluteFilePath },
          options: { mode: 'full', encoding: 'binary', withContentHash: true }
        },
        ctx
      )
    ).resolves.toBe(result)

    expect(readByPathMock).toHaveBeenCalledWith('/tmp/report.md', { encoding: 'binary', withContentHash: true })
  })

  it('pairs withContentHash exclusively with path-handle full reads in the derived input type', () => {
    const valid: InputFor<'file.read'> = {
      handle: { kind: 'path', path: '/tmp/report.md' as AbsoluteFilePath },
      options: { mode: 'full', encoding: 'binary', withContentHash: true }
    }
    const entryHash = {
      handle: { kind: 'entry', entryId: ids[0] },
      options: { mode: 'full', encoding: 'binary', withContentHash: true }
    } as const
    const rangeHash = {
      handle: { kind: 'path', path: '/tmp/report.md' as AbsoluteFilePath },
      options: { mode: 'range', offset: 0, length: 1, withContentHash: true }
    } as const
    // @ts-expect-error — an entry handle cannot request a bound content hash
    entryHash satisfies InputFor<'file.read'>
    // @ts-expect-error — range reads cannot request a bound content hash
    rangeHash satisfies InputFor<'file.read'>
    expect(valid.options?.withContentHash).toBe(true)
  })

  it('reads binary content from a managed entry through the generic FileHandle route', async () => {
    const result = { content: new Uint8Array([3, 4]), mime: 'text/markdown', version }
    fileManager.read.mockResolvedValueOnce(result)

    await expect(
      fileHandlers['file.read'](
        { handle: { kind: 'entry', entryId: ids[0] }, options: { mode: 'full', encoding: 'binary' } },
        ctx
      )
    ).resolves.toBe(result)

    expect(fileManager.read).toHaveBeenCalledWith(ids[0], { encoding: 'binary' })
  })

  it('writes a path only when its version is unchanged', async () => {
    const data = new Uint8Array([5, 6])
    const expectedVersion = { mtime: 1, size: 4 }
    const nextVersion = { mtime: 2, size: 2 }
    writeIfUnchangedByPathMock.mockResolvedValueOnce(nextVersion)

    await expect(
      fileHandlers['file.write_if_unchanged'](
        {
          handle: { kind: 'path', path: '/tmp/report.md' as AbsoluteFilePath },
          data,
          expectedVersion
        },
        ctx
      )
    ).resolves.toBe(nextVersion)

    expect(assertOutsideManagedStorageMutationMock).toHaveBeenCalledWith('/tmp/report.md')
    expect(writeIfUnchangedByPathMock).toHaveBeenCalledWith('/tmp/report.md', data, expectedVersion, undefined)
  })

  it('writes a managed entry through FileManager', async () => {
    const data = new Uint8Array([5, 6])
    const expectedVersion = { mtime: 1, size: 4 }
    const nextVersion = { mtime: 2, size: 2 }
    fileManager.writeIfUnchanged.mockResolvedValueOnce(nextVersion)

    await expect(
      fileHandlers['file.write_if_unchanged'](
        {
          handle: { kind: 'entry', entryId: ids[0] },
          data,
          expectedVersion
        },
        ctx
      )
    ).resolves.toBe(nextVersion)

    expect(fileManager.writeIfUnchanged).toHaveBeenCalledWith(ids[0], data, expectedVersion, undefined)
    expect(assertOutsideManagedStorageMutationMock).not.toHaveBeenCalled()
  })

  it('maps path version conflicts to FILE_STALE_VERSION', async () => {
    const data = new Uint8Array([5, 6])
    const expected = { mtime: 1, size: 4 }
    const current = { mtime: 2, size: 8 }
    writeIfUnchangedByPathMock.mockRejectedValueOnce(
      new PathStaleVersionError('/tmp/report.md' as AbsoluteFilePath, expected, current)
    )
    await expect(
      fileHandlers['file.write_if_unchanged'](
        {
          handle: { kind: 'path', path: '/tmp/report.md' as AbsoluteFilePath },
          data,
          expectedVersion: expected
        },
        ctx
      )
    ).rejects.toMatchObject({
      code: fileErrorCodes.STALE_VERSION,
      data: { expected, current }
    })
  })

  it('maps committed bytes with pending metadata to the stable IPC error code', async () => {
    const data = new Uint8Array([5, 6])
    const expectedVersion = { mtime: 1, size: 4 }
    const committedVersion = { mtime: 2, size: 2 }
    fileManager.writeIfUnchanged.mockRejectedValueOnce(
      new ContentCommittedMetadataPendingError(ids[0], committedVersion)
    )

    await expect(
      fileHandlers['file.write_if_unchanged'](
        {
          handle: { kind: 'entry', entryId: ids[0] },
          data,
          expectedVersion
        },
        ctx
      )
    ).rejects.toMatchObject({
      code: fileErrorCodes.COMMITTED_METADATA_PENDING,
      data: { entryId: ids[0], version: committedVersion }
    })
  })

  it('copy guards only the destination and delegates to the create-only primitive', async () => {
    await fileHandlers['file.copy'](
      {
        sourcePath: '/data/Files/a.png' as AbsoluteFilePath,
        destPath: '/tmp/exports/assets/img-a.png' as AbsoluteFilePath
      },
      windowCtx
    )

    // source lives in managed storage legitimately — guarding it would refuse attachments
    expect(assertOutsideManagedStorageMutationMock).toHaveBeenCalledTimes(1)
    expect(assertOutsideManagedStorageMutationMock).toHaveBeenCalledWith('/tmp/exports/assets/img-a.png')
    expect(copyNewMock).toHaveBeenCalledWith('/data/Files/a.png', '/tmp/exports/assets/img-a.png')
  })

  it('copy refuses a trusted-but-unmanaged sender before touching anything', async () => {
    await expect(
      fileHandlers['file.copy'](
        {
          sourcePath: '/data/Files/a.png' as AbsoluteFilePath,
          destPath: '/tmp/exports/assets/img-a.png' as AbsoluteFilePath
        },
        ctx
      )
    ).rejects.toThrow('requires a managed window sender')
    expect(assertOutsideManagedStorageMutationMock).not.toHaveBeenCalled()
    expect(copyNewMock).not.toHaveBeenCalled()
  })

  it('copy does not touch the filesystem when the destination guard rejects', async () => {
    assertOutsideManagedStorageMutationMock.mockRejectedValueOnce(new Error('managed storage'))

    await expect(
      fileHandlers['file.copy'](
        {
          sourcePath: '/data/Files/a.png' as AbsoluteFilePath,
          destPath: '/data/Files/inside-managed.png' as AbsoluteFilePath
        },
        windowCtx
      )
    ).rejects.toThrow('managed storage')
    expect(copyNewMock).not.toHaveBeenCalled()
  })

  it('batch_stat returns file and directory stats and null for missing paths without warn logs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cherry-batch-stat-'))
    const filePath = join(dir, 'sample.txt') as AbsoluteFilePath
    const dirPath = dir as AbsoluteFilePath
    const missingPath = join(dir, 'does-not-exist') as AbsoluteFilePath
    try {
      await writeFile(filePath, 'hello')

      const result = await fileHandlers['file.batch_stat']({ paths: [filePath, dirPath, missingPath, filePath] }, ctx)

      expect(result[filePath]).toEqual({
        kind: 'file',
        size: 5,
        createdAt: expect.any(Number),
        modifiedAt: expect.any(Number)
      })
      expect(result[dirPath]).toEqual({
        kind: 'directory',
        size: expect.any(Number),
        createdAt: expect.any(Number),
        modifiedAt: expect.any(Number)
      })
      expect(result[missingPath]).toBeNull()
      expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('batch_stat schema rejects relative paths', async () => {
    const { fileRequestSchemas } = await import('@shared/ipc/schemas/file')
    const schema = fileRequestSchemas['file.batch_stat'].input
    expect(schema.safeParse({ paths: ['relative/file.ts'] }).success).toBe(false)
    expect(schema.safeParse({ paths: ['/tmp/file.ts'] }).success).toBe(true)
  })

  it('batch_get_metadata dispatches FileHandle items inside the IPC adapter', async () => {
    const items = [
      { key: ids[0], handle: { kind: 'entry' as const, entryId: ids[0] } },
      { key: '/tmp/a.txt', handle: { kind: 'path' as const, path: '/tmp/a.txt' as AbsoluteFilePath } },
      { key: ids[1], handle: { kind: 'entry' as const, entryId: ids[1] } }
    ]
    fileManager.getMetadata.mockResolvedValueOnce(metadata).mockRejectedValueOnce(new Error('ENOENT'))
    getMetadataByPathMock.mockResolvedValueOnce({ ...metadata, size: 34 })

    await expect(fileHandlers['file.batch_get_metadata']({ items }, ctx)).resolves.toEqual({
      [ids[0]]: metadata,
      '/tmp/a.txt': { ...metadata, size: 34 },
      [ids[1]]: null
    })
    expect(fileManager.getMetadata).toHaveBeenCalledWith(ids[0])
    expect(fileManager.getMetadata).toHaveBeenCalledWith(ids[1])
    expect(getMetadataByPathMock).toHaveBeenCalledWith('/tmp/a.txt')
  })

  it('get_metadata returns file metadata for a regular file path', async () => {
    getMetadataByPathMock.mockResolvedValueOnce({ ...metadata, size: 42 })

    await expect(
      fileHandlers['file.get_metadata']({ kind: 'path', path: '/tmp/a.txt' as AbsoluteFilePath }, ctx)
    ).resolves.toEqual({
      ...metadata,
      size: 42
    })
    expect(getMetadataByPathMock).toHaveBeenCalledWith('/tmp/a.txt')
  })

  it('get_metadata returns directory metadata for a directory path', async () => {
    const directoryMetadata = { kind: 'directory' as const, size: 0, createdAt: 1, modifiedAt: 2 }
    getMetadataByPathMock.mockResolvedValueOnce(directoryMetadata)

    await expect(
      fileHandlers['file.get_metadata']({ kind: 'path', path: '/tmp/dir' as AbsoluteFilePath }, ctx)
    ).resolves.toEqual(directoryMetadata)
    expect(getMetadataByPathMock).toHaveBeenCalledWith('/tmp/dir')
  })

  it('get_metadata resolves null for a missing path instead of throwing', async () => {
    getMetadataByPathMock.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))

    await expect(
      fileHandlers['file.get_metadata']({ kind: 'path', path: '/tmp/missing.txt' as AbsoluteFilePath }, ctx)
    ).resolves.toBeNull()
    expect(getSentryLogContext(mockMainLoggerService.warn.mock.calls.at(-1)![1])).toBeUndefined()
  })

  it('reports a metadata implementation fault even though the route falls back to null', async () => {
    getMetadataByPathMock.mockRejectedValueOnce(new TypeError('broken metadata reader'))
    await expect(
      fileHandlers['file.get_metadata']({ kind: 'path', path: '/tmp/a.txt' as AbsoluteFilePath }, ctx)
    ).resolves.toBeNull()
    const entry = mockMainLoggerService.warn.mock.calls.at(-1)![1]
    expect(getSentryLogContext(entry)?.tags['failure.kind']).toBe('defect')
  })

  it('batch_get_physical_paths returns null for per-entry path failures', async () => {
    fileManager.getPhysicalPath.mockReturnValueOnce('/tmp/a.png').mockImplementationOnce(() => {
      throw new Error('ENOENT')
    })

    await expect(fileHandlers['file.batch_get_physical_paths']({ ids }, ctx)).resolves.toEqual({
      [ids[0]]: '/tmp/a.png',
      [ids[1]]: null
    })
    expect(fileManager.getPhysicalPath).toHaveBeenCalledWith(ids[0])
    expect(fileManager.getPhysicalPath).toHaveBeenCalledWith(ids[1])
  })

  it('delegates batch entry operations to FileManager', async () => {
    fileManager.batchGetDanglingStates.mockResolvedValue({ [ids[0]]: 'present' })
    fileManager.batchTrash.mockResolvedValue(batchResult)
    fileManager.batchRestore.mockResolvedValue(batchResult)
    fileManager.batchPermanentDeleteFromTrash.mockResolvedValue(batchResult)
    fileManager.batchRemoveFromLibrary.mockResolvedValue(batchResult)

    await expect(fileHandlers['file.batch_get_dangling_states']({ ids }, ctx)).resolves.toEqual({
      [ids[0]]: 'present'
    })
    await expect(fileHandlers['file.batch_trash']({ ids }, ctx)).resolves.toBe(batchResult)
    await expect(fileHandlers['file.batch_restore']({ ids }, ctx)).resolves.toBe(batchResult)
    await expect(fileHandlers['file.batch_permanent_delete_from_trash']({ ids }, ctx)).resolves.toBe(batchResult)
    await expect(fileHandlers['file.batch_remove_from_library']({ ids }, ctx)).resolves.toBe(batchResult)

    expect(fileManager.batchGetDanglingStates).toHaveBeenCalledWith({ ids })
    expect(fileManager.batchTrash).toHaveBeenCalledWith(ids)
    expect(fileManager.batchRestore).toHaveBeenCalledWith(ids)
    expect(fileManager.batchPermanentDeleteFromTrash).toHaveBeenCalledWith(ids)
    expect(fileManager.batchRemoveFromLibrary).toHaveBeenCalledWith(ids)
  })

  it('delegates single-entry commands to FileManager', async () => {
    const renamed = { id: ids[0], origin: 'internal', name: 'renamed', ext: 'txt', size: 1, createdAt: 1, updatedAt: 2 }
    fileManager.rename.mockResolvedValue(renamed)

    await expect(fileHandlers['file.rename']({ id: ids[0], newName: 'renamed' }, ctx)).resolves.toBe(renamed)
    await fileHandlers['file.open']({ kind: 'entry', entryId: ids[0] }, ctx)
    await fileHandlers['file.show_in_folder']({ kind: 'entry', entryId: ids[0] }, ctx)

    expect(fileManager.rename).toHaveBeenCalledWith(ids[0], 'renamed')
    expect(fileManager.open).toHaveBeenCalledExactlyOnceWith(ids[0], { channel: 'file.open' })
    expect(fileManager.showInFolder).toHaveBeenCalledWith(ids[0])
  })

  it('dispatches path system commands without FileManager entry lookup', async () => {
    await fileHandlers['file.open']({ kind: 'path', path: '/tmp/report.md' as AbsoluteFilePath }, ctx)
    await fileHandlers['file.show_in_folder']({ kind: 'path', path: '/tmp/report.md' as AbsoluteFilePath }, ctx)

    expect(safeOpenMock).toHaveBeenCalledExactlyOnceWith('/tmp/report.md', { channel: 'file.open' })
    expect(showPathInFolderMock).toHaveBeenCalledWith('/tmp/report.md')
    expect(fileManager.open).not.toHaveBeenCalled()
    expect(fileManager.showInFolder).not.toHaveBeenCalled()
  })

  it('matches literal directory entries even when the filesystem folds case or Git ignores a note', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'note-case-'))
    try {
      await writeFile(join(dir, '.gitignore'), '*.md')
      await writeFile(join(dir, 'Existing.md'), 'Source')
      const hasEntry = (name: string) => fileHandlers['file.has_exact_entry'](join(dir, name) as AbsoluteFilePath, ctx)
      await expect(hasEntry('Existing.md')).resolves.toBe(true)
      await expect(hasEntry('Existing.MD')).resolves.toBe(false)
      if (process.platform === 'win32') await symlink(dir, join(dir, 'Linked.md'), 'junction')
      else await symlink(join(dir, 'Existing.md'), join(dir, 'Linked.md'))
      await expect(hasEntry('Linked.md')).resolves.toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('validates Notes directories through the typed file route', async () => {
    validateNotesDirectoryMock.mockReturnValueOnce(true)

    await expect(fileHandlers['file.validate_notes_directory']('/tmp/notes' as AbsoluteFilePath, ctx)).resolves.toBe(
      true
    )
    expect(validateNotesDirectoryMock).toHaveBeenCalledWith('/tmp/notes')
  })

  it('dispatches range reads for entry and path handles through file.read', async () => {
    const entryResult = { content: new Uint8Array([1, 2, 3]), mime: 'application/pdf', version }
    const pathResult = { content: new Uint8Array([4, 5]), mime: 'application/pdf', version }
    fileManager.readChunk.mockResolvedValueOnce(entryResult)
    readChunkByPathMock.mockResolvedValueOnce(pathResult)

    await expect(
      fileHandlers['file.read'](
        { handle: { kind: 'entry', entryId: ids[0] }, options: { mode: 'range', offset: 10, length: 3 } },
        ctx
      )
    ).resolves.toBe(entryResult)
    await expect(
      fileHandlers['file.read'](
        {
          handle: { kind: 'path', path: '/tmp/report.pdf' as AbsoluteFilePath },
          options: { mode: 'range', offset: 20, length: 2 }
        },
        ctx
      )
    ).resolves.toBe(pathResult)

    expect(fileManager.readChunk).toHaveBeenCalledWith(ids[0], 10, 3)
    expect(readChunkByPathMock).toHaveBeenCalledWith('/tmp/report.pdf', 20, 2)
  })

  it('delegates internal-entry batch create items to FileManager', async () => {
    const result = { succeeded: [{ id: ids[0], sourceRef: '/tmp/a.txt' }], failed: [] }
    const items = [
      { source: 'path' as const, path: '/tmp/a.txt' as AbsoluteFilePath, cleanupPolicy: 'manual' as const },
      { source: 'path' as const, path: '/tmp/b.txt' as AbsoluteFilePath, cleanupPolicy: 'manual' as const }
    ]
    fileManager.batchCreateInternalEntries.mockResolvedValue(result)

    await expect(fileHandlers['file.batch_create_internal_entries']({ items }, ctx)).resolves.toBe(result)
    expect(fileManager.batchCreateInternalEntries).toHaveBeenCalledWith(items)
  })

  it.each([undefined, true])('creates a directory tree owned by the caller window with refresh=%s', async (refresh) => {
    const created = { treeId: 't-1', revision: 0, snapshot: { kind: 'directory', path: '/tmp/ws', basename: 'ws' } }
    directoryTreeManager.create.mockResolvedValueOnce(created)

    await expect(
      fileHandlers['file.tree.create'](
        { rootPath: '/tmp/ws' as AbsoluteFilePath, options: { maxDepth: 1 }, refresh },
        windowCtx
      )
    ).resolves.toBe(created)

    expect(directoryTreeManager.create).toHaveBeenCalledWith(
      { windowId: 'win-1', webContents: senderWebContents },
      '/tmp/ws',
      { maxDepth: 1 },
      refresh
    )
  })

  it('refuses to create a directory tree for a sender that is not a managed window', async () => {
    await expect(
      fileHandlers['file.tree.create']({ rootPath: '/tmp/ws' as AbsoluteFilePath, options: undefined }, ctx)
    ).rejects.toThrow('managed window sender')
    expect(directoryTreeManager.create).not.toHaveBeenCalled()
  })

  it('maps a shutdown-in-flight create to the DIRECTORY_TREE_STOPPED code', async () => {
    directoryTreeManager.create.mockRejectedValueOnce(new DirectoryTreeStoppedError())

    // Without the code the router would normalize it to INTERNAL and the renderer
    // would toast a shutdown as a real failure.
    const error = await fileHandlers['file.tree.create'](
      { rootPath: '/tmp/ws' as AbsoluteFilePath, options: undefined },
      windowCtx
    ).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(IpcError)
    expect((error as IpcError).code).toBe(fileErrorCodes.DIRECTORY_TREE_STOPPED)
  })

  it('classifies file.tree.create EISDIR as an expected environment failure instead of file_operation_failed', async () => {
    const eisdir = Object.assign(
      new Error("EISDIR: illegal operation on a directory, watch '\\\\wsl.localhost\\Ubuntu-24.04\\repo'"),
      { code: 'EISDIR' }
    )
    directoryTreeManager.create.mockRejectedValueOnce(eisdir)

    await expect(
      fileHandlers['file.tree.create']({ rootPath: '/tmp/ws' as AbsoluteFilePath, options: undefined }, windowCtx)
    ).rejects.toBe(eisdir)

    const entry = mockMainLoggerService.error.mock.calls.at(-1)![1]
    expect(entry.operation).toBe('file.tree.create')
    expect(entry.failure).toEqual({
      source: 'environment',
      kind: 'expected',
      reason: 'eisdir',
      outcome: 'failed'
    })
    expect(getSentryLogContext(entry)).toBeUndefined()
  })

  it('delegates activate / dispose / rename with the caller as the claimed owner', async () => {
    directoryTreeManager.activateTree.mockReturnValueOnce(true)
    directoryTreeManager.rename.mockReturnValueOnce(true)

    await expect(fileHandlers['file.tree.activate']({ treeId: 't-1', revision: 3 }, windowCtx)).resolves.toBe(true)
    await expect(fileHandlers['file.tree.dispose']({ treeId: 't-1' }, windowCtx)).resolves.toBeUndefined()
    await expect(
      fileHandlers['file.tree.rename'](
        { treeId: 't-1', oldPath: '/tmp/a.md' as AbsoluteFilePath, newName: 'b.md' },
        windowCtx
      )
    ).resolves.toBe(true)

    // The manager compares this id against the consumer's owner, so a treeId alone
    // does not authorize anything.
    expect(directoryTreeManager.activateTree).toHaveBeenCalledWith('t-1', 3, senderWebContents.id)
    expect(directoryTreeManager.dispose).toHaveBeenCalledWith('t-1', senderWebContents.id)
    expect(directoryTreeManager.rename).toHaveBeenCalledWith('t-1', '/tmp/a.md', 'b.md', senderWebContents.id)
  })

  it('refuses tree follow-ups from a sender that is not a managed window', async () => {
    await expect(fileHandlers['file.tree.activate']({ treeId: 't-1', revision: 3 }, ctx)).resolves.toBe(false)
    await expect(
      fileHandlers['file.tree.rename'](
        { treeId: 't-1', oldPath: '/tmp/a.md' as AbsoluteFilePath, newName: 'b.md' },
        ctx
      )
    ).resolves.toBe(false)
    await expect(fileHandlers['file.tree.dispose']({ treeId: 't-1' }, ctx)).resolves.toBeUndefined()

    // No claimed owner means no way to authorize, so nothing reaches the manager —
    // notably `dispose` must not fall through to the unauthenticated internal path.
    expect(directoryTreeManager.activateTree).not.toHaveBeenCalled()
    expect(directoryTreeManager.rename).not.toHaveBeenCalled()
    expect(directoryTreeManager.dispose).not.toHaveBeenCalled()
  })

  it('file.save_stream routes forward owner windowId to FileSaveStreamService and enforce chunk limit', async () => {
    const { FILE_IPC_MAX_SAVE_CHUNK_BYTES, fileRequestSchemas } = await import('@shared/ipc/schemas/file')

    fileSaveStreamService.open.mockResolvedValueOnce({ streamId: 'stream-1' })
    await expect(
      fileHandlers['file.save_stream.open'](
        {
          name: 'report.csv',
          filters: [{ name: 'CSV Spreadsheet', extensions: ['csv'] }]
        },
        windowCtx
      )
    ).resolves.toEqual({ streamId: 'stream-1' })
    expect(fileSaveStreamService.open).toHaveBeenLastCalledWith('win-1', {
      name: 'report.csv',
      filters: [{ name: 'CSV Spreadsheet', extensions: ['csv'] }]
    })

    const chunk = new Uint8Array([80, 75, 3, 4])
    fileSaveStreamService.write.mockResolvedValueOnce(undefined)
    await expect(
      fileHandlers['file.save_stream.write']({ streamId: 'stream-1', chunk }, windowCtx)
    ).resolves.toBeUndefined()
    expect(fileSaveStreamService.write).toHaveBeenLastCalledWith('win-1', 'stream-1', chunk)

    fileSaveStreamService.finish.mockResolvedValueOnce('/tmp/report.csv')
    await expect(fileHandlers['file.save_stream.finish']({ streamId: 'stream-1' }, windowCtx)).resolves.toBe(
      '/tmp/report.csv'
    )
    expect(fileSaveStreamService.finish).toHaveBeenLastCalledWith('win-1', 'stream-1')

    fileSaveStreamService.abort.mockResolvedValueOnce(undefined)
    await expect(fileHandlers['file.save_stream.abort']({ streamId: 'stream-1' }, windowCtx)).resolves.toBeUndefined()
    expect(fileSaveStreamService.abort).toHaveBeenLastCalledWith('win-1', 'stream-1')

    const writeSchema = fileRequestSchemas['file.save_stream.write'].input
    expect(
      writeSchema.safeParse({ streamId: 'stream-1', chunk: new Uint8Array(FILE_IPC_MAX_SAVE_CHUNK_BYTES) }).success
    ).toBe(true)
    expect(
      writeSchema.safeParse({ streamId: 'stream-1', chunk: new Uint8Array(FILE_IPC_MAX_SAVE_CHUNK_BYTES + 1) }).success
    ).toBe(false)
  })

  it('file.save_stream rejects requests without a managed window sender', async () => {
    await expect(fileHandlers['file.save_stream.open']({ name: 'report.csv' }, ctx)).rejects.toThrow(
      'managed window sender'
    )
    await expect(
      fileHandlers['file.save_stream.write']({ streamId: 'stream-1', chunk: new Uint8Array([1]) }, ctx)
    ).rejects.toThrow('managed window sender')
    await expect(fileHandlers['file.save_stream.finish']({ streamId: 'stream-1' }, ctx)).rejects.toThrow(
      'managed window sender'
    )
    await expect(fileHandlers['file.save_stream.abort']({ streamId: 'stream-1' }, ctx)).rejects.toThrow(
      'managed window sender'
    )
  })
})

describe('file.get_heif_rendition', () => {
  it('rejects remote, relative, malformed and option-bearing sources at the IPC schema', () => {
    const schema = fileRequestSchemas['file.get_heif_rendition'].input
    for (const source of [
      { kind: 'path', path: 'relative.heic' },
      { kind: 'url', url: 'https://a/photo.heic' },
      { kind: 'entry', entryId: 'invalid' },
      { kind: 'bytes', content: new Uint8Array(), quality: 80 }
    ]) {
      expect(schema.safeParse({ source }).success).toBe(false)
    }
  })
  it.each([
    'HEIF_INVALID',
    'HEIF_UNAVAILABLE',
    'HEIF_TOO_LARGE',
    'HEIF_TIMEOUT',
    'HEIF_BUSY',
    'HEIF_READ_FAILED'
  ] as const)('preserves the service %s code and structured data', async (key) => {
    const error = new IpcError(
      fileErrorCodes[key],
      undefined,
      key === 'HEIF_TOO_LARGE' ? { limit: 'pixels' } : undefined
    )
    appGetMock.mockReturnValueOnce({
      getRendition: async () => {
        throw error
      }
    })
    await expect(
      fileHandlers['file.get_heif_rendition'](
        { source: { kind: 'bytes', content: new Uint8Array() } },
        {
          senderId: null
        }
      )
    ).rejects.toEqual(error)
  })
})
