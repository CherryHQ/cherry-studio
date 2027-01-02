// Path-safety tests for the knowledge "store by relative path" core. The reject
// branches of `assertSafeKnowledgeRelativePath` are the security boundary for
// every copied source file, so they are exercised here through the exported
// helpers (the guard itself is private).
import path from 'node:path'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PosixRelativeFilePath } from '@shared/utils/file'

// Legitimately branded, not a type lie: `../escape.md` IS a relative POSIX path.
// Containment is the knowledge layer's rule, so a traversal reaches these helpers
// fully typed and the runtime guard is the only thing standing in its way.
const UNSAFE_RELATIVE_PATH = '../escape.md' as PosixRelativeFilePath

const {
  copyMock,
  prepareAtomicCopyMock,
  writeMock,
  ensureDirMock,
  removeMock,
  removeDirMock,
  rmdirMock,
  lstatMock,
  errorMock,
  warnMock
} = vi.hoisted(() => ({
  copyMock: vi.fn(),
  prepareAtomicCopyMock: vi.fn(),
  writeMock: vi.fn(),
  ensureDirMock: vi.fn(),
  removeMock: vi.fn(),
  removeDirMock: vi.fn(),
  rmdirMock: vi.fn(),
  lstatMock: vi.fn(),
  errorMock: vi.fn(),
  warnMock: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ error: errorMock, info: vi.fn(), warn: warnMock })
  }
}))

vi.mock('node:fs/promises', () => ({
  default: { lstat: lstatMock, rmdir: rmdirMock }
}))

vi.mock('@main/utils/file', () => ({
  copy: copyMock,
  prepareAtomicCopy: prepareAtomicCopyMock,
  write: writeMock,
  ensureDir: ensureDirMock,
  remove: removeMock,
  removeDir: removeDirMock
}))

const {
  assertKnowledgeFileTargetAvailable,
  getKnowledgeMaterialDir,
  getKnowledgeBaseFilePath,
  getKnowledgeSourceRelativePath,
  getProcessedMarkdownRelativePath,
  reserveImportedFileRelativePath,
  needsProcessedArtifactReservation,
  copyFileIntoKnowledgeBaseAt,
  prepareFileCopyIntoKnowledgeBaseAt,
  writeFileIntoKnowledgeBaseAt,
  collectKnowledgeReservedRelativePaths,
  deleteKnowledgeItemFiles,
  deleteKnowledgeItemFilesBestEffort
} = await import('../pathStorage')

const BASE_ID = 'kb-1'
// Material bytes resolve under the base's `raw/` material root, not the base dir itself.
const MATERIAL_DIR = getKnowledgeMaterialDir(BASE_ID)

function enoent(): NodeJS.ErrnoException {
  return Object.assign(new Error('missing'), { code: 'ENOENT' })
}

