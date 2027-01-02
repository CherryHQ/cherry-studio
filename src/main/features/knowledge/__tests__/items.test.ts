import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { KnowledgeAddItemInput, KnowledgeItem, KnowledgeItemOf } from '@shared/data/types/knowledge'
import type { AbsoluteFilePath } from '@shared/types/file'
import type { PosixRelativeFilePath } from '@shared/utils/file'

import type { MaterialFieldSource } from '../items'
import type * as PathStorage from '../pathStorage'

const { probeKnowledgeFileMock, probeKnowledgeSourcePathMock } = vi.hoisted(() => ({
  probeKnowledgeFileMock: vi.fn(),
  probeKnowledgeSourcePathMock: vi.fn()
}))

vi.mock('../pathStorage', async () => {
  const actual = await vi.importActual<typeof PathStorage>('../pathStorage')
  return {
    ...actual,
    probeKnowledgeFile: probeKnowledgeFileMock,
    probeKnowledgeSourcePath: probeKnowledgeSourcePathMock
  }
})

const {
  canKnowledgeItemReacquireSource,
  classifyKnowledgeAddInputSource,
  classifyKnowledgeItemReacquireSource,
  classifyKnowledgeItemRestoreSource,
  isIndexableKnowledgeItem,
  toMaterialRelativePath
} = await import('../items')

function createItem(type: KnowledgeItem['type']): KnowledgeItem {
  const base = {
    id: `${type}-1`,
    baseId: 'kb-1',
    groupId: null,
    status: 'processing',
    error: null,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z'
  } as const

  switch (type) {
    case 'file':
      return {
        ...base,
        type,
        data: { source: '/docs/file.md', relativePath: 'file.md' as PosixRelativeFilePath }
      }
    case 'url':
      return { ...base, type, data: { source: 'https://example.com', url: 'https://example.com' } }
    case 'note':
      return { ...base, type, data: { source: 'note', content: 'note' } }
    case 'directory':
      return { ...base, type, data: { source: '/docs' } }
  }
}

describe('indexable knowledge item helpers', () => {
  it('recognizes file, url, and note as indexable leaves', () => {
    const items = ['file', 'url', 'note', 'directory'].map((type) => createItem(type as KnowledgeItem['type']))

    expect(items.map((item) => isIndexableKnowledgeItem(item))).toEqual([true, true, true, false])
  })
})

describe('classifyKnowledgeItemRestoreSource', () => {
  it('probes pinned URL snapshots and distinguishes missing from unverifiable', async () => {
    const item = createItem('url') as KnowledgeItemOf<'url'>
    item.data.relativePath = 'child.md' as PosixRelativeFilePath
    probeKnowledgeFileMock.mockResolvedValueOnce('missing').mockResolvedValueOnce('unverifiable')
    await expect(classifyKnowledgeItemRestoreSource('kb-1', item)).resolves.toBe('missing')
    await expect(classifyKnowledgeItemRestoreSource('kb-1', item)).resolves.toBe('unverifiable')
    expect(probeKnowledgeFileMock).toHaveBeenCalledWith('kb-1', 'child.md')
  })

  beforeEach(() => {
    vi.clearAllMocks()
    probeKnowledgeFileMock.mockResolvedValue('readable')
    probeKnowledgeSourcePathMock.mockResolvedValue('readable')
  })

  it('checks a directory against its original folder path', async () => {
    probeKnowledgeSourcePathMock.mockResolvedValue('missing')

    await expect(classifyKnowledgeItemRestoreSource('kb-1', createItem('directory'))).resolves.toBe('missing')
    expect(probeKnowledgeSourcePathMock).toHaveBeenCalledWith('/docs', 'directory')
    expect(probeKnowledgeFileMock).not.toHaveBeenCalled()
  })

  it.each(['file.md', 'processed/file.md'])('keeps a processed document when %s is unverifiable', async (path) => {
    const file: KnowledgeItemOf<'file'> = {
      ...(createItem('file') as KnowledgeItemOf<'file'>),
      data: {
        source: '/docs/file.md',
        relativePath: 'file.md' as PosixRelativeFilePath,
        indexedRelativePath: 'processed/file.md' as PosixRelativeFilePath
      }
    }

    probeKnowledgeFileMock.mockImplementation(async (_baseId, filePath) =>
      filePath === path ? 'unverifiable' : 'readable'
    )
    await expect(classifyKnowledgeItemRestoreSource('kb-1', file)).resolves.toBe('unverifiable')
    expect(probeKnowledgeSourcePathMock).not.toHaveBeenCalled()
  })

  it('restores a file whose original is gone, since the copy is what gets restored', async () => {
    probeKnowledgeSourcePathMock.mockResolvedValue('missing')

    await expect(classifyKnowledgeItemRestoreSource('kb-1', createItem('file'))).resolves.toBe('rebuildable')
  })

  it('needs no disk copy for notes or URLs that have never been captured', async () => {
    await expect(classifyKnowledgeItemRestoreSource('kb-1', createItem('note'))).resolves.toBe('rebuildable')
    await expect(classifyKnowledgeItemRestoreSource('kb-1', createItem('url'))).resolves.toBe('rebuildable')
    expect(probeKnowledgeFileMock).not.toHaveBeenCalled()
    expect(probeKnowledgeSourcePathMock).not.toHaveBeenCalled()
  })

  it('distinguishes an unverifiable source from a missing one', async () => {
    probeKnowledgeSourcePathMock.mockResolvedValue('unverifiable')

    await expect(classifyKnowledgeItemRestoreSource('kb-1', createItem('directory'))).resolves.toBe('unverifiable')
  })
})

