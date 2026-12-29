import { Blob as NodeBlob } from 'node:buffer'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { COMPOSER_FILE_KIND } from '@renderer/types/file'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { createInternalEntryInputSchema } from '@shared/ipc/schemas/file'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'

import { buildFilePartsForAttachments } from '../buildFileParts'

const mocks = vi.hoisted(() => ({ request: vi.fn(), createInternalEntry: vi.fn(), getPhysicalPath: vi.fn() }))
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, ...args: unknown[]) => {
      if (route === 'file.create_internal_entry') return mocks.createInternalEntry(...args)
      if (route === 'file.get_physical_path') return mocks.getPhysicalPath(...args)
      return mocks.request(route, ...args)
    }
  }
}))

const attachment = (overrides: Partial<ComposerAttachment> = {}): ComposerAttachment => ({
  fileTokenSourceId: 'source-1',
  path: '/tmp/image.png' as AbsoluteFilePath,
  name: 'image.png',
  origin_name: 'image.png',
  ext: '.png',
  size: 1,
  type: FILE_TYPE.IMAGE,
  ...overrides
})

describe('buildFilePartsForAttachments', () => {
  beforeEach(() => {
    mocks.createInternalEntry.mockReset().mockImplementation(async () => ({ id: 'fe-1', ext: 'png' }))
    mocks.getPhysicalPath.mockReset().mockImplementation(async () => '/p/fe-1.png')
    mocks.request.mockReset()
    mocks.request.mockResolvedValue({ kind: 'file', mime: 'image/png', size: 1, mtime: 0 })
  })

  it('creates the FileEntry at send time and emits a file:// url + file identities + the disk MIME', async () => {
    const [part] = await buildFilePartsForAttachments([attachment()])

    expect(mocks.createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: '/tmp/image.png',
      cleanupPolicy: 'delete_when_unreferenced'
    })
    expect(mocks.getPhysicalPath).toHaveBeenCalledWith({ id: 'fe-1' })
    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path: '/p/fe-1.png' })
    expect(part).toEqual({
      type: 'file',
      url: 'file:///p/fe-1.png',
      mediaType: 'image/png',
      filename: 'image.png',
      providerMetadata: {
        cherry: { fileEntryId: 'fe-1', fileTokenSourceId: 'source-1', originalPath: '/tmp/image.png' }
      }
    })
  })

  it('persists a received image from its owned Blob without a temporary path', async () => {
    const bytes = new Uint8Array([137, 80, 78, 71])
    const blob = new NodeBlob([bytes], { type: 'image/png' }) as Blob
    const [part] = await buildFilePartsForAttachments([attachment({ path: undefined, blob })])
    expect(mocks.createInternalEntry).toHaveBeenCalledWith({
      source: 'bytes',
      data: bytes,
      name: 'image.png',
      ext: 'png',
      cleanupPolicy: 'delete_when_unreferenced'
    })
    expect(() => createInternalEntryInputSchema.parse(mocks.createInternalEntry.mock.calls[0][0])).not.toThrow()
    expect(part.url).toBe('file:///p/fe-1.png')
    expect(part.providerMetadata?.cherry?.fileTokenSourceId).toBe('source-1')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes)
  })

  it('uses the real MIME from getMetadata for documents (not octet-stream)', async () => {
    mocks.createInternalEntry.mockResolvedValueOnce({ id: 'fe-3', ext: 'pdf' })
    mocks.getPhysicalPath.mockResolvedValueOnce('/p/fe-3.pdf')
    mocks.request.mockResolvedValueOnce({ kind: 'file', mime: 'application/pdf', size: 1, mtime: 0 })

    const [part] = await buildFilePartsForAttachments([
      attachment({
        path: '/tmp/report.pdf' as AbsoluteFilePath,
        name: 'report.pdf',
        origin_name: 'report.pdf',
        ext: '.pdf',
        type: FILE_TYPE.DOCUMENT
      })
    ])

    expect(part.mediaType).toBe('application/pdf')
    expect(part.url).toBe('file:///p/fe-3.pdf')
  })

  it('formats Windows physical paths as valid file URLs', async () => {
    mocks.getPhysicalPath.mockResolvedValueOnce('C:\\Users\\Test User\\fe-1.png')

    const [part] = await buildFilePartsForAttachments([attachment()])

    expect(part.url).toBe('file:///C:/Users/Test%20User/fe-1.png')
  })
  it('throws when metadata is unreadable (null) for the freshly created file', async () => {
    mocks.request.mockResolvedValueOnce(null)
    await expect(buildFilePartsForAttachments([attachment()])).rejects.toThrow(/Failed to read metadata/)
  })

  it('rejects a batch containing a path-less attachment BEFORE creating any entry', async () => {
    // `ComposerAttachment.path` is branded, so a malformed path cannot reach here
    // at all; what remains is an ABSENT path (the message-editing round-trip).
    // The whole batch must be screened before the first `createInternalEntry`:
    // that call copies bytes and inserts a row, and neither orphan sweep reclaims
    // the result, so a half-run batch would leave permanent residue that every
    // retry duplicates.
    const goodAttachment = attachment()
    const pathlessAttachment = attachment({ path: undefined, name: 'from-edit.png' })

    await expect(buildFilePartsForAttachments([goodAttachment, pathlessAttachment])).rejects.toThrow(/no file path/i)
    expect(mocks.createInternalEntry).not.toHaveBeenCalled()
  })

  it('keeps the safe pasted-text marker on the sent file part', async () => {
    const [part] = await buildFilePartsForAttachments([
      attachment({
        composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT,
        path: '/tmp/pasted_text.txt' as AbsoluteFilePath,
        name: 'pasted_text.txt',
        origin_name: 'Pasted text.txt',
        ext: '.txt',
        type: FILE_TYPE.TEXT
      })
    ])

    expect(part.providerMetadata?.cherry).toEqual({
      fileEntryId: 'fe-1',
      fileTokenSourceId: 'source-1',
      originalPath: '/tmp/pasted_text.txt',
      composerFileKind: 'pasted-text'
    })
  })

  it('reuses prePublishedPart verbatim without creating a duplicate internal file entry', async () => {
    const prePublishedPart = {
      type: 'file' as const,
      url: 'file:///internal/remote-1.txt',
      mediaType: 'text/plain',
      filename: 'remote.txt',
      providerMetadata: { cherry: { fileEntryId: 'remote-1' } }
    }
    const [part] = await buildFilePartsForAttachments([
      attachment({ path: undefined, name: 'remote.txt', prePublishedPart })
    ])

    expect(part).toEqual(prePublishedPart)
    expect(mocks.createInternalEntry).not.toHaveBeenCalled()
  })
})
