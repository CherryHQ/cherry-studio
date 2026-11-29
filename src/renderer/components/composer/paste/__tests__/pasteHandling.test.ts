import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import { COMPOSER_FILE_KIND, type FileMetadata } from '@renderer/types/file'
import { anyFileExt } from '@renderer/utils/file'
import { type ComposerAttachment, toComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { FILE_IPC_MAX_BYTES_PER_ENTRY, exceedsUtf8ByteLimit } from '@shared/ipc/limits'
import { FILE_TYPE } from '@shared/types/file'

import { LONG_TEXT_PASTE_THRESHOLD } from '../../composerPaste'
import pasteHandling from '../pasteHandling'

describe('pasteHandling', () => {
  const selectedFile: FileMetadata = {
    id: 'file-1',
    name: 'pasted_text.txt',
    origin_name: 'pasted_text.txt',
    path: '/tmp/pasted_text.txt',
    size: 2048,
    ext: '.txt',
    type: FILE_TYPE.TEXT,
    created_at: '2026-06-08T00:00:00.000Z',
    count: 1
  }

  beforeEach(() => {
    Object.assign(window.api.file, {
      createTempFile: vi.fn().mockResolvedValue('/tmp/pasted_text.txt'),
      get: vi.fn().mockResolvedValue(selectedFile),
      getPathForFile: vi.fn().mockReturnValue(''),
      write: vi.fn()
    })
    vi.mocked(window.api.ipcApi.request)
      .mockReset()
      .mockResolvedValue({
        ok: true,
        data: { kind: 'file', type: 'other', size: 2048, createdAt: 0, modifiedAt: 0, mime: 'application/octet-stream' }
      })
    Object.defineProperty(window, 'toast', {
      configurable: true,
      value: {
        error: vi.fn(),
        info: vi.fn()
      }
    })
  })

  describe('copied directories', () => {
    const directoryPath = '/tmp/Project Notes'
    const directory = { name: 'Project Notes', type: '' } as File
    const diskFile = { name: 'pasted_text.txt', type: 'text/plain' } as File
    const screenshot = {
      name: 'image.png',
      type: 'image/png',
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
    } as File
    const directoryMetadata = { kind: 'directory', size: 0, createdAt: 0, modifiedAt: 0 }

    beforeEach(() => {
      vi.mocked(window.api.file.getPathForFile).mockImplementation((file) =>
        file === directory ? directoryPath : file === diskFile ? selectedFile.path : ''
      )
    })

    it.each([false, true])('inserts directories separately from attachments (mixed sources: %s)', async (mixed) => {
      vi.mocked(window.api.ipcApi.request).mockImplementation(async (_route, handle) => ({
        ok: true,
        data:
          (handle as { path: string }).path === directoryPath
            ? directoryMetadata
            : { kind: 'file', type: 'text', size: 2048, createdAt: 0, modifiedAt: 0, mime: 'text/plain' }
      }))
      let files: ComposerAttachment[] = []
      const folderPaths: string[] = []
      const event = {
        preventDefault: vi.fn(),
        clipboardData: {
          getData: (type: string) => (type === 'text/plain' ? 'Project Notes' : ''),
          files: mixed ? [directory, screenshot, diskFile] : [directory, diskFile]
        }
      } as unknown as ClipboardEvent

      expect(
        await pasteHandling.handlePaste(
          event,
          ['*'],
          (updater) => {
            files = updater(files)
          },
          undefined,
          undefined,
          undefined,
          (key) => key,
          (path) => folderPaths.push(path)
        )
      ).toBe(true)

      expect(folderPaths).toEqual([directoryPath])
      expect(files.map((file) => file.origin_name)).toEqual(
        mixed ? ['image.png', 'pasted_text.txt'] : ['pasted_text.txt']
      )
      expect(files).not.toContainEqual(expect.objectContaining({ path: directoryPath }))
      expect(window.api.file.get).not.toHaveBeenCalledWith(directoryPath)
      expect(toast.info).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('rejects a directory when the consumer cannot insert folder tokens', async () => {
      vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: directoryMetadata })
      let files: ComposerAttachment[] = []
      const event = {
        preventDefault: vi.fn(),
        clipboardData: { getData: () => '', files: [directory] }
      } as unknown as ClipboardEvent

      await pasteHandling.handlePaste(
        event,
        ['*'],
        (updater) => {
          files = updater(files)
        },
        undefined,
        undefined,
        undefined,
        (key) => key
      )

      expect(files).toEqual([])
      expect(window.api.file.get).not.toHaveBeenCalled()
      expect(toast.info).toHaveBeenCalledWith('chat.input.file_not_supported')
    })

    it.each(['missing', 'transport failure'] as const)('rejects paths with %s metadata', async (failure) => {
      if (failure === 'missing') {
        vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: null })
      } else {
        vi.mocked(window.api.ipcApi.request).mockRejectedValue(new Error('transport failed'))
      }
      let files: ComposerAttachment[] = []
      const folderPaths: string[] = []
      const event = {
        preventDefault: vi.fn(),
        clipboardData: { getData: () => '', files: [directory] }
      } as unknown as ClipboardEvent

      await pasteHandling.handlePaste(
        event,
        ['*'],
        (updater) => {
          files = updater(files)
        },
        undefined,
        undefined,
        undefined,
        (key) => key,
        (path) => folderPaths.push(path)
      )

      expect(files).toEqual([])
      expect(folderPaths).toEqual([])
      expect(window.api.file.get).not.toHaveBeenCalled()
      expect(failure === 'missing' ? toast.info : toast.error).toHaveBeenCalledWith(
        failure === 'missing' ? 'chat.input.file_not_supported' : 'chat.input.file_error'
      )
    })
  })

  it('marks long pasted text files with the pasted-text composer kind', async () => {
    const clipboardText = 'x'.repeat(LONG_TEXT_PASTE_THRESHOLD + 1)
    const preventDefault = vi.fn()
    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault,
      clipboardData: {
        getData: (type: string) => (type === 'text' ? clipboardText : ''),
        files: []
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.txt'],
      setFiles,
      true,
      LONG_TEXT_PASTE_THRESHOLD,
      undefined,
      (key) => (key === 'chat.input.pasted_text_file_name' ? 'pasted text.txt' : key)
    )

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(window.api.file.createTempFile).toHaveBeenCalledWith('pasted_text.txt')
    expect(window.api.file.write).toHaveBeenCalledWith('/tmp/pasted_text.txt', clipboardText)
    expect(files).toEqual([
      {
        fileTokenSourceId: expect.any(String),
        path: selectedFile.path,
        name: selectedFile.name,
        origin_name: 'pasted text.txt',
        ext: selectedFile.ext,
        size: selectedFile.size,
        type: selectedFile.type,
        composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
      }
    ])
    expect(files[0]?.fileTokenSourceId).not.toBe(selectedFile.id)
  })

  it('rejects over-cap long pasted text before any file IPC with a size toast', async () => {
    // UTF-8 bytes (not chars) cross IPC; 'x' is 1 byte each, so cap+1 chars
    // exercises the byte guard without exotic unicode. One 50 MiB string is
    // held for this boundary test only.
    const clipboardText = 'x'.repeat(FILE_IPC_MAX_BYTES_PER_ENTRY + 1)
    const preventDefault = vi.fn()
    const setFiles = vi.fn()
    const event = {
      preventDefault,
      clipboardData: {
        getData: (type: string) => (type === 'text' ? clipboardText : ''),
        files: []
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.txt'],
      setFiles,
      true,
      LONG_TEXT_PASTE_THRESHOLD,
      undefined,
      (key) => key
    )

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(window.api.file.createTempFile).not.toHaveBeenCalled()
    expect(window.api.file.write).not.toHaveBeenCalled()
    expect(window.api.file.get).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith('chat.input.file_too_large')
  })

  it('rejects oversized pasted text without materializing a full encoded buffer', async () => {
    // The size preflight must not call `TextEncoder.encode` on the whole
    // paste — a 100 MiB ASCII paste would otherwise allocate a second 100 MiB
    // buffer in the renderer just to reject it.
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode')
    const clipboardText = 'x'.repeat(FILE_IPC_MAX_BYTES_PER_ENTRY + 1)
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: (type: string) => (type === 'text' ? clipboardText : ''),
        files: []
      }
    } as unknown as ClipboardEvent

    try {
      const handled = await pasteHandling.handlePaste(
        event,
        ['.txt'],
        vi.fn(),
        true,
        LONG_TEXT_PASTE_THRESHOLD,
        undefined,
        (key) => key
      )
      expect(handled).toBe(true)
      expect(encodeSpy).not.toHaveBeenCalled()
      expect(window.api.file.createTempFile).not.toHaveBeenCalled()
      expect(toast.info).toHaveBeenCalledWith('chat.input.file_too_large')
    } finally {
      encodeSpy.mockRestore()
    }
  })

  it('counts UTF-8 bytes without a full encode (early exit, multi-byte)', () => {
    // '€' is 3 bytes in UTF-8; 3 chars = 9 bytes. ASCII fast path stays exact.
    expect(exceedsUtf8ByteLimit('x'.repeat(10), 10)).toBe(false)
    expect(exceedsUtf8ByteLimit('x'.repeat(11), 10)).toBe(true)
    expect(exceedsUtf8ByteLimit('€'.repeat(3), 8)).toBe(true)
    expect(exceedsUtf8ByteLimit('€'.repeat(3), 9)).toBe(false)
    // Surrogate pair (emoji) counts as 4 bytes, matching TextEncoder.
    expect(exceedsUtf8ByteLimit('😀', 3)).toBe(true)
    expect(exceedsUtf8ByteLimit('😀', 4)).toBe(false)
    // Early exit: a huge ASCII string over a tiny limit returns true without
    // scanning the whole input for any other purpose.
    expect(exceedsUtf8ByteLimit('x'.repeat(10000), 10)).toBe(true)
  })

  it('creates a text file instead of attaching an image for rich long clipboard text', async () => {
    const clipboardText = 'x'.repeat(LONG_TEXT_PASTE_THRESHOLD + 1)
    const textFile: FileMetadata = {
      ...selectedFile,
      id: 'text-file',
      name: 'pasted_text.txt',
      origin_name: 'pasted_text.txt',
      path: '/tmp/pasted_text.txt'
    }
    const imageFile: FileMetadata = {
      ...selectedFile,
      id: 'image-file',
      name: 'excel.png',
      origin_name: 'excel.png',
      path: '/tmp/excel.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    }
    const clipboardImage = {
      name: 'excel.png',
      type: 'image/png',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    } as unknown as File
    vi.mocked(window.api.file.createTempFile).mockImplementation(async (name) =>
      name === 'pasted_text.txt' ? textFile.path : imageFile.path
    )
    vi.mocked(window.api.file.get).mockImplementation(async (path) =>
      path === textFile.path ? textFile : path === imageFile.path ? imageFile : null
    )

    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => {
          if (type === 'text/plain' || type === 'text') return clipboardText
          if (type === 'text/html') return '<table><tr><td>Excel data</td></tr></table>'
          return ''
        }),
        files: [clipboardImage]
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.png', '.txt'],
      setFiles,
      true,
      LONG_TEXT_PASTE_THRESHOLD,
      undefined,
      (key) => (key === 'chat.input.pasted_text_file_name' ? 'pasted text.txt' : key)
    )

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(window.api.file.createTempFile).toHaveBeenCalledWith('pasted_text.txt')
    expect(window.api.file.createTempFile).not.toHaveBeenCalledWith('excel.png')
    expect(window.api.file.write).toHaveBeenCalledWith(textFile.path, clipboardText)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({
      path: textFile.path,
      ext: '.txt',
      type: FILE_TYPE.TEXT,
      composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
    })
    expect(files).not.toContainEqual(expect.objectContaining({ path: imageFile.path }))
  })

  it('leaves long pasted text untouched when text attachments are unsupported', async () => {
    const clipboardText = 'x'.repeat(LONG_TEXT_PASTE_THRESHOLD + 1)
    const preventDefault = vi.fn()
    const setFiles = vi.fn()
    const event = {
      preventDefault,
      clipboardData: {
        getData: (type: string) => (type === 'text' ? clipboardText : ''),
        files: []
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(event, ['.png'], setFiles, true, LONG_TEXT_PASTE_THRESHOLD)

    expect(handled).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(window.api.file.createTempFile).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('leaves long pasted text untouched when the paste-as-file feature is disabled', async () => {
    const clipboardText = 'x'.repeat(LONG_TEXT_PASTE_THRESHOLD + 1)
    const preventDefault = vi.fn()
    const setFiles = vi.fn()
    const event = {
      preventDefault,
      clipboardData: {
        getData: (type: string) => (type === 'text' ? clipboardText : ''),
        files: []
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(event, ['.txt'], setFiles)

    expect(handled).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(window.api.file.createTempFile).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('leaves short pasted text untouched', async () => {
    const clipboardText = 'x'.repeat(LONG_TEXT_PASTE_THRESHOLD)
    const preventDefault = vi.fn()
    const setFiles = vi.fn()
    const event = {
      preventDefault,
      clipboardData: {
        getData: (type: string) => (type === 'text' ? clipboardText : ''),
        files: []
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(event, [], setFiles, true, LONG_TEXT_PASTE_THRESHOLD)

    expect(handled).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('preserves the clipboard image filename and extension instead of the generated temporary name', async () => {
    const tempImageFile: FileMetadata = {
      ...selectedFile,
      name: 'temp_file_123_image.png',
      origin_name: 'temp_file_123_image.png',
      path: '/tmp/temp_file_123_image.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    }
    const clipboardImage = {
      name: 'image.png',
      type: 'image/png',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    } as unknown as File
    vi.mocked(window.api.file.createTempFile).mockResolvedValue(tempImageFile.path)
    vi.mocked(window.api.file.get).mockResolvedValue(tempImageFile)

    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: () => '',
        files: [clipboardImage]
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(event, ['.png'], setFiles)

    expect(handled).toBe(true)
    expect(window.api.file.createTempFile).toHaveBeenCalledWith('image.png')
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({
      path: tempImageFile.path,
      name: tempImageFile.name,
      origin_name: 'image.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    })
  })

  it('attaches every pathless clipboard image in a single paste', async () => {
    const tempFiles: FileMetadata[] = [
      {
        ...selectedFile,
        name: 'temp_1.png',
        origin_name: 'temp_1.png',
        path: '/tmp/temp_1.png',
        ext: '.png',
        type: FILE_TYPE.IMAGE
      },
      {
        ...selectedFile,
        name: 'temp_2.png',
        origin_name: 'temp_2.png',
        path: '/tmp/temp_2.png',
        ext: '.png',
        type: FILE_TYPE.IMAGE
      }
    ]
    const clipboardImages = ['first.png', 'second.png'].map((name) => ({
      name,
      type: 'image/png',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    })) as unknown as File[]
    vi.mocked(window.api.file.createTempFile)
      .mockResolvedValueOnce(tempFiles[0].path)
      .mockResolvedValueOnce(tempFiles[1].path)
    vi.mocked(window.api.file.get).mockImplementation(
      async (path: string) => tempFiles.find((tempFile) => tempFile.path === path) ?? null
    )

    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: () => '',
        files: clipboardImages
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(event, ['.png'], setFiles)

    expect(handled).toBe(true)
    expect(window.api.file.createTempFile).toHaveBeenCalledTimes(2)
    expect(files).toHaveLength(2)
    expect(files.map((attachment) => attachment.origin_name)).toEqual(['first.png', 'second.png'])
  })

  it('skips a pathless clipboard image over the IPC size cap without reading its bytes', async () => {
    const arrayBuffer = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    const clipboardImage = {
      name: 'huge.png',
      type: 'image/png',
      size: FILE_IPC_MAX_BYTES_PER_ENTRY + 1,
      arrayBuffer
    } as unknown as File

    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: [clipboardImage] }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      undefined,
      undefined,
      (key) => key
    )

    expect(handled).toBe(true)
    expect(arrayBuffer).not.toHaveBeenCalled()
    expect(window.api.file.createTempFile).not.toHaveBeenCalled()
    expect(window.api.file.write).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith('chat.input.file_too_large')
    expect(files).toHaveLength(0)
  })

  it('attaches a supported screenshot when the clipboard also exposes a text flavor', async () => {
    const tempImageFile: FileMetadata = {
      ...selectedFile,
      name: 'temp_file_123_image.png',
      origin_name: 'temp_file_123_image.png',
      path: '/tmp/temp_file_123_image.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    }
    const clipboardImage = {
      name: 'image.png',
      type: 'image/png',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    } as unknown as File
    vi.mocked(window.api.file.createTempFile).mockResolvedValue(tempImageFile.path)
    vi.mocked(window.api.file.get).mockResolvedValue(tempImageFile)

    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: (type: string) => (type === 'text' ? 'clipboard image' : ''),
        files: [clipboardImage]
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(event, ['.png'], setFiles)

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(window.api.file.write).toHaveBeenCalledWith(tempImageFile.path, new Uint8Array([1, 2, 3]))
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ path: tempImageFile.path, ext: '.png', type: FILE_TYPE.IMAGE })
  })

  it('attaches a clipboard image whose extension no catalog lists when the surface declares the wildcard', async () => {
    // The agent surface only forwards the path, so the allowlist it hands the paste
    // handler carries the wildcard. A clipboard image the modality catalogs miss
    // (`.avif`, or a screenshot the OS named without a known extension) must attach
    // instead of being refused with `file_not_supported`.
    const tempImageFile: FileMetadata = {
      ...selectedFile,
      name: 'temp_file_123_image.avif',
      origin_name: 'temp_file_123_image.avif',
      path: '/tmp/temp_file_123_image.avif',
      ext: '.avif',
      type: FILE_TYPE.IMAGE
    }
    const clipboardImage = {
      name: 'image.avif',
      type: 'image/avif',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    } as unknown as File
    vi.mocked(window.api.file.createTempFile).mockResolvedValue(tempImageFile.path)
    vi.mocked(window.api.file.get).mockResolvedValue(tempImageFile)

    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: [clipboardImage] }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(event, ['.png', anyFileExt], setFiles)

    expect(handled).toBe(true)
    expect(window.api.file.createTempFile).toHaveBeenCalledWith('image.avif')
    expect(toast.info).not.toHaveBeenCalled()
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ path: tempImageFile.path, ext: '.avif', type: FILE_TYPE.IMAGE })
  })

  it('prefers that wildcard-accepted clipboard image over the text flavor next to it', async () => {
    const tempImageFile: FileMetadata = {
      ...selectedFile,
      name: 'temp_file_123_image.avif',
      origin_name: 'temp_file_123_image.avif',
      path: '/tmp/temp_file_123_image.avif',
      ext: '.avif',
      type: FILE_TYPE.IMAGE
    }
    const clipboardImage = {
      name: 'image.avif',
      type: 'image/avif',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    } as unknown as File
    vi.mocked(window.api.file.createTempFile).mockResolvedValue(tempImageFile.path)
    vi.mocked(window.api.file.get).mockResolvedValue(tempImageFile)

    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: (type: string) => (type === 'text' ? 'clipboard image' : ''),
        files: [clipboardImage]
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(event, ['.png', anyFileExt], setFiles)

    expect(handled).toBe(true)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ path: tempImageFile.path, ext: '.avif', type: FILE_TYPE.IMAGE })
  })

  it('still refuses an unlisted clipboard image when the surface has no wildcard', async () => {
    const clipboardImage = {
      name: 'image.avif',
      type: 'image/avif',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    } as unknown as File

    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: [clipboardImage] }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      undefined,
      undefined,
      (key) => key
    )
    expect(handled).toBe(true)
    expect(window.api.file.createTempFile).not.toHaveBeenCalled()
    expect(files).toHaveLength(0)
    expect(toast.info).toHaveBeenCalledWith('chat.input.file_not_supported')
  })

  it('processes path-backed clipboard files concurrently and commits them once in order', async () => {
    const firstFile = {
      ...selectedFile,
      id: 'file-a',
      name: 'a.png',
      origin_name: 'a.png',
      path: '/tmp/a.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    }
    const secondFile = {
      ...firstFile,
      id: 'file-b',
      name: 'b.png',
      origin_name: 'b.png',
      path: '/tmp/b.png'
    }
    let resolveFirstFile: (file: FileMetadata) => void = () => undefined
    let markSecondReadStarted: () => void = () => undefined
    const pendingFirstFile = new Promise<FileMetadata>((resolve) => {
      resolveFirstFile = resolve
    })
    const secondReadStarted = new Promise<void>((resolve) => {
      markSecondReadStarted = resolve
    })
    vi.mocked(window.api.file.getPathForFile).mockImplementation((file) => `/tmp/${file.name}`)
    vi.mocked(window.api.file.get).mockImplementation((path) => {
      if (path === firstFile.path) return pendingFirstFile
      markSecondReadStarted()
      return Promise.resolve(secondFile)
    })
    const clipboardFiles = [
      { name: firstFile.name, type: 'image/png' },
      { name: secondFile.name, type: 'image/png' }
    ] as File[]
    let files: ComposerAttachment[] = [toComposerAttachment(selectedFile)]
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: () => '',
        files: clipboardFiles
      }
    } as unknown as ClipboardEvent

    const pastePromise = pasteHandling.handlePaste(event, ['.png'], setFiles)
    await secondReadStarted

    resolveFirstFile(firstFile)
    await pastePromise

    expect(window.api.file.get).toHaveBeenCalledWith(secondFile.path)
    expect(setFiles).toHaveBeenCalledOnce()
    expect(files.map((file) => file.path)).toEqual([selectedFile.path, firstFile.path, secondFile.path])
  })

  it('keeps successful path-backed files when another read fails and reports one file error', async () => {
    const successfulFile = {
      ...selectedFile,
      id: 'file-success',
      name: 'success.png',
      origin_name: 'success.png',
      path: '/tmp/success.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    }
    vi.mocked(window.api.file.getPathForFile).mockImplementation((file) => `/tmp/${file.name}`)
    vi.mocked(window.api.file.get).mockImplementation((path) =>
      path === '/tmp/failure.png' ? Promise.reject(new Error('read failed')) : Promise.resolve(successfulFile)
    )
    const clipboardFiles = [
      { name: 'failure.png', type: 'image/png' },
      { name: successfulFile.name, type: 'image/png' }
    ] as File[]
    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: clipboardFiles }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      undefined,
      undefined,
      (key) => key
    )

    expect(handled).toBe(true)
    expect(files.map((file) => file.path)).toEqual([successfulFile.path])
    expect(toast.error).toHaveBeenCalledOnce()
    expect(toast.error).toHaveBeenCalledWith('chat.input.file_error')
  })

  it('keeps supported path-backed files and reports unsupported files', async () => {
    const supportedFile = {
      ...selectedFile,
      id: 'file-supported',
      name: 'supported.png',
      origin_name: 'supported.png',
      path: '/tmp/supported.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    }
    vi.mocked(window.api.file.getPathForFile).mockImplementation((file) => `/tmp/${file.name}`)
    vi.mocked(window.api.file.get).mockResolvedValue(supportedFile)
    const clipboardFiles = [
      { name: 'unsupported.exe', type: 'application/octet-stream' },
      { name: supportedFile.name, type: 'image/png' }
    ] as File[]
    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: clipboardFiles }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      undefined,
      undefined,
      (key) => key
    )

    expect(handled).toBe(true)
    expect(files.map((file) => file.path)).toEqual([supportedFile.path])
    expect(toast.info).toHaveBeenCalledOnce()
    expect(toast.info).toHaveBeenCalledWith('chat.input.file_not_supported')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('tells the user when the long-text temp file lookup returns null', async () => {
    const clipboardText = 'x'.repeat(LONG_TEXT_PASTE_THRESHOLD + 1)
    const preventDefault = vi.fn()
    const setFiles = vi.fn()
    vi.mocked(window.api.file.get).mockResolvedValue(null)
    const event = {
      preventDefault,
      clipboardData: {
        getData: (type: string) => (type === 'text' ? clipboardText : ''),
        files: []
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.txt'],
      setFiles,
      true,
      LONG_TEXT_PASTE_THRESHOLD,
      undefined,
      (key) => key
    )

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith('chat.input.file_not_supported')
  })

  it('tells the user when a path-backed file lookup returns null', async () => {
    vi.mocked(window.api.file.getPathForFile).mockImplementation((file) => `/tmp/${file.name}`)
    vi.mocked(window.api.file.get).mockResolvedValue(null)
    const clipboardFiles = [{ name: 'gone.png', type: 'image/png' }] as File[]
    const preventDefault = vi.fn()
    const setFiles = vi.fn()
    const event = {
      preventDefault,
      clipboardData: { getData: () => '', files: clipboardFiles }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      undefined,
      undefined,
      (key) => key
    )

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith('chat.input.file_not_supported')
  })

  it('tells the user when a clipboard image temp file lookup returns null', async () => {
    const clipboardImage = {
      name: 'image.png',
      type: 'image/png',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    } as unknown as File
    vi.mocked(window.api.file.get).mockResolvedValue(null)
    const preventDefault = vi.fn()
    const setFiles = vi.fn()
    const event = {
      preventDefault,
      clipboardData: {
        getData: () => '',
        files: [clipboardImage]
      }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      undefined,
      undefined,
      (key) => key
    )

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith('chat.input.file_not_supported')
  })

  it('falls back to the clipboard image when a mixed path-backed file lookup returns null', async () => {
    const tempImageFile: FileMetadata = {
      ...selectedFile,
      name: 'temp_file_123_image.png',
      origin_name: 'temp_file_123_image.png',
      path: '/tmp/temp_file_123_image.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    }
    const clipboardImage = {
      name: 'image.png',
      type: 'image/png',
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    } as unknown as File
    const clipboardFiles = [clipboardImage, { name: 'gone.png', type: 'image/png' }] as unknown as File[]
    vi.mocked(window.api.file.getPathForFile).mockImplementation((file) =>
      file.name === 'gone.png' ? '/tmp/gone.png' : ''
    )
    vi.mocked(window.api.file.createTempFile).mockResolvedValue(tempImageFile.path)
    vi.mocked(window.api.file.get).mockImplementation((path) =>
      path === tempImageFile.path ? Promise.resolve(tempImageFile) : Promise.resolve(null)
    )
    let files: ComposerAttachment[] = []
    const setFiles = vi.fn((updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => {
      files = updater(files)
    })
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: clipboardFiles }
    } as unknown as ClipboardEvent

    const handled = await pasteHandling.handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      undefined,
      undefined,
      (key) => key
    )

    expect(handled).toBe(true)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ path: tempImageFile.path, origin_name: 'image.png' })
    expect(toast.info).not.toHaveBeenCalled()
  })

  it.each(['model.onnx', 'drawing.dwg', 'photo.png', 'LICENSE'])(
    'attaches %s even when the clipboard also carries its filename as rich text',
    async (name) => {
      const file = { ...selectedFile, name, origin_name: name, path: `/tmp/${name}` }
      vi.mocked(window.api.file.getPathForFile).mockReturnValue(file.path)
      vi.mocked(window.api.file.get).mockResolvedValue(file)
      let files: ComposerAttachment[] = []
      const setFiles = (updater: (prev: ComposerAttachment[]) => ComposerAttachment[]) => {
        files = updater(files)
      }
      const event = {
        preventDefault: vi.fn(),
        clipboardData: {
          getData: (type: string) => (type === 'text/plain' ? name : type === 'text/html' ? `<b>${name}</b>` : ''),
          files: [new File(['content'], name)]
        }
      } as unknown as ClipboardEvent

      expect(await pasteHandling.handlePaste(event, [anyFileExt], setFiles)).toBe(true)
      expect(files).toHaveLength(1)
      expect(files[0]).toMatchObject({ path: file.path, origin_name: name })
      expect(event.preventDefault).toHaveBeenCalled()
    }
  )

  it.each([{ supportedExts: [anyFileExt] }, { supportedExts: ['.png', anyFileExt] }])(
    'attaches the same files independently of explicit catalog entries: %j',
    async ({ supportedExts }) => {
      vi.mocked(window.api.file.getPathForFile).mockImplementation((file) => `/tmp/${file.name}`)
      vi.mocked(window.api.file.get).mockImplementation(async (path) => ({ ...selectedFile, path }))
      let files: ComposerAttachment[] = []
      const event = {
        preventDefault: vi.fn(),
        clipboardData: { getData: () => '', files: [new File(['a'], 'photo.png'), new File(['b'], 'model.onnx')] }
      } as unknown as ClipboardEvent

      await pasteHandling.handlePaste(event, supportedExts, (updater) => {
        files = updater(files)
      })

      expect(files.map((file) => file.path)).toEqual(['/tmp/photo.png', '/tmp/model.onnx'])
    }
  )

  it('attaches clipboard bytes and local files together regardless of their formats', async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const clipboardFile = {
      name: 'model.onnx',
      type: 'application/octet-stream',
      arrayBuffer: async () => bytes.buffer
    } as File
    vi.mocked(window.api.file.getPathForFile).mockImplementation((file) =>
      file.name === 'local.dwg' ? '/tmp/local.dwg' : ''
    )
    vi.mocked(window.api.file.createTempFile).mockResolvedValue('/tmp/model.onnx')
    vi.mocked(window.api.file.get).mockImplementation(async (path) => ({ ...selectedFile, path }))
    let files: ComposerAttachment[] = []
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: [clipboardFile, new File(['local'], 'local.dwg')] }
    } as unknown as ClipboardEvent

    await pasteHandling.handlePaste(event, [anyFileExt], (updater) => {
      files = updater(files)
    })

    expect(files.map((file) => file.path)).toEqual(['/tmp/model.onnx', '/tmp/local.dwg'])
    expect(window.api.file.write).toHaveBeenCalledWith('/tmp/model.onnx', bytes)
  })

  it.each(['local read', 'clipboard read', 'temp creation', 'temp write'])(
    'preserves existing and later attachments when a mixed paste fails during %s',
    async (failure) => {
      const clipboardFile = {
        name: 'clipboard.bin',
        type: 'application/octet-stream',
        arrayBuffer: async () => {
          if (failure === 'clipboard read') throw new Error('clipboard unavailable')
          return new Uint8Array([1, 2, 3]).buffer
        }
      } as File
      vi.mocked(window.api.file.getPathForFile).mockImplementation((file) =>
        file === clipboardFile ? '' : `/tmp/${file.name}`
      )
      vi.mocked(window.api.file.createTempFile).mockImplementation(async () => {
        if (failure === 'temp creation') throw new Error('temp unavailable')
        return '/tmp/clipboard.bin'
      })
      vi.mocked(window.api.file.write).mockImplementation(async () => {
        if (failure === 'temp write') throw new Error('disk full')
      })
      vi.mocked(window.api.file.get).mockImplementation(async (path) => {
        if (path === '/tmp/broken.dwg') throw new Error('read denied')
        return { ...selectedFile, path }
      })
      const clipboardFiles =
        failure === 'local read'
          ? [new File(['broken'], 'broken.dwg'), clipboardFile, new File(['valid'], 'valid.onnx')]
          : [clipboardFile, new File(['valid'], 'valid.onnx')]
      let files = [toComposerAttachment(selectedFile)]
      const event = {
        preventDefault: vi.fn(),
        clipboardData: { getData: () => '', files: clipboardFiles }
      } as unknown as ClipboardEvent

      expect(
        await pasteHandling.handlePaste(
          event,
          [anyFileExt],
          (updater) => {
            files = updater(files)
          },
          undefined,
          undefined,
          undefined,
          (key) => key
        )
      ).toBe(true)

      expect(files.map((file) => file.path)).toEqual([
        selectedFile.path,
        ...(failure === 'local read' ? ['/tmp/clipboard.bin'] : []),
        '/tmp/valid.onnx'
      ])
      expect(toast.error).toHaveBeenCalledOnce()
      expect(toast.error).toHaveBeenCalledWith('chat.input.file_error')
    }
  )

  it('leaves ordinary text to the editor on an unrestricted surface', async () => {
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => 'ordinary text', files: [] }
    } as unknown as ClipboardEvent

    expect(await pasteHandling.handlePaste(event, [anyFileExt], vi.fn())).toBe(false)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  describe('handler registration and lifecycle', () => {
    it('registers a handler and allows manual unregistration', () => {
      const handler = vi.fn().mockResolvedValue(true)

      pasteHandling.init()

      // register
      pasteHandling.registerHandler('inputbar', handler)

      // verify registration
      const event = new Event('paste') as ClipboardEvent
      document.dispatchEvent(event)
      expect(handler).toHaveBeenCalled()

      // unregister via unregisterHandler (matching reference)
      pasteHandling.unregisterHandler('inputbar', handler)

      // verify unregistration
      handler.mockClear()
      document.dispatchEvent(event)
      expect(handler).not.toHaveBeenCalled()
    })

    it('does not unregister if a different handler was registered in the meantime', () => {
      const handler1 = vi.fn().mockResolvedValue(true)
      const handler2 = vi.fn().mockResolvedValue(true)

      pasteHandling.init()

      // register handler1, then handler2 on the same component key
      const cleanup1 = pasteHandling.registerHandler('inputbar', handler1)
      const cleanup2 = pasteHandling.registerHandler('inputbar', handler2)

      // calling cleanup1 should NOT remove handler2 because references differ
      cleanup1()

      const event = new Event('paste') as ClipboardEvent
      document.dispatchEvent(event)
      expect(handler2).toHaveBeenCalled()
      expect(handler1).not.toHaveBeenCalled()

      // calling cleanup2 should successfully remove handler2
      cleanup2()
      handler2.mockClear()
      document.dispatchEvent(event)
      expect(handler2).not.toHaveBeenCalled()
    })

    it('prevents unregisterHandler from removing a newer handler if reference is supplied', () => {
      const handler1 = vi.fn().mockResolvedValue(true)
      const handler2 = vi.fn().mockResolvedValue(true)

      pasteHandling.init()

      pasteHandling.registerHandler('inputbar', handler1)
      pasteHandling.registerHandler('inputbar', handler2)

      // unregisterHandler with handler1 should be ignored since current handler is handler2
      pasteHandling.unregisterHandler('inputbar', handler1)

      const event = new Event('paste') as ClipboardEvent
      document.dispatchEvent(event)
      expect(handler2).toHaveBeenCalled()
    })
  })
})
