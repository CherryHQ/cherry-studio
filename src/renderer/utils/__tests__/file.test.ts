import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  anyFileExt,
  excludeFileExt,
  formatAttachmentFileSize,
  formatFileSize,
  getFileDirectory,
  getFileExtension,
  getFileMetadataByPath,
  isBrowserPreviewableImageExt,
  isBrowserPreviewableImageMediaType,
  isSupportedExtension,
  isSupportedFile,
  removeFileExtension,
  removeSpecialCharactersForFileName
} from '../file'

const mocks = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request } }))

beforeEach(() => {
  mocks.request.mockReset()
  mocks.request.mockResolvedValue({ kind: 'file', type: 'other' })
})

describe('file', () => {
  describe('getFileDirectory', () => {
    it('should return directory path for normal file path', () => {
      // 验证普通文件路径的目录提取
      const filePath = 'path/to/file.txt'
      const result = getFileDirectory(filePath)
      expect(result).toBe('path/to')
    })

    it('should return empty string for file without directory', () => {
      // 验证没有目录的文件路径
      const filePath = 'file.txt'
      const result = getFileDirectory(filePath)
      expect(result).toBe('')
    })

    it('should handle absolute path correctly', () => {
      // 验证绝对路径的目录提取
      const filePath = '/root/path/to/file.txt'
      const result = getFileDirectory(filePath)
      expect(result).toBe('/root/path/to')
    })

    it('should handle empty string input', () => {
      // 验证空字符串输入的边界情况
      const filePath = ''
      const result = getFileDirectory(filePath)
      expect(result).toBe('')
    })
  })

  describe('getFileExtension', () => {
    it('should return lowercase extension for normal file', () => {
      // 验证普通文件的扩展名提取
      const filePath = 'document.pdf'
      const result = getFileExtension(filePath)
      expect(result).toBe('.pdf')
    })

    it('should convert uppercase extension to lowercase', () => {
      // 验证大写扩展名转换为小写
      const filePath = 'image.PNG'
      const result = getFileExtension(filePath)
      expect(result).toBe('.png')
    })

    it('should return dot only for file without extension', () => {
      // 验证没有扩展名的文件
      const filePath = 'noextension'
      const result = getFileExtension(filePath)
      expect(result).toBe('.')
    })

    it.each(['/work/v2.1/README', 'C:\\work\\v2.1\\README'])(
      'treats %s as extensionless even when its parent directory contains a dot',
      (filePath) => {
        expect(getFileExtension(filePath)).toBe('.')
      }
    )

    it('should handle hidden files with extension', () => {
      // 验证带有扩展名的隐藏文件
      const filePath = '.config.json'
      const result = getFileExtension(filePath)
      expect(result).toBe('.json')
    })

    it('should handle empty string input', () => {
      // 验证空字符串输入的边界情况
      const filePath = ''
      const result = getFileExtension(filePath)
      expect(result).toBe('.')
    })
  })

  describe('removeFileExtension', () => {
    it('should strip a plain extension', () => {
      expect(removeFileExtension('document.pdf')).toBe('document')
      expect(removeFileExtension('archive.tar.gz')).toBe('archive.tar')
      expect(removeFileExtension('noextension')).toBe('noextension')
    })

    it('should keep a leading-dot file name intact', () => {
      // A leading dot starts a hidden file name, not an extension — stripping it
      // used to yield an empty string as the pasted attachment's origin_name.
      expect(removeFileExtension('.env')).toBe('.env')
      expect(removeFileExtension('.gitignore')).toBe('.gitignore')
      expect(removeFileExtension('.config.json')).toBe('.config')
    })

    it('should only consider the base name when the path has dots in directories', () => {
      expect(removeFileExtension('/srv/app.d/file')).toBe('/srv/app.d/file')
      expect(removeFileExtension('/home/john.doe/notes')).toBe('/home/john.doe/notes')
      expect(removeFileExtension('C:\\dir.x\\name')).toBe('C:\\dir.x\\name')
    })
  })

  describe('formatAttachmentFileSize', () => {
    it.each([null, undefined, Number.NaN, Number.POSITIVE_INFINITY])('handles unavailable sizes (%s)', (size) => {
      expect(formatAttachmentFileSize(size)).toBe('—')
    })

    it.each([
      [500, '500 B'],
      [1023, '1023 B'],
      [1024, '1.0 KiB (1,024 B)'],
      [1024 ** 2 - 513, '1023 KiB (1,048,063 B)'],
      [1024 ** 2 - 512, '1.0 MiB (1,048,064 B)'],
      [1024 ** 3, '1.0 GiB (1,073,741,824 B)'],
      [1024 ** 4, '1.0 TiB (1,099,511,627,776 B)']
    ])('labels %i bytes with the corresponding binary unit', (size, expected) => {
      expect(formatAttachmentFileSize(size)).toBe(expected)
    })

    it.each([
      [39_321_576, '37 MiB (39,321,576 B)'],
      [39_321_577, '37 MiB (39,321,577 B)'],
      [39_321_600, '38 MiB (39,321,600 B)'],
      [40_000_000, '38 MiB (40,000,000 B)']
    ])('preserves %i bytes across MiB rounding', (size, expected) => {
      expect(formatAttachmentFileSize(size, 'en-US')).toBe(expected)
    })

    it.each([
      [1536, 'de-DE', '1,5 KiB (1.536 B)'],
      [1536, 'fr-FR', '1,5 KiB (1\u202f536 B)'],
      [1024 ** 2, 'de-DE', '1,0 MiB (1.048.576 B)'],
      [40_000_000, 'de-DE', '38 MiB (40.000.000 B)']
    ])('formats both values for %i bytes in %s', (size, locale, expected) => {
      expect(formatAttachmentFileSize(size, locale)).toBe(expected)
    })
  })

  describe('formatFileSize', () => {
    it('renders missing or non-finite sizes as a dash', () => {
      expect(formatFileSize(null)).toBe('—')
      expect(formatFileSize(undefined)).toBe('—')
      expect(formatFileSize(Number.NaN)).toBe('—')
      expect(formatFileSize(Number.POSITIVE_INFINITY)).toBe('—')
    })

    it('keeps sizes below 1 KB in bytes', () => {
      expect(formatFileSize(0)).toBe('0 B')
      expect(formatFileSize(500)).toBe('500 B')
      expect(formatFileSize(1023)).toBe('1023 B')
    })

    it('shows one decimal below 10 and whole numbers from 10 up', () => {
      expect(formatFileSize(1024)).toBe('1.0 KB')
      expect(formatFileSize(1536)).toBe('1.5 KB')
      expect(formatFileSize(10 * 1024)).toBe('10 KB')
      expect(formatFileSize(1024 * 1024)).toBe('1.0 MB')
      expect(formatFileSize(15.3 * 1024 * 1024)).toBe('15 MB')
      expect(formatFileSize(2.5 * 1024 ** 3)).toBe('2.5 GB')
    })

    it('carries a rounded size into the next unit', () => {
      expect(formatFileSize(1024 ** 2 - 513)).toBe('1023 KB')
      expect(formatFileSize(1024 ** 2 - 512)).toBe('1.0 MB')
      expect(formatFileSize(1024 ** 3 - 1)).toBe('1.0 GB')
    })

    it('caps the unit at TB', () => {
      expect(formatFileSize(2048 * 1024 ** 4)).toBe('2048 TB')
    })
  })

  describe('removeSpecialCharactersForFileName', () => {
    it('should remove invalid characters for filename', () => {
      // 验证移除文件名中的非法字符
      expect(removeSpecialCharactersForFileName('Hello:<>World\nTest')).toBe('Hello___World Test')
    })

    it('should return original string if no invalid characters', () => {
      // 验证没有非法字符的字符串
      expect(removeSpecialCharactersForFileName('HelloWorld')).toBe('HelloWorld')
    })

    it('should return empty string for empty input', () => {
      // 验证空字符串
      expect(removeSpecialCharactersForFileName('')).toBe('')
    })
  })

  describe('isSupportedFile', () => {
    it('accepts a listed extension without consulting the file', async () => {
      expect(await isSupportedFile('/tmp/report.pdf', new Set(['.pdf']))).toBe(true)
      expect(mocks.request).not.toHaveBeenCalled()
    })

    it('accepts an unlisted extension when the file content is text', async () => {
      mocks.request.mockResolvedValue({ kind: 'file', type: 'text' })

      expect(await isSupportedFile('/tmp/netlist.sp', new Set(['.pdf']))).toBe(true)
    })

    it('rejects an unlisted binary extension', async () => {
      expect(await isSupportedFile('/tmp/weights.onnx', new Set(['.pdf']))).toBe(false)
    })

    it('accepts any extension when the allowlist carries the wildcard', async () => {
      // The wildcard means "this caller only needs the path" — an unknown binary
      // format must not be rejected on a caller that never reads the bytes.
      expect(await isSupportedFile('/tmp/weights.onnx', new Set([anyFileExt]))).toBe(true)
    })

    it('rejects explicitly excluded extensions even when the wildcard is present', async () => {
      const supportExts = new Set([anyFileExt, excludeFileExt('.png'), excludeFileExt('.mp3')])
      expect(await isSupportedFile('/tmp/photo.PNG', supportExts)).toBe(false)
      expect(await isSupportedFile('/tmp/clip.mp3', supportExts)).toBe(false)
      expect(await isSupportedFile('/tmp/data.sqlite', supportExts)).toBe(true)
    })
  })

  describe('getFileMetadataByPath', () => {
    const onDisk = {
      kind: 'file',
      type: 'image',
      size: 2048,
      createdAt: 1_780_000_000_000,
      modifiedAt: 0,
      mime: 'image/png'
    }

    it('describes a file in the legacy shape under a fresh id', async () => {
      mocks.request.mockResolvedValue(onDisk)
      const path = '/tmp/shots/Photo.final.PNG'

      const first = await getFileMetadataByPath(path)
      const second = await getFileMetadataByPath(path)

      expect(mocks.request).toHaveBeenCalledWith('file.get_metadata', { kind: 'path', path })
      expect(first).toEqual({
        id: expect.any(String),
        name: 'Photo.final.PNG',
        origin_name: 'Photo.final.PNG',
        path,
        created_at: new Date(1_780_000_000_000).toISOString(),
        size: 2048,
        ext: '.PNG',
        type: 'image',
        count: 1
      })
      expect(second?.id).not.toBe(first?.id)
    })

    it.each(['/tmp/LICENSE', '/tmp/.env', '/srv/app.d/run'])('reports no extension for %s', async (path) => {
      mocks.request.mockResolvedValue(onDisk)
      expect((await getFileMetadataByPath(path))?.ext).toBe('')
    })

    it('describes a directory without a file type', async () => {
      mocks.request.mockResolvedValue({ kind: 'directory', size: 96, createdAt: 0, modifiedAt: 0 })
      expect(await getFileMetadataByPath('/tmp/Project Notes')).toMatchObject({
        name: 'Project Notes',
        type: 'other',
        size: 96
      })
    })

    it('resolves null when nothing is there, and never asks about a relative path', async () => {
      mocks.request.mockResolvedValue(null)
      expect(await getFileMetadataByPath('/tmp/gone.txt')).toBeNull()

      mocks.request.mockClear()
      expect(await getFileMetadataByPath('notes/draft.md')).toBeNull()
      expect(mocks.request).not.toHaveBeenCalled()
    })
  })

  describe('isSupportedExtension', () => {
    // The pathless-paste checks (clipboard images) can only consult the allowlist, so
    // the array form of the same question has to answer identically to isSupportedFile.
    it('accepts a listed extension', () => {
      expect(isSupportedExtension('.png', ['.png'])).toBe(true)
    })

    it('rejects an unlisted extension without the wildcard', () => {
      expect(isSupportedExtension('.avif', ['.png'])).toBe(false)
    })

    it('accepts an unlisted extension when the allowlist carries the wildcard', () => {
      expect(isSupportedExtension('.avif', ['.png', anyFileExt])).toBe(true)
    })

    it('rejects explicitly excluded extensions even when the wildcard is present', () => {
      const supportExts = [anyFileExt, excludeFileExt('.png')]
      expect(isSupportedExtension('.PNG', supportExts)).toBe(false)
      expect(isSupportedExtension('.sqlite', supportExts)).toBe(true)
    })

    it('rejects an extensionless name without the wildcard', () => {
      expect(isSupportedExtension('.', ['.png'])).toBe(false)
    })
  })

  describe('isBrowserPreviewableImageExt', () => {
    it('accepts browser-decodable formats including .svg and JPEG aliases', () => {
      for (const ext of ['.png', '.jpg', '.jpe', 'svg', 'AVIF', '.apng', '.ico']) {
        expect(isBrowserPreviewableImageExt(ext)).toBe(true)
      }
    })

    it('rejects HEIC, HEIF, and TIFF formats Chromium cannot decode', () => {
      for (const ext of ['.heic', 'HEIF', '.tif', '.TIFF', '', null, undefined]) {
        expect(isBrowserPreviewableImageExt(ext)).toBe(false)
      }
    })
  })

  describe('isBrowserPreviewableImageMediaType', () => {
    it('accepts browser-decodable image MIME types', () => {
      for (const mediaType of ['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/svg+xml; charset=utf-8']) {
        expect(isBrowserPreviewableImageMediaType(mediaType)).toBe(true)
      }
    })

    it('rejects non-image, empty, HEIC, HEIF, and TIFF MIME types', () => {
      for (const mediaType of [
        'image/heic',
        'IMAGE/HEIF',
        'image/tiff',
        'image/tif',
        'audio/mp3',
        '',
        null,
        undefined
      ]) {
        expect(isBrowserPreviewableImageMediaType(mediaType)).toBe(false)
      }
    })
  })
})