describe('pathStorage relative-path safety', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it.each([
    ['zh-CN', '知识库文件已存在：'],
    ['en-US', 'Knowledge file already exists: ']
  ] as const)('reports the conflicting file target in %s', async (language, prefix) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', language)
    lstatMock.mockResolvedValueOnce({})

    await expect(assertKnowledgeFileTargetAvailable(BASE_ID, 'paper.md')).rejects.toMatchObject({
      message: prefix + path.join(MATERIAL_DIR, 'paper.md')
    })
  })

  describe('getKnowledgeBaseFilePath', () => {
    it.each([
      ['parent traversal', '../escape.md'],
      ['nested parent traversal', 'a/../../escape.md'],
      ['POSIX absolute path', '/etc/passwd'],
      ['empty string', ''],
      ['current dir', '.'],
      ['parent dir', '..'],
      ['null byte', 'a\0b']
    ])('rejects %s', (_label, relativePath) => {
      expect(() => getKnowledgeBaseFilePath(BASE_ID, relativePath)).toThrow('Invalid knowledge relative path')
    })

    it.each([
      ['the reserved meta dir', '.cherry'],
      ['a path under the reserved meta dir', '.cherry/index.sqlite']
    ])('rejects %s', (_label, relativePath) => {
      expect(() => getKnowledgeBaseFilePath(BASE_ID, relativePath)).toThrow('Knowledge relative path is reserved')
    })

    it('accepts a safe nested relative path', () => {
      expect(getKnowledgeBaseFilePath(BASE_ID, 'sub/dir/file.md')).toBe(path.join(MATERIAL_DIR, 'sub/dir/file.md'))
    })

    it('reads the reserved-prefix rule as POSIX, so a backslash cannot fake the boundary', () => {
      // `.cherry\x` is one legal Linux filename sitting directly under raw/, not
      // something inside `.cherry/`. The old guard folded `\` unconditionally
      // and rejected it (#17429).
      expect(getKnowledgeBaseFilePath(BASE_ID, '.cherry\\x')).toBe(path.join(MATERIAL_DIR, '.cherry\\x'))
    })
  })

  describe('getKnowledgeSourceRelativePath', () => {
    it('reduces a source path to its basename', () => {
      expect(getKnowledgeSourceRelativePath('/some/dir/report.pdf')).toBe('report.pdf')
    })
  })

  describe('getProcessedMarkdownRelativePath', () => {
    it('swaps the extension to .md while keeping directories', () => {
      expect(getProcessedMarkdownRelativePath('sub/report.pdf')).toBe('sub/report.md')
    })

    it('rejects an unsafe relative path', () => {
      expect(() => getProcessedMarkdownRelativePath('../x.pdf')).toThrow('Invalid knowledge relative path')
    })
  })

  describe('reserveImportedFileRelativePath', () => {
    it('returns and reserves the bare name when free', () => {
      const reserved = new Set<string>()
      expect(reserveImportedFileRelativePath('paper.pdf', false, reserved)).toBe('paper.pdf')
      expect(reserved.has('paper.pdf')).toBe(true)
    })

    it('auto-renames with a `_N` suffix when the source name is already reserved', () => {
      const reserved = new Set<string>(['paper.pdf'])
      expect(reserveImportedFileRelativePath('paper.pdf', false, reserved)).toBe('paper_1.pdf')
      expect(reserved.has('paper_1.pdf')).toBe(true)
    })

    it('reserves the processed-markdown sibling alongside the source', () => {
      const reserved = new Set<string>()
      expect(reserveImportedFileRelativePath('paper.pdf', true, reserved)).toBe('paper.pdf')
      expect(reserved.has('paper.pdf')).toBe(true)
      expect(reserved.has('paper.md')).toBe(true)
    })

    it('bumps the suffix when only the processed-markdown sibling would collide', () => {
      const reserved = new Set<string>(['brief.md'])
      expect(reserveImportedFileRelativePath('brief.pdf', true, reserved)).toBe('brief_1.pdf')
      expect(reserved.has('brief_1.pdf')).toBe(true)
      expect(reserved.has('brief_1.md')).toBe(true)
    })

    it('bumps a .pdf import off an existing same-name .md so the processed artifact never overwrites it', () => {
      // The reviewer's exact case: a base already holding `report.md`, importing `report.pdf`.
      // Derive the artifact flag from the real predicate (not a literal `true`) so this fails
      // if `needsProcessedArtifactReservation` ever stops treating `.pdf` as a processed source
      // — that regression is what silently overwrote the existing `report.md` before the fix.
      const reserved = new Set<string>(['report.md'])
      const reserveArtifact = needsProcessedArtifactReservation('some-processor', 'report.pdf')
      expect(reserveArtifact).toBe(true)
      expect(reserveImportedFileRelativePath('report.pdf', reserveArtifact, reserved)).toBe('report_1.pdf')
      expect(reserved.has('report_1.pdf')).toBe(true)
      expect(reserved.has('report_1.md')).toBe(true)
      expect(reserved.has('report.md')).toBe(true)
    })
  })

  describe('needsProcessedArtifactReservation', () => {
    it.each(['jpg', 'jpeg', 'png', 'bmp', 'gif', 'webp', 'PNG'])(
      'reserves an OCR Markdown sibling for .%s even without a document processor',
      (ext) => {
        const reserve = needsProcessedArtifactReservation(null, `image.${ext}`)
        expect(reserve).toBe(true)
        const reserved = new Set(['image.md'])
        expect(reserveImportedFileRelativePath(`image.${ext}`, reserve, reserved)).toBe(`image_1.${ext}`)
        expect(reserved.has('image_1.md')).toBe(true)
      }
    )

    it('reserves future PDF conversion without a file processor', () => {
      expect(needsProcessedArtifactReservation(null, 'report.pdf')).toBe(true)
      expect(needsProcessedArtifactReservation(undefined, 'report.xls')).toBe(false)
    })

    it('reserves the processed artifact for a PDF, the only processed source', () => {
      expect(needsProcessedArtifactReservation('some-processor', 'report.pdf')).toBe(true)
    })

    it.each(['notes.md', 'page.txt', 'data.csv', 'book.epub'])(
      'does not reserve for non-processed knowledge source %s',
      (relativePath) => {
        expect(needsProcessedArtifactReservation('some-processor', relativePath)).toBe(false)
      }
    )

    it.each(['paper.doc', 'paper.docx', 'deck.pptx', 'sheet.xlsx', 'sheet.xls'])(
      'does not reserve for %s — AnydocReader reads it directly, so no .md artifact is emitted',
      (relativePath) => {
        expect(needsProcessedArtifactReservation('some-processor', relativePath)).toBe(false)
      }
    )

    it.each(['legacy.odt', 'deck.odp', 'sheet.ods'])(
      'does not reserve for %s — AnydocReader reads it directly, so no .md artifact is emitted',
      (relativePath) => {
        expect(needsProcessedArtifactReservation('some-processor', relativePath)).toBe(false)
      }
    )
  })

  describe('copyFileIntoKnowledgeBaseAt', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      lstatMock.mockRejectedValue(enoent())
      ensureDirMock.mockResolvedValue(undefined)
      copyMock.mockResolvedValue(undefined)
    })

    it('rejects an unsafe target relative path before any filesystem write', async () => {
      await expect(copyFileIntoKnowledgeBaseAt(BASE_ID, '/src/a.md', UNSAFE_RELATIVE_PATH)).rejects.toThrow(
        'Invalid knowledge relative path'
      )
      expect(copyMock).not.toHaveBeenCalled()
    })

    it('creates parent directories and copies for a nested target', async () => {
      const relativePath = 'docs/sub/a.md' as PosixRelativeFilePath
      await expect(copyFileIntoKnowledgeBaseAt(BASE_ID, '/src/a.md', relativePath)).resolves.toBe(relativePath)
      const destPath = path.join(MATERIAL_DIR, relativePath)
      expect(ensureDirMock).toHaveBeenCalledWith(path.dirname(destPath))
      // No signal passed → forwarded as undefined to copy.
      expect(copyMock).toHaveBeenCalledWith('/src/a.md', destPath, undefined)
    })

    it('throws when the target already exists', async () => {
      lstatMock.mockResolvedValueOnce({})
      await expect(copyFileIntoKnowledgeBaseAt(BASE_ID, '/src/a.md', 'a.md' as PosixRelativeFilePath)).rejects.toThrow(
        'Knowledge file already exists'
      )
      expect(copyMock).not.toHaveBeenCalled()
    })

    it('overwrites an existing target without throwing when overwrite is set', async () => {
      // overwrite skips the availability guard entirely (lstat is never consulted), so a
      // retry can re-copy over its own orphan from a prior aborted directory expansion.
      await expect(
        copyFileIntoKnowledgeBaseAt(BASE_ID, '/src/a.md', 'a.md' as PosixRelativeFilePath, { overwrite: true })
      ).resolves.toBe('a.md')
      expect(lstatMock).not.toHaveBeenCalled()
      expect(copyMock).toHaveBeenCalledWith('/src/a.md', path.join(MATERIAL_DIR, 'a.md'), undefined)
    })

    it('forwards the abort signal to copy', async () => {
      const signal = new AbortController().signal
      await expect(
        copyFileIntoKnowledgeBaseAt(BASE_ID, '/src/a.md', 'a.md' as PosixRelativeFilePath, { signal })
      ).resolves.toBe('a.md')
      expect(copyMock).toHaveBeenCalledWith('/src/a.md', path.join(MATERIAL_DIR, 'a.md'), signal)
    })
  })

  describe('prepareFileCopyIntoKnowledgeBaseAt', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      lstatMock.mockRejectedValue(enoent())
      ensureDirMock.mockResolvedValue(undefined)
      prepareAtomicCopyMock.mockResolvedValue({ commit: vi.fn(), abort: vi.fn() })
    })

    it('rejects an unsafe target relative path before any filesystem write', async () => {
      await expect(prepareFileCopyIntoKnowledgeBaseAt(BASE_ID, '/src/a.md', UNSAFE_RELATIVE_PATH)).rejects.toThrow(
        'Invalid knowledge relative path'
      )
      expect(prepareAtomicCopyMock).not.toHaveBeenCalled()
    })

    it('refuses to stage a copy over an existing target', async () => {
      lstatMock.mockResolvedValueOnce({})
      await expect(
        prepareFileCopyIntoKnowledgeBaseAt(BASE_ID, '/src/a.md', 'a.md' as PosixRelativeFilePath)
      ).rejects.toThrow('Knowledge file already exists')
      expect(prepareAtomicCopyMock).not.toHaveBeenCalled()
    })

    it('stages the copy beside the nested target, forwarding the abort signal', async () => {
      const relativePath = 'docs/sub/a.md' as PosixRelativeFilePath
      const signal = new AbortController().signal
      await prepareFileCopyIntoKnowledgeBaseAt(BASE_ID, '/src/a.md', relativePath, signal)
      const destPath = path.join(MATERIAL_DIR, relativePath)
      expect(ensureDirMock).toHaveBeenCalledWith(path.dirname(destPath))
      expect(prepareAtomicCopyMock).toHaveBeenCalledWith('/src/a.md', destPath, signal)
    })
  })

  describe('writeFileIntoKnowledgeBaseAt', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      lstatMock.mockRejectedValue(enoent())
      ensureDirMock.mockResolvedValue(undefined)
      writeMock.mockResolvedValue(undefined)
    })

    it('rejects an unsafe target relative path before any filesystem write', async () => {
      await expect(writeFileIntoKnowledgeBaseAt(BASE_ID, UNSAFE_RELATIVE_PATH, 'hi')).rejects.toThrow(
        'Invalid knowledge relative path'
      )
      expect(writeMock).not.toHaveBeenCalled()
    })

    it('creates parent directories and writes the content for a nested target', async () => {
      const relativePath = 'docs/sub/page.md' as PosixRelativeFilePath
      await expect(writeFileIntoKnowledgeBaseAt(BASE_ID, relativePath, '# hi')).resolves.toBe(relativePath)
      const destPath = path.join(MATERIAL_DIR, relativePath)
      expect(ensureDirMock).toHaveBeenCalledWith(path.dirname(destPath))
      expect(writeMock).toHaveBeenCalledWith(destPath, '# hi')
    })

    it('throws when the target already exists', async () => {
      lstatMock.mockResolvedValueOnce({})
      await expect(writeFileIntoKnowledgeBaseAt(BASE_ID, 'page.md' as PosixRelativeFilePath, '# hi')).rejects.toThrow(
        'Knowledge file already exists'
      )
      expect(writeMock).not.toHaveBeenCalled()
    })
  })

  describe('collectKnowledgeReservedRelativePaths', () => {
    it('collects file source and indexed-artifact paths and url/note snapshot paths', () => {
      const reserved = collectKnowledgeReservedRelativePaths([
        {
          type: 'file',
          data: { relativePath: 'a.pdf' as PosixRelativeFilePath, indexedRelativePath: 'a.md' as PosixRelativeFilePath }
        },
        { type: 'url', data: { source: 'https://x', url: 'https://x', relativePath: 'x.md' as PosixRelativeFilePath } },
        { type: 'note', data: { source: 'n', content: 'body', relativePath: 'n.md' as PosixRelativeFilePath } },
        { type: 'note', data: { source: 'uncaptured', content: 'body' } },
        { type: 'directory', data: { source: 'd', path: '/d' } }
      ])

      expect(reserved).toEqual(new Set(['a.pdf', 'a.md', 'x.md', 'n.md']))
    })

    it('ignores items with non-string or missing path fields', () => {
      const reserved = collectKnowledgeReservedRelativePaths([
        { type: 'url', data: { source: 'https://x', url: 'https://x' } },
        { type: 'file', data: null },
        { type: 'file', data: { relativePath: 42 } }
      ])

      expect(reserved.size).toBe(0)
    })

    it('reserves the prospective processed-markdown slot for an unprocessed file when a processor is set', () => {
      const reserved = collectKnowledgeReservedRelativePaths(
        [{ id: 'i1', type: 'file', data: { relativePath: 'paper.pdf' as PosixRelativeFilePath } }],
        {
          fileProcessorId: 'some-processor'
        }
      )

      expect(reserved).toEqual(new Set(['paper.pdf', 'paper.md']))
    })

    it('does not reserve a prospective slot without a processor', () => {
      const noProcessor = collectKnowledgeReservedRelativePaths([
        { id: 'i1', type: 'file', data: { relativePath: 'paper.pdf' as PosixRelativeFilePath } }
      ])
      expect(noProcessor).toEqual(new Set(['paper.pdf']))
    })

    it('does not reserve a prospective slot for a non-processed source extension', () => {
      const reserved = collectKnowledgeReservedRelativePaths(
        [{ id: 'i1', type: 'file', data: { relativePath: 'notes.md' as PosixRelativeFilePath } }],
        { fileProcessorId: 'some-processor' }
      )

      // `.md` is not a knowledge processing ext → no processed artifact is ever
      // emitted, so no prospective `.md` slot is reserved (only the source itself).
      expect(reserved).toEqual(new Set(['notes.md']))
    })

    it('reserves the prospective processed-markdown slot for a .pdf source', () => {
      const reserved = collectKnowledgeReservedRelativePaths(
        [{ id: 'i1', type: 'file', data: { relativePath: 'report.pdf' } }],
        { fileProcessorId: 'some-processor' }
      )

      expect(reserved).toEqual(new Set(['report.pdf', 'report.md']))
    })

    it('does not reserve a prospective slot for an .xls source', () => {
      // `.xls` reaches the index through AnydocReader, not a document_to_markdown
      // processor, so it never emits a `.md` artifact and needs no slot.
      const reserved = collectKnowledgeReservedRelativePaths(
        [{ id: 'i1', type: 'file', data: { relativePath: 'report.xls' as PosixRelativeFilePath } }],
        { fileProcessorId: 'some-processor' }
      )

      expect(reserved).toEqual(new Set(['report.xls']))
    })

    it('does not reserve a prospective slot for an OpenDocument source the base cannot process', () => {
      const reserved = collectKnowledgeReservedRelativePaths(
        [{ id: 'i1', type: 'file', data: { relativePath: 'legacy.odt' as PosixRelativeFilePath } }],
        { fileProcessorId: 'some-processor' }
      )

      expect(reserved).toEqual(new Set(['legacy.odt']))
    })

    it('reserves the pinned artifact, not the prospective slot, once the file is indexed', () => {
      // The pinned artifact has a name that is NOT the prospective slot, so the set
      // proves the prospective branch was suppressed (paper.md must be absent).
      const reserved = collectKnowledgeReservedRelativePaths(
        [
          {
            id: 'i1',
            type: 'file',
            data: {
              relativePath: 'paper.pdf' as PosixRelativeFilePath,
              indexedRelativePath: 'paper-out.md' as PosixRelativeFilePath
            }
          }
        ],
        { fileProcessorId: 'some-processor' }
      )

      expect(reserved).toEqual(new Set(['paper.pdf', 'paper-out.md']))
      expect(reserved.has('paper.md')).toBe(false)
    })

    it('skips the excluded item so a candidate path can be tested against the rest', () => {
      const reserved = collectKnowledgeReservedRelativePaths(
        [
          {
            id: 'self',
            type: 'url',
            data: { source: 'https://x', url: 'https://x', relativePath: 'x.md' as PosixRelativeFilePath }
          },
          { id: 'other', type: 'file', data: { relativePath: 'a.pdf' as PosixRelativeFilePath } }
        ],
        { excludeItemId: 'self' }
      )

      expect(reserved).toEqual(new Set(['a.pdf']))
    })
  })
})