describe('classifyKnowledgeItemReacquireSource', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    probeKnowledgeFileMock.mockResolvedValue('readable')
    probeKnowledgeSourcePathMock.mockResolvedValue('readable')
  })

  it('checks a file against the user’s original path, not this base’s copy', async () => {
    probeKnowledgeSourcePathMock.mockResolvedValue('missing')

    await expect(classifyKnowledgeItemReacquireSource(createItem('file'))).resolves.toBe('missing')
    expect(probeKnowledgeSourcePathMock).toHaveBeenCalledWith('/docs/file.md', 'file')
    expect(probeKnowledgeFileMock).not.toHaveBeenCalled()
  })

  it('ignores a file’s processed artifact — re-acquisition regenerates it from the original', async () => {
    const file: KnowledgeItemOf<'file'> = {
      ...(createItem('file') as KnowledgeItemOf<'file'>),
      data: {
        source: '/docs/file.md',
        relativePath: 'file.md' as PosixRelativeFilePath,
        indexedRelativePath: 'processed/file.md' as PosixRelativeFilePath
      }
    }

    await expect(classifyKnowledgeItemReacquireSource(file)).resolves.toBe('rebuildable')
    expect(probeKnowledgeSourcePathMock).toHaveBeenCalledWith('/docs/file.md', 'file')
    expect(probeKnowledgeFileMock).not.toHaveBeenCalled()
  })

  it('checks a directory against its original folder path', async () => {
    await expect(classifyKnowledgeItemReacquireSource(createItem('directory'))).resolves.toBe('rebuildable')
    expect(probeKnowledgeSourcePathMock).toHaveBeenCalledWith('/docs', 'directory')
  })

  it('treats note and url items as always rebuildable without touching disk', async () => {
    await expect(classifyKnowledgeItemReacquireSource(createItem('note'))).resolves.toBe('rebuildable')
    await expect(classifyKnowledgeItemReacquireSource(createItem('url'))).resolves.toBe('rebuildable')
    expect(probeKnowledgeSourcePathMock).not.toHaveBeenCalled()
  })

  it('reports a source that is not an absolute path as missing instead of throwing', async () => {
    const file: KnowledgeItemOf<'file'> = {
      ...(createItem('file') as KnowledgeItemOf<'file'>),
      data: { source: 'Data/Files/abc.pdf', relativePath: 'abc.pdf' as PosixRelativeFilePath }
    }

    await expect(classifyKnowledgeItemReacquireSource(file)).resolves.toBe('missing')
    expect(probeKnowledgeSourcePathMock).not.toHaveBeenCalled()
  })

  it('distinguishes an unverifiable source from a missing one', async () => {
    probeKnowledgeSourcePathMock.mockResolvedValue('unverifiable')

    await expect(classifyKnowledgeItemReacquireSource(createItem('file'))).resolves.toBe('unverifiable')
  })
})

describe('canKnowledgeItemReacquireSource', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    probeKnowledgeFileMock.mockResolvedValue('readable')
    probeKnowledgeSourcePathMock.mockResolvedValue('readable')
  })

  it('is true only for a readable source', async () => {
    await expect(canKnowledgeItemReacquireSource(createItem('directory'))).resolves.toBe(true)
  })

  it('is false for both a missing and an unverifiable source', async () => {
    probeKnowledgeSourcePathMock.mockResolvedValueOnce('missing')
    await expect(canKnowledgeItemReacquireSource(createItem('directory'))).resolves.toBe(false)

    probeKnowledgeSourcePathMock.mockResolvedValueOnce('unverifiable')
    await expect(canKnowledgeItemReacquireSource(createItem('directory'))).resolves.toBe(false)
  })
})

