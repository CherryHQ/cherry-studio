import { act, renderHook } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import type { FileMetadata } from '@renderer/types/file'
import { FILE_TYPE } from '@shared/types/file'
import { textExts } from '@shared/utils/file'

import { useFiles } from '../useFiles'

describe('useFiles', () => {
  beforeAll(async () => {
    const originalFileApi = window.api.file
    const originalLanguage = i18n.language
    await i18n.changeLanguage('en-US')
    return async () => {
      window.api.file = originalFileApi
      await i18n.changeLanguage(originalLanguage)
    }
  })

  it.each([
    [1, '1 file is not supported'],
    [2, '2 files are not supported']
  ])('keeps the text file and reports rejected videos for count %i', async (count, message) => {
    const document: FileMetadata = {
      id: 'report',
      path: '/tmp/report.txt',
      name: 'report.txt',
      origin_name: 'report.txt',
      ext: '.txt',
      type: FILE_TYPE.TEXT,
      size: 12,
      created_at: '2026-06-26T00:00:00.000Z',
      count: 1
    }
    const videos = Array.from({ length: count }, (_, i) => ({
      ...document,
      id: String(i),
      name: `clip-${i}.mp4`,
      origin_name: `clip-${i}.mp4`,
      path: `/tmp/clip-${i}.mp4`,
      ext: '.mp4',
      type: FILE_TYPE.VIDEO
    }))
    window.api.file = { ...window.api.file, select: vi.fn(async () => [document, ...videos]) }
    const { result } = renderHook(() => useFiles({ extensions: textExts }))

    await act(async () => {
      expect(await result.current.onSelectFile({})).toEqual([document])
    })

    expect(result.current.files).toEqual([document])
    expect(toast.info).toHaveBeenCalledWith(message)
  })
})