describe('deleteKnowledgeItemFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    removeMock.mockResolvedValue(undefined)
    rmdirMock.mockResolvedValue(undefined)
  })

  it('removes file and captured url/note snapshot paths, skipping directories and uncaptured notes', async () => {
    await deleteKnowledgeItemFiles(BASE_ID, [
      { type: 'note', data: { source: 'n', content: 'x', relativePath: 'n.md' as PosixRelativeFilePath } },
      { type: 'url', data: { source: 'https://x', url: 'https://x', relativePath: 'x.md' as PosixRelativeFilePath } },
      { type: 'note', data: { source: 'uncaptured', content: 'y' } },
      { type: 'directory', data: { source: 'd', path: '/d' } },
      { type: 'file', data: { relativePath: 'a.pdf' as PosixRelativeFilePath } }
    ])

    expect(removeMock).toHaveBeenCalledTimes(3)
    expect(removeMock).toHaveBeenCalledWith(path.join(MATERIAL_DIR, 'n.md'))
    expect(removeMock).toHaveBeenCalledWith(path.join(MATERIAL_DIR, 'x.md'))
    expect(removeMock).toHaveBeenCalledWith(path.join(MATERIAL_DIR, 'a.pdf'))
  })

  it('removes both relativePath and indexedRelativePath when they differ', async () => {
    await deleteKnowledgeItemFiles(BASE_ID, [
      {
        type: 'file',
        data: { relativePath: 'a.pdf' as PosixRelativeFilePath, indexedRelativePath: 'a.md' as PosixRelativeFilePath }
      }
    ])

    expect(removeMock).toHaveBeenCalledTimes(2)
    expect(removeMock).toHaveBeenCalledWith(path.join(MATERIAL_DIR, 'a.pdf'))
    expect(removeMock).toHaveBeenCalledWith(path.join(MATERIAL_DIR, 'a.md'))
  })

  it('deduplicates identical relativePath and indexedRelativePath', async () => {
    await deleteKnowledgeItemFiles(BASE_ID, [
      {
        type: 'file',
        data: { relativePath: 'a.pdf' as PosixRelativeFilePath, indexedRelativePath: 'a.pdf' as PosixRelativeFilePath }
      }
    ])

    expect(removeMock).toHaveBeenCalledTimes(1)
    expect(removeMock).toHaveBeenCalledWith(path.join(MATERIAL_DIR, 'a.pdf'))
  })

  it('resolves when every removal succeeds (ENOENT idempotency is handled inside remove)', async () => {
    await expect(
      deleteKnowledgeItemFiles(BASE_ID, [{ type: 'file', data: { relativePath: 'a.pdf' as PosixRelativeFilePath } }])
    ).resolves.toBeUndefined()
  })

  it('propagates a non-ENOENT removal error', async () => {
    removeMock.mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    await expect(
      deleteKnowledgeItemFiles(BASE_ID, [{ type: 'file', data: { relativePath: 'a.pdf' as PosixRelativeFilePath } }])
    ).rejects.toThrow('busy')
  })

  it('prunes now-empty ancestor directories deepest-first (the directory data source shell)', async () => {
    await deleteKnowledgeItemFiles(BASE_ID, [
      { type: 'file', data: { relativePath: 'docs/sub/a.pdf' as PosixRelativeFilePath } },
      { type: 'file', data: { relativePath: 'docs/b.pdf' as PosixRelativeFilePath } }
    ])

    const prunedDirs = rmdirMock.mock.calls.map((call) => call[0])
    expect(prunedDirs).toEqual([path.join(MATERIAL_DIR, 'docs/sub'), path.join(MATERIAL_DIR, 'docs')])
  })

  it('leaves a top-level file with no ancestor directory to prune', async () => {
    await deleteKnowledgeItemFiles(BASE_ID, [
      { type: 'file', data: { relativePath: 'a.pdf' as PosixRelativeFilePath } }
    ])

    expect(rmdirMock).not.toHaveBeenCalled()
  })

  it('swallows a still-populated directory (ENOTEMPTY) without failing or warning', async () => {
    rmdirMock.mockRejectedValue(Object.assign(new Error('not empty'), { code: 'ENOTEMPTY' }))

    await expect(
      deleteKnowledgeItemFiles(BASE_ID, [
        { type: 'file', data: { relativePath: 'docs/a.pdf' as PosixRelativeFilePath } }
      ])
    ).resolves.toBeUndefined()
    expect(rmdirMock).toHaveBeenCalledWith(path.join(MATERIAL_DIR, 'docs'))
    // ENOTEMPTY/ENOENT are expected outcomes — they must not produce log noise.
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('warns (without throwing) on an unexpected prune error so it is not silently swallowed', async () => {
    rmdirMock.mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }))

    await expect(
      deleteKnowledgeItemFiles(BASE_ID, [
        { type: 'file', data: { relativePath: 'docs/a.pdf' as PosixRelativeFilePath } }
      ])
    ).resolves.toBeUndefined()
    expect(warnMock).toHaveBeenCalledWith(
      'Failed to prune empty knowledge material directory',
      expect.objectContaining({ dir: 'docs', code: 'EACCES' })
    )
  })
})