describe('classifyKnowledgeAddInputSource', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    probeKnowledgeFileMock.mockResolvedValue('readable')
    probeKnowledgeSourcePathMock.mockResolvedValue('readable')
  })

  it('probes file inputs against data.path and optional indexedPath', async () => {
    const fileInput: KnowledgeAddItemInput = {
      type: 'file',
      data: {
        source: '/docs/report.pdf',
        path: '/docs/report.pdf' as AbsoluteFilePath,
        indexedPath: '/docs/report.md' as AbsoluteFilePath
      }
    }

    await expect(classifyKnowledgeAddInputSource(fileInput)).resolves.toBe('rebuildable')
    expect(probeKnowledgeSourcePathMock).toHaveBeenNthCalledWith(1, '/docs/report.pdf', 'file')
    expect(probeKnowledgeSourcePathMock).toHaveBeenNthCalledWith(2, '/docs/report.md', 'file')

    probeKnowledgeSourcePathMock.mockResolvedValueOnce('readable').mockResolvedValueOnce('missing')
    await expect(classifyKnowledgeAddInputSource(fileInput)).resolves.toBe('missing')
  })

  it('probes directory inputs with directory kind and reports non-absolute paths as missing', async () => {
    probeKnowledgeSourcePathMock.mockResolvedValueOnce('unverifiable')
    await expect(
      classifyKnowledgeAddInputSource({ type: 'directory', data: { source: '/docs/folder' } })
    ).resolves.toBe('unverifiable')
    expect(probeKnowledgeSourcePathMock).toHaveBeenCalledWith('/docs/folder', 'directory')

    probeKnowledgeSourcePathMock.mockClear()
    await expect(
      classifyKnowledgeAddInputSource({ type: 'directory', data: { source: 'relative/folder' } })
    ).resolves.toBe('missing')
    expect(probeKnowledgeSourcePathMock).not.toHaveBeenCalled()
  })

  it('skips disk probes for notes and snapshotless URLs, and probes URL snapshotPath when set', async () => {
    await expect(
      classifyKnowledgeAddInputSource({ type: 'note', data: { source: 'Note', content: 'Body' } })
    ).resolves.toBe('rebuildable')
    await expect(
      classifyKnowledgeAddInputSource({
        type: 'url',
        data: { source: 'https://example.com', url: 'https://example.com' }
      })
    ).resolves.toBe('rebuildable')
    expect(probeKnowledgeSourcePathMock).not.toHaveBeenCalled()

    probeKnowledgeSourcePathMock.mockResolvedValueOnce('missing')
    await expect(
      classifyKnowledgeAddInputSource({
        type: 'url',
        data: {
          source: 'https://example.com',
          url: 'https://example.com',
          snapshotPath: '/tmp/snapshot.md' as AbsoluteFilePath
        }
      })
    ).resolves.toBe('missing')
    expect(probeKnowledgeSourcePathMock).toHaveBeenCalledWith('/tmp/snapshot.md', 'file')
  })
})

describe('toMaterialRelativePath', () => {
  it('uses a file’s stored relativePath when there is no processed artifact', () => {
    const file: MaterialFieldSource = {
      id: 'file-1',
      type: 'file',
      data: { source: '/docs/report.pdf', relativePath: 'report.pdf' as PosixRelativeFilePath }
    }
    expect(toMaterialRelativePath(file)).toBe('report.pdf')
  })

  it('prefers a file’s processed-artifact path (indexedRelativePath) over the source path', () => {
    const file: MaterialFieldSource = {
      id: 'file-2',
      type: 'file',
      data: {
        source: '/docs/report.pdf',
        relativePath: 'report.pdf' as PosixRelativeFilePath,
        indexedRelativePath: 'report.md' as PosixRelativeFilePath
      }
    }
    expect(toMaterialRelativePath(file)).toBe('report.md')
  })

  it('uses a url’s captured snapshot path once it has one (the real raw/ file, matching the migrator)', () => {
    const url: MaterialFieldSource = {
      id: 'url-1',
      type: 'url',
      data: {
        source: 'https://example.com',
        url: 'https://example.com',
        relativePath: 'example-page.md' as PosixRelativeFilePath
      }
    }
    expect(toMaterialRelativePath(url)).toBe('example-page.md')
  })

  it('uses a note’s captured snapshot path once it has one (the real raw/ file, matching the migrator)', () => {
    const note: MaterialFieldSource = {
      id: 'note-1',
      type: 'note',
      data: { source: 'My note', content: 'hello', relativePath: 'My note.md' as PosixRelativeFilePath }
    }
    expect(toMaterialRelativePath(note)).toBe('My note.md')
  })

  it('throws for a url that has not been captured yet — a snapshot is always materialized first', () => {
    const url: MaterialFieldSource = {
      id: 'url-2',
      type: 'url',
      data: { source: 'https://example.com', url: 'https://example.com' }
    }
    expect(() => toMaterialRelativePath(url)).toThrow('has no captured snapshot relativePath')
  })

  it('throws for a note that has not been captured yet — a snapshot is always materialized first', () => {
    const note: MaterialFieldSource = {
      id: 'note-2',
      type: 'note',
      data: { source: 'My note', content: 'hello' }
    }
    expect(() => toMaterialRelativePath(note)).toThrow('has no captured snapshot relativePath')
  })
})
