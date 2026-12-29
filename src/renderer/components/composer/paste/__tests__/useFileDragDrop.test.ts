import { act, renderHook } from '@testing-library/react'
import type { TFunction } from 'i18next'
import type React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import { anyFileExt } from '@renderer/utils/file'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { FILE_TYPE } from '@shared/types/file'

import { getSingleDroppedPathFromText, useFileDragDrop } from '../useFileDragDrop'

vi.mock('@renderer/services/toast', () => ({
  toast: {
    info: vi.fn(),
    error: vi.fn()
  }
}))

const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request } }))

const fileApi = {
  getPathForFile: vi.fn()
}
const t = ((key: string) => key) as TFunction

const fileMetadata = {
  kind: 'file',
  type: FILE_TYPE.TEXT,
  size: 12,
  createdAt: 0,
  modifiedAt: 0,
  mime: 'text/markdown'
}
const directoryMetadata = { kind: 'directory', size: 0, createdAt: 0, modifiedAt: 0 }

function createDropEvent(text: string, files: File[] = []) {
  return {
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    dataTransfer: {
      files,
      items: [],
      getData: vi.fn((type: string) => (type === 'text' ? text : ''))
    }
  } as unknown as React.DragEvent<HTMLDivElement>
}

describe('useFileDragDrop', () => {
  beforeEach(() => {
    fileApi.getPathForFile.mockReset()
    mocks.request.mockReset()
    vi.mocked(toast.info).mockReset()
    vi.mocked(toast.error).mockReset()
    Object.defineProperty(window, 'api', {
      value: {
        file: fileApi
      },
      configurable: true
    })
  })

  it.each([
    [1, '1 file is not supported'],
    [2, '2 files are not supported']
  ])('rejects dropped videos with the correct message for count %i', async (count, message) => {
    const setFiles = vi.fn()
    const videos = Array.from({ length: count }, (_, i) => new File([], `clip-${i}.mp4`, { type: 'video/mp4' }))
    fileApi.getPathForFile.mockImplementation((file: File) => `/tmp/${file.name}`)
    mocks.request.mockResolvedValue({ ...fileMetadata, type: FILE_TYPE.VIDEO, mime: 'video/mp4' })
    const { result } = renderHook(() =>
      useFileDragDrop({ supportedExts: ['.md'], setFiles, enabled: true, t: i18n.getFixedT('en-US') })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent('', videos))
    })

    expect(setFiles).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith(message)
  })

  it('extracts a single local path from dropped text', () => {
    expect(getSingleDroppedPathFromText('  /Users/jd/Notes/a.md  ')).toBe('/Users/jd/Notes/a.md')
    expect(getSingleDroppedPathFromText('"file:///Users/jd/Notes/a.md"')).toBe('/Users/jd/Notes/a.md')
    expect(getSingleDroppedPathFromText('plain text')).toBeNull()
    expect(getSingleDroppedPathFromText('/tmp/a.md\n/tmp/b.md')).toBeNull()
  })

  it('turns a dropped file path text into a composer attachment', async () => {
    const path = '/Users/jd/Notes/a.md'
    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    mocks.request.mockResolvedValue(fileMetadata)

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md'],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent(path))
    })

    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path })
    expect(setFiles).toHaveBeenCalledTimes(1)
    expect(files).toEqual([expect.objectContaining({ path, origin_name: 'a.md' })])
    expect(onTextDropped).not.toHaveBeenCalled()
    expect(onFolderPathDropped).not.toHaveBeenCalled()
  })

  it('prefers DataTransfer files over a text path', async () => {
    const path = '/Users/jd/Finder/finder.md'
    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    const nativeFile = { name: 'finder.md' } as File
    fileApi.getPathForFile.mockReturnValue(path)
    mocks.request.mockResolvedValue(fileMetadata)

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md'],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent('/Users/jd/Notes', [nativeFile]))
    })

    expect(fileApi.getPathForFile).toHaveBeenCalledWith(nativeFile)
    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path })
    expect(files).toEqual([expect.objectContaining({ path, origin_name: 'finder.md' })])
    expect(onTextDropped).not.toHaveBeenCalled()
    expect(onFolderPathDropped).not.toHaveBeenCalled()
  })

  it('turns a DataTransfer directory into a folder token callback', async () => {
    const path = '/Users/jd/Notes/Project Notes'
    const setFiles = vi.fn()
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    const nativeFile = { name: 'Project Notes' } as File
    fileApi.getPathForFile.mockReturnValue(path)
    mocks.request.mockResolvedValue(directoryMetadata)

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md'],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent('/Users/jd/Notes/Project Notes', [nativeFile]))
    })

    expect(fileApi.getPathForFile).toHaveBeenCalledWith(nativeFile)
    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path })
    expect(onFolderPathDropped).toHaveBeenCalledWith(path)
    expect(setFiles).not.toHaveBeenCalled()
    expect(onTextDropped).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('handles mixed DataTransfer files and directories', async () => {
    const filePath = '/Users/jd/Finder/finder.md'
    const directoryPath = '/Users/jd/Notes/Project Notes'
    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    const nativeFile = { name: 'finder.md' } as File
    const nativeDirectory = { name: 'Project Notes' } as File
    fileApi.getPathForFile.mockImplementation((item: File) => (item === nativeFile ? filePath : directoryPath))
    mocks.request.mockImplementation((_route: string, handle: { path: string }) =>
      Promise.resolve(handle.path === directoryPath ? directoryMetadata : fileMetadata)
    )

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md'],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent('/Users/jd/Notes', [nativeFile, nativeDirectory]))
    })

    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path: filePath })
    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path: directoryPath })
    expect(onFolderPathDropped).toHaveBeenCalledWith(directoryPath)
    expect(files).toEqual([expect.objectContaining({ path: filePath, origin_name: 'finder.md' })])
    expect(onTextDropped).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('turns a dropped directory path text into a folder token callback', async () => {
    const path = '/Users/jd/Notes'
    const setFiles = vi.fn()
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    mocks.request.mockResolvedValue(directoryMetadata)

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md'],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent(path))
    })

    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path })
    expect(onFolderPathDropped).toHaveBeenCalledWith(path)
    expect(setFiles).not.toHaveBeenCalled()
    expect(onTextDropped).not.toHaveBeenCalled()
  })

  it('keeps non-path dropped text as text', async () => {
    const setFiles = vi.fn()
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md'],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent('plain text'))
    })

    expect(mocks.request).not.toHaveBeenCalled()
    expect(onTextDropped).toHaveBeenCalledWith('plain text')
    expect(onFolderPathDropped).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('keeps missing URL-like text as text when the path does not resolve', async () => {
    const path = '/api/v1/users'
    const setFiles = vi.fn()
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    mocks.request.mockResolvedValue(null)

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md'],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent(path))
    })

    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path })
    expect(onTextDropped).toHaveBeenCalledWith(path)
    expect(onFolderPathDropped).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('shows the unsupported-file toast only after a dropped path resolves to a file', async () => {
    const path = '/Users/jd/Notes/archive.bin'
    const setFiles = vi.fn()
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    mocks.request.mockResolvedValue({ ...fileMetadata, type: FILE_TYPE.OTHER })

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md'],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent(path))
    })

    expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path })
    expect(toast.info).toHaveBeenCalledWith('chat.input.file_not_supported')
    expect(toast.error).not.toHaveBeenCalled()
    expect(onTextDropped).not.toHaveBeenCalled()
    expect(onFolderPathDropped).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('attaches an unlisted binary format when the surface declares the wildcard', async () => {
    // The agent composer's shape: it only ever hands the path to the agent, so a
    // format no modality catalog lists must still attach instead of being refused.
    const path = '/Users/jd/Models/weights.onnx'
    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    mocks.request.mockResolvedValue({ ...fileMetadata, type: FILE_TYPE.OTHER })

    const { result } = renderHook(() =>
      useFileDragDrop({
        supportedExts: ['.md', anyFileExt],
        setFiles,
        onTextDropped,
        onFolderPathDropped,
        enabled: true,
        t
      })
    )

    await act(async () => {
      await result.current.handleDrop?.(createDropEvent(path))
    })

    expect(files).toEqual([expect.objectContaining({ path, origin_name: 'weights.onnx' })])
    expect(toast.info).not.toHaveBeenCalled()
    expect(onTextDropped).not.toHaveBeenCalled()
  })

  it('drops pending attachments and toasts when setFiles changes scope while metadata is in flight', async () => {
    const path = '/Users/jd/Finder/pending.md'
    let resolveMetadata!: (value: typeof fileMetadata) => void
    const pendingMetadata = new Promise<typeof fileMetadata>((resolve) => {
      resolveMetadata = resolve
    })
    const setFilesA = vi.fn()
    const setFilesB = vi.fn()
    const onTextDropped = vi.fn()
    const onFolderPathDropped = vi.fn()
    const nativeFile = { name: 'pending.md' } as File
    fileApi.getPathForFile.mockReturnValue(path)
    mocks.request.mockReturnValueOnce(pendingMetadata)

    const { result, rerender } = renderHook(
      ({ setFiles }) =>
        useFileDragDrop({
          supportedExts: ['.md'],
          setFiles,
          onTextDropped,
          onFolderPathDropped,
          enabled: true,
          t
        }),
      { initialProps: { setFiles: setFilesA } }
    )

    let dropPromise!: Promise<void>
    act(() => {
      dropPromise = Promise.resolve(result.current.handleDrop?.(createDropEvent('/Users/jd/Notes', [nativeFile])))
    })

    // Switch session scope before file metadata resolves.
    rerender({ setFiles: setFilesB })

    await act(async () => {
      resolveMetadata(fileMetadata)
      await dropPromise
    })

    expect(setFilesA).not.toHaveBeenCalled()
    expect(setFilesB).not.toHaveBeenCalled()
    expect(onFolderPathDropped).not.toHaveBeenCalled()
    expect(onTextDropped).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })
})