describe('deleteKnowledgeItemFilesBestEffort', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    removeMock.mockResolvedValue(undefined)
  })

  it('delegates to deleteKnowledgeItemFiles on the happy path without logging', async () => {
    await deleteKnowledgeItemFilesBestEffort(
      BASE_ID,
      [{ type: 'file', data: { relativePath: 'a.pdf' as PosixRelativeFilePath } }],
      {
        baseId: BASE_ID
      }
    )

    expect(removeMock).toHaveBeenCalledWith(path.join(MATERIAL_DIR, 'a.pdf'))
    expect(errorMock).not.toHaveBeenCalled()
  })

  it('swallows and logs a non-ENOENT removal failure instead of throwing', async () => {
    removeMock.mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }))

    await expect(
      deleteKnowledgeItemFilesBestEffort(
        BASE_ID,
        [{ type: 'file', data: { relativePath: 'a.pdf' as PosixRelativeFilePath } }],
        {
          baseId: BASE_ID
        }
      )
    ).resolves.toBeUndefined()
    expect(errorMock).toHaveBeenCalledTimes(1)
  })

  it('swallows and logs a reserved/unsafe relative path that would throw before any removal', async () => {
    await expect(
      deleteKnowledgeItemFilesBestEffort(
        BASE_ID,
        [{ type: 'file', data: { relativePath: '../escape.pdf' as PosixRelativeFilePath } }],
        {
          baseId: BASE_ID
        }
      )
    ).resolves.toBeUndefined()
    expect(removeMock).not.toHaveBeenCalled()
    expect(errorMock).toHaveBeenCalledTimes(1)
  })
})

