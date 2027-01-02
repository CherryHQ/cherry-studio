import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ToolLauncherApi } from '@renderer/components/composer/tools/types'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import { type FileMetadata } from '@renderer/types/file'
import { filterSupportedFiles } from '@renderer/utils/file'
import { FILE_TYPE } from '@shared/types/file'
import { textExts } from '@shared/utils/file'

import { AttachmentToolRuntime } from '../AttachmentButton'

vi.mock('@renderer/utils/file', () => ({
  filterSupportedFiles: vi.fn(async (files) => files)
}))

const createLauncherApi = (): ToolLauncherApi => ({
  registerLaunchers: vi.fn(() => vi.fn())
})
import { installSyncRafMock } from '../../../../../../../tests/__mocks__/requestAnimationFrame'
let restoreRequestAnimationFrame: (() => void) | undefined
const selectedFile: FileMetadata = {
  id: 'selected',
  path: '/tmp/report.txt',
  name: 'report.txt',
  origin_name: 'report.txt',
  ext: '.txt',
  size: 12,
  type: FILE_TYPE.TEXT,
  created_at: '2026-06-26T00:00:00.000Z',
  count: 1
}

describe('AttachmentToolRuntime', () => {
  beforeAll(async () => {
    const originalLanguage = i18n.language
    await i18n.changeLanguage('en-US')
    return async () => {
      await i18n.changeLanguage(originalLanguage)
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    window.api = {
      ...window.api,
      file: {
        ...window.api?.file,
        select: vi.fn(async () => [selectedFile])
      }
    }
    restoreRequestAnimationFrame = installSyncRafMock()
  })

  afterEach(() => {
    restoreRequestAnimationFrame?.()
    restoreRequestAnimationFrame = undefined
  })

  it.each([
    [1, '1 file is not supported'],
    [2, '2 files are not supported']
  ])('reports unsupported picker files for count %i', async (count, message) => {
    const launcher = createLauncherApi()
    const setFiles = vi.fn()
    const videos = Array.from({ length: count }, (_, i) => ({
      ...selectedFile,
      id: String(i),
      name: `clip-${i}.mp4`,
      origin_name: `clip-${i}.mp4`,
      path: `/tmp/clip-${i}.mp4`,
      ext: '.mp4',
      type: FILE_TYPE.VIDEO
    }))
    vi.mocked(window.api.file.select).mockResolvedValueOnce(videos)
    vi.mocked(filterSupportedFiles).mockResolvedValueOnce([])

    render(
      <AttachmentToolRuntime
        launcher={launcher}
        couldAddImageFile
        extensions={textExts}
        files={[]}
        setFiles={setFiles}
      />
    )
    const [attachmentLauncher] = vi.mocked(launcher.registerLaunchers).mock.calls[0][0]
    await act(async () => {
      attachmentLauncher.action?.({ source: 'popover', quickPanel: {} as never })
    })

    expect(toast.info).toHaveBeenCalledWith(message)
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('appends selected files with a functional state update', async () => {
    const launcher = createLauncherApi()
    const setFiles = vi.fn()

    render(
      <AttachmentToolRuntime
        launcher={launcher}
        couldAddImageFile
        extensions={['.txt']}
        files={[]}
        setFiles={setFiles}
      />
    )

    await waitFor(() => expect(launcher.registerLaunchers).toHaveBeenCalled())

    const [attachmentLauncher] = vi.mocked(launcher.registerLaunchers).mock.calls[0][0]
    await act(async () => {
      attachmentLauncher.action?.({ source: 'popover', quickPanel: {} as never })
    })

    expect(setFiles).toHaveBeenCalledWith(expect.any(Function))

    const appendFiles = setFiles.mock.calls[0][0]
    expect(
      appendFiles([
        {
          fileTokenSourceId: 'existing',
          path: '/tmp/existing.txt',
          name: 'existing.txt',
          origin_name: 'existing.txt',
          ext: '.txt',
          size: 1,
          type: FILE_TYPE.TEXT
        }
      ])
    ).toEqual([
      expect.objectContaining({ fileTokenSourceId: 'existing', path: '/tmp/existing.txt' }),
      expect.objectContaining({ path: selectedFile.path, name: selectedFile.name })
    ])
  })

  it('opens the picker again after a file selection fails', async () => {
    const launcher = createLauncherApi()
    const setFiles = vi.fn()
    vi.mocked(window.api.file.select).mockRejectedValueOnce(new Error('Selected file is no longer available'))

    render(
      <AttachmentToolRuntime
        launcher={launcher}
        couldAddImageFile
        extensions={['.txt']}
        files={[]}
        setFiles={setFiles}
      />
    )

    const clickAttachment = async () => {
      const [attachmentLauncher] = vi.mocked(launcher.registerLaunchers).mock.lastCall![0]
      await act(async () => {
        attachmentLauncher.action?.({ source: 'popover', quickPanel: {} as never })
      })
    }

    await clickAttachment()
    expect(toast.error).toHaveBeenCalledWith(i18n.t('chat.input.file_error'))
    expect(setFiles).not.toHaveBeenCalled()

    await clickAttachment()
    expect(window.api.file.select).toHaveBeenCalledTimes(2)
    expect(setFiles).toHaveBeenCalledTimes(1)
    expect(setFiles.mock.calls[0][0]([])).toEqual([expect.objectContaining({ path: selectedFile.path })])
  })

  it('restores composer focus after the file picker closes', async () => {
    const launcher = createLauncherApi()
    const inputAdapter = {
      getText: vi.fn(() => ''),
      insertText: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }

    render(
      <AttachmentToolRuntime
        launcher={launcher}
        couldAddImageFile
        extensions={['.txt']}
        files={[]}
        setFiles={vi.fn()}
      />
    )

    await waitFor(() => expect(launcher.registerLaunchers).toHaveBeenCalled())

    const [attachmentLauncher] = vi.mocked(launcher.registerLaunchers).mock.calls[0][0]
    await act(async () => {
      attachmentLauncher.action?.({ inputAdapter, source: 'popover', quickPanel: {} as never })
    })

    expect(inputAdapter.focus).toHaveBeenCalledTimes(1)
  })

  it('ignores picker results when setFiles changes scope while the file dialog is open', async () => {
    const launcher = createLauncherApi()
    let resolvePicker!: (files: FileMetadata[]) => void
    vi.mocked(window.api.file.select).mockReturnValueOnce(
      new Promise<FileMetadata[]>((resolve) => {
        resolvePicker = resolve
      })
    )
    const setFilesA = vi.fn()
    const setFilesB = vi.fn()
    const inputAdapter = {
      getText: vi.fn(() => ''),
      insertText: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }

    const view = render(
      <AttachmentToolRuntime
        launcher={launcher}
        couldAddImageFile
        extensions={['.txt']}
        files={[]}
        setFiles={setFilesA}
      />
    )
    await waitFor(() => expect(launcher.registerLaunchers).toHaveBeenCalled())
    const [attachmentLauncher] = vi.mocked(launcher.registerLaunchers).mock.calls[0][0]

    act(() => {
      attachmentLauncher.action?.({ inputAdapter, source: 'popover', quickPanel: {} as never })
    })

    // Switch session scope before OS file dialog resolves.
    view.rerender(
      <AttachmentToolRuntime
        launcher={launcher}
        couldAddImageFile
        extensions={['.txt']}
        files={[]}
        setFiles={setFilesB}
      />
    )

    await act(async () => {
      resolvePicker([selectedFile])
      await Promise.resolve()
    })

    expect(setFilesA).not.toHaveBeenCalled()
    expect(setFilesB).not.toHaveBeenCalled()
    expect(inputAdapter.focus).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })
})
