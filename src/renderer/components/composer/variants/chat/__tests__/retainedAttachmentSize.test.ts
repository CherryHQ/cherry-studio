import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FILE_TYPE } from '@shared/types/file'

import { resolveAttachmentsForValidation, resolveRetainedFilePartSize } from '../retainedAttachmentSize'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))

const entryId = '0fd40559-740b-4903-9267-ed3c9d57694e'
const part = {
  type: 'file' as const,
  mediaType: 'audio/wav',
  url: 'file:///tmp/my%20clip.wav',
  providerMetadata: { cherry: { fileEntryId: entryId } }
}
const metadata = { kind: 'file', size: 40_320_044 }
const pathHandle = { kind: 'path', path: '/tmp/my clip.wav' }

beforeEach(() => {
  request.mockReset().mockResolvedValue(metadata)
})

describe('resolveRetainedFilePartSize', () => {
  it('prefers the managed entry over a stale path', async () => {
    expect(await resolveRetainedFilePartSize(part)).toBe(metadata.size)
    expect(request).toHaveBeenCalledExactlyOnceWith('file.get_metadata', { kind: 'entry', entryId })
  })

  it.each(['missing', 'unreadable'])('rescues a %s entry using the decoded local path', async (reason) => {
    if (reason === 'missing') request.mockResolvedValueOnce(null)
    else request.mockRejectedValueOnce(new Error('unreadable'))
    expect(await resolveRetainedFilePartSize(part)).toBe(metadata.size)
    expect(request).toHaveBeenLastCalledWith('file.get_metadata', pathHandle)
  })

  it('keeps legacy non-UUID identifiers out of IPC', async () => {
    const legacy = { ...part, providerMetadata: { cherry: { fileEntryId: 'entry-1' } } }
    expect(await resolveRetainedFilePartSize(legacy)).toBe(metadata.size)
    expect(request).toHaveBeenCalledExactlyOnceWith('file.get_metadata', pathHandle)
  })

  const inlinePart = { ...part, url: 'data:audio/wav;base64,YQ==' }

  it('uses the oversized managed WAV even when the inline audio is small', async () => {
    expect(await resolveRetainedFilePartSize(inlinePart)).toBe(metadata.size)
    expect(request).toHaveBeenCalledExactlyOnceWith('file.get_metadata', { kind: 'entry', entryId })
  })

  it('uses the small managed WAV even when the inline audio exceeds the Astra limit', async () => {
    request.mockResolvedValueOnce({ ...metadata, size: 1024 })
    const url = 'data:audio/wav;base64,' + 'AAAA'.repeat(39_321_576 / 3 + 1)
    expect(await resolveRetainedFilePartSize({ ...part, url })).toBe(1024)
    expect(request).toHaveBeenCalledExactlyOnceWith('file.get_metadata', { kind: 'entry', entryId })
  })

  it.each(['missing', 'unreadable'])('does not use inline audio for a %s managed entry', async (reason) => {
    if (reason === 'missing') request.mockResolvedValueOnce(null)
    else request.mockRejectedValueOnce(new Error('unreadable'))
    expect(await resolveRetainedFilePartSize(inlinePart)).toBeUndefined()
    expect(request).toHaveBeenCalledExactlyOnceWith('file.get_metadata', { kind: 'entry', entryId })
  })

  it('does not use inline audio or query IPC for a legacy entry ID', async () => {
    const legacy = { ...inlinePart, providerMetadata: { cherry: { fileEntryId: 'entry-1' } } }
    expect(await resolveRetainedFilePartSize(legacy)).toBeUndefined()
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    ['data:audio/wav;base64,YQ==', 1],
    ['data:audio/wav;base64,YWI=', 2],
    ['data:audio/wav;base64,YWJj', 3],
    ['data:audio/wav,%00%FF,é', 5]
  ] as const)('counts inline bytes for %s without IPC', async (url, bytes) => {
    expect(await resolveRetainedFilePartSize({ type: 'file', mediaType: 'audio/wav', url })).toBe(bytes)
    expect(request).not.toHaveBeenCalled()
  })

  it('leaves the size unknown when neither handle resolves to a file', async () => {
    request.mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce({ kind: 'directory', size: 4096 })
    expect(await resolveRetainedFilePartSize(part)).toBeUndefined()
    expect(
      await resolveRetainedFilePartSize({ type: 'file', mediaType: 'audio/wav', url: 'https://example.org/a.wav' })
    ).toBeUndefined()
    expect(request).toHaveBeenCalledTimes(2)
  })
})

it('resolves only retained files with a missing size and a size limit without changing the draft', async () => {
  const file = {
    fileTokenSourceId: 'clip',
    name: 'clip.wav',
    origin_name: 'clip.wav',
    ext: '.wav',
    size: 0,
    type: FILE_TYPE.AUDIO
  }
  const files = [
    file,
    { ...file, fileTokenSourceId: 'new' },
    { ...file, fileTokenSourceId: 'known', size: 123 },
    { ...file, fileTokenSourceId: 'other', ext: '.txt' },
    { ...file, fileTokenSourceId: 'blocked', ext: '.mp4' }
  ]
  const originals = new Map(['clip', 'known', 'other', 'blocked'].map((id) => ['file:' + id, part]))
  const resolved = await resolveAttachmentsForValidation(
    files,
    originals,
    ({ ext, size }) => ext === '.txt' || (ext === '.wav' && size <= 1024)
  )
  expect(resolved.map((item) => item.size)).toEqual([metadata.size, 0, 123, 0, 0])
  expect(file.size).toBe(0)
  expect(request).toHaveBeenCalledTimes(1)
})