describe('OCR artifact ownership and case-folded reservations', () => {
  it('deletes only the failed image, not its prospective sibling artifact', async () => {
    removeMock.mockClear()
    await deleteKnowledgeItemFiles(BASE_ID, [
      { type: 'file', data: { relativePath: 'photo.png' as PosixRelativeFilePath } }
    ])
    expect(removeMock).toHaveBeenCalledTimes(1)
    expect(removeMock).toHaveBeenCalledWith(getKnowledgeBaseFilePath(BASE_ID, 'photo.png'))
    expect(removeMock).not.toHaveBeenCalledWith(getKnowledgeBaseFilePath(BASE_ID, 'photo.md'))
  })

  it('reserves an unprocessed image artifact for scheduling but not for deletion', () => {
    const items = [{ type: 'file', data: { relativePath: 'photo.png' as PosixRelativeFilePath } }]
    expect(collectKnowledgeReservedRelativePaths(items)).toEqual(new Set(['photo.png']))
    expect(collectKnowledgeReservedRelativePaths(items, { fileProcessorId: null })).toEqual(
      new Set(['photo.png', 'photo.md'])
    )
  })

  it('keeps mixed-case same-stem image artifact names distinct', () => {
    const reserved = new Set<string>()
    expect(reserveImportedFileRelativePath('Photo.jpg', true, reserved)).toBe('Photo.jpg')
    expect(reserveImportedFileRelativePath('photo.png', true, reserved)).toBe('photo_1.png')
  })
})

describe('stored POSIX artifact names', () => {
  it.each([String.raw`\report.pdf`, String.raw`folder/a\b.pdf`])('preserves literal backslashes in %s', (source) => {
    expect(getProcessedMarkdownRelativePath(source)).toBe(source.slice(0, -4) + '.md')
    expect(
      collectKnowledgeReservedRelativePaths([{ type: 'file', data: { relativePath: source } }], {
        fileProcessorId: null
      })
    ).toContain(source.slice(0, -4) + '.md')
  })
})
