import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { KnowledgeItem, KnowledgeItemOf } from '@shared/data/types/knowledge'
import type { PosixRelativeFilePath } from '@shared/utils/file'

const {
  chooseDirectoryPathPrefixMock,
  knowledgeItemCreateActiveMock,
  knowledgeItemUpdateStatusMock,
  knowledgeItemUpdateDirectoryRelativePathMock,
  knowledgeItemGetItemsByBaseIdMock,
  knowledgeItemGetByIdMock,
  loggerWarnMock
} = vi.hoisted(() => ({
  chooseDirectoryPathPrefixMock: vi.fn(),
  knowledgeItemCreateActiveMock: vi.fn(),
  knowledgeItemUpdateStatusMock: vi.fn(),
  knowledgeItemUpdateDirectoryRelativePathMock: vi.fn(),
  knowledgeItemGetItemsByBaseIdMock: vi.fn(),
  knowledgeItemGetByIdMock: vi.fn(),
  loggerWarnMock: vi.fn()
}))

vi.mock('@data/services/KnowledgeItemService', () => ({
  knowledgeItemService: {
    createActive: knowledgeItemCreateActiveMock,
    updateStatus: knowledgeItemUpdateStatusMock,
    updateDirectoryRelativePath: knowledgeItemUpdateDirectoryRelativePathMock,
    getItemsByBaseId: knowledgeItemGetItemsByBaseIdMock,
    getById: knowledgeItemGetByIdMock
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      warn: loggerWarnMock
    })
  }
}))

vi.mock('../../pipeline/sources/directory', () => ({
  chooseDirectoryPathPrefix: chooseDirectoryPathPrefixMock
}))

const { createExpandedDirectoryChildren, pinDirectoryPathPrefix } = await import('../prepareItem')

const baseId = 'kb-1'

function createDirectoryItem(id = 'dir-1', groupId: string | null = null): KnowledgeItemOf<'directory'> {
  return {
    id,
    baseId,
    groupId,
    type: 'directory',
    data: { source: id },
    status: 'processing',
    error: null,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z'
  }
}

function createFileItem(id = 'file-1', groupId: string | null = null): KnowledgeItemOf<'file'> {
  return {
    id,
    baseId,
    groupId,
    type: 'file',
    data: {
      source: `/docs/${id}.md`,
      relativePath: `${id}.md` as PosixRelativeFilePath
    },
    status: 'processing',
    error: null,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z'
  }
}

describe('prepareItem', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    chooseDirectoryPathPrefixMock.mockReturnValue('docs')
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([])
    knowledgeItemCreateActiveMock.mockImplementation((_baseId: string, item: Partial<KnowledgeItem>) => ({
      id: `${item.type}-created`,
      baseId,
      groupId: item.groupId ?? null,
      type: item.type,
      data: item.data,
      status: item.type === 'directory' ? 'preparing' : 'processing',
      error: null,
      createdAt: '2026-04-08T00:00:00.000Z',
      updatedAt: '2026-04-08T00:00:00.000Z'
    }))
    knowledgeItemUpdateStatusMock.mockImplementation(
      (id: string, status: KnowledgeItem['status'], update: { error?: string | null } = {}) => ({
        id,
        baseId,
        groupId: null,
        type: id.startsWith('file') ? 'file' : 'note',
        data: { source: id, content: id },
        status,
        error: update.error ?? null,
        createdAt: '2026-04-08T00:00:00.000Z',
        updatedAt: '2026-04-08T00:00:00.000Z'
      })
    )
  })

  it('pins the deduped prefix onto the container and returns it', () => {
    const root = createDirectoryItem('dir-root')
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('dir-root-prefix')

    expect(pinDirectoryPathPrefix(baseId, root)).toBe('dir-root-prefix')

    expect(knowledgeItemUpdateDirectoryRelativePathMock).toHaveBeenCalledWith(root.id, 'dir-root-prefix')
  })

  // Diagnostics (PR #31408 f7): a pinned prefix that had to be re-picked (only possible when
  // another item occupies the old name) changes material identities and can orphan citations —
  // the one case where the rename must leave a trail, never a silent shift.
  it('warns with the old and new prefixes when a pinned prefix gets re-picked', () => {
    const root = createDirectoryItem('dir-root')
    root.data = { source: '/abs/docs', relativePath: 'docs_1' as PosixRelativeFilePath }
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('docs')

    pinDirectoryPathPrefix(baseId, root)

    expect(loggerWarnMock).toHaveBeenCalledWith('Directory expansion re-picked an occupied prefix', {
      baseId,
      itemId: root.id,
      previousPrefix: 'docs_1',
      pathPrefix: 'docs'
    })
  })

  it('stays silent when the chosen prefix equals the pinned one (the normal keep path)', () => {
    const root = createDirectoryItem('dir-root')
    root.data = { source: '/abs/docs', relativePath: 'docs_1' as PosixRelativeFilePath }
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('docs_1')

    pinDirectoryPathPrefix(baseId, root)

    expect(loggerWarnMock).not.toHaveBeenCalled()
  })

  it('stays silent for a never-pinned container taking its first prefix', () => {
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('docs')

    pinDirectoryPathPrefix(baseId, createDirectoryItem('dir-new'))

    expect(loggerWarnMock).not.toHaveBeenCalled()
  })

  // Regression (PR #31408 f8, I1): the chooser may reuse a nested container's ancestor-
  // relative namespace only when it still sits inside the current parent prefix — so the
  // parent's pinned namespace must be handed to it at pin time for scan-created subfolders.
  it('hands the parent container\u2019s pinned namespace to the chooser for a scanned subfolder', () => {
    const nested = createDirectoryItem('dir-nested', 'dir-parent')
    nested.data = { source: '/abs/project/docs', relativePath: 'project/docs' as PosixRelativeFilePath }
    knowledgeItemGetByIdMock.mockReturnValueOnce({
      ...createDirectoryItem('dir-parent'),
      data: { source: '/abs/project', relativePath: 'project' as PosixRelativeFilePath }
    })
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('project/docs')

    expect(pinDirectoryPathPrefix(baseId, nested)).toBe('project/docs')

    expect(chooseDirectoryPathPrefixMock.mock.calls[0][2]).toBe('project')
    expect(knowledgeItemUpdateDirectoryRelativePathMock).toHaveBeenCalledWith(nested.id, 'project/docs')
  })

  it('passes no parent namespace for a top-level container', () => {
    pinDirectoryPathPrefix(baseId, createDirectoryItem('dir-root'))

    expect(chooseDirectoryPathPrefixMock.mock.calls[0][2]).toBeUndefined()
    expect(knowledgeItemGetByIdMock).not.toHaveBeenCalled()
  })

  it('passes no parent namespace when the parent is not a pinned directory', () => {
    const nested = createDirectoryItem('dir-nested', 'file-parent')
    knowledgeItemGetByIdMock.mockReturnValueOnce(createFileItem('file-parent', null))

    pinDirectoryPathPrefix(baseId, nested)

    expect(chooseDirectoryPathPrefixMock.mock.calls[0][2]).toBeUndefined()
  })

  it('excludes the container itself from the reserved names so a reindex keeps its own prefix', () => {
    // On reindex the directory already owns its `relativePath` prefix (`docs`). If it
    // counted itself as reserved, expansion would dedupe it to `docs_1` every run.
    const root = createDirectoryItem('dir-root')
    // Pin the container's own prefix, as if it had already been indexed once.
    root.data = { source: '/abs/docs', relativePath: 'docs' as PosixRelativeFilePath }
    const sibling = createFileItem('file-sibling') // top-level relativePath `file-sibling.md`
    knowledgeItemGetItemsByBaseIdMock.mockReturnValueOnce([root, sibling])

    pinDirectoryPathPrefix(baseId, root)

    const reserved = chooseDirectoryPathPrefixMock.mock.calls[0][1] as Set<string>
    expect(reserved.has('docs')).toBe(false)
    // Sibling names are still reserved — only the container under reindex is exempt.
    expect(reserved.has('file-sibling.md')).toBe(true)
  })

  it('keeps a deleting directory’s prefix reserved, since its cleanup still removes that folder', () => {
    const deletingDir: KnowledgeItemOf<'directory'> = {
      id: 'dir-deleting',
      baseId,
      groupId: null,
      type: 'directory',
      data: { source: '/old/docs', relativePath: 'docs' as PosixRelativeFilePath },
      status: 'deleting',
      error: null,
      createdAt: '2026-04-08T00:00:00.000Z',
      updatedAt: '2026-04-08T00:00:00.000Z'
    }
    knowledgeItemGetItemsByBaseIdMock.mockImplementation((_baseId: string, options?: { includeDeleting?: boolean }) =>
      options?.includeDeleting ? [deletingDir] : []
    )

    pinDirectoryPathPrefix(baseId, createDirectoryItem('dir-new'))

    const reserved = chooseDirectoryPathPrefixMock.mock.calls[0][1] as Set<string>
    expect(reserved.has('docs')).toBe(true)
  })

  // Regression (PR #31408 f9, I1): rows written before namespace pinning existed (frozen base
  // 3019fa86) carry no `relativePath` on scan-created subfolders. The caller now recovers the
  // ancestor-relative namespace from the nearest pinned ancestor's pin plus the source-relative
  // chain, and hands it to the chooser as its fourth argument.
  it('offers the recovered namespace to the chooser for a legacy row without a pin', () => {
    const nested = createDirectoryItem('dir-nested', 'dir-parent')
    nested.data = { source: '/abs/project/docs' } // legacy shape: source only
    knowledgeItemGetByIdMock.mockReturnValueOnce({
      ...createDirectoryItem('dir-parent'),
      data: { source: '/abs/project', relativePath: 'project' as PosixRelativeFilePath }
    })
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('project/docs')

    expect(pinDirectoryPathPrefix(baseId, nested)).toBe('project/docs')

    expect(chooseDirectoryPathPrefixMock.mock.calls[0][3]).toBe('project/docs')
    expect(knowledgeItemUpdateDirectoryRelativePathMock).toHaveBeenCalledWith(nested.id, 'project/docs')
  })

  it('walks through unpinned intermediate ancestors to the nearest pinned one', () => {
    // deep (unpinned) → docs (unpinned) → project (pinned `project`): the recovered namespace
    // spans the whole source-relative chain, not just one segment.
    const deep = createDirectoryItem('dir-deep', 'dir-docs')
    deep.data = { source: '/abs/project/docs/deep' }
    knowledgeItemGetByIdMock
      .mockReturnValueOnce({ ...createDirectoryItem('dir-docs', 'dir-parent'), data: { source: '/abs/project/docs' } })
      .mockReturnValueOnce({
        ...createDirectoryItem('dir-parent'),
        data: { source: '/abs/project', relativePath: 'project' as PosixRelativeFilePath }
      })
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('project/docs/deep')

    expect(pinDirectoryPathPrefix(baseId, deep)).toBe('project/docs/deep')

    expect(chooseDirectoryPathPrefixMock.mock.calls[0][3]).toBe('project/docs/deep')
  })

  it('offers no recovery when the legacy source no longer nests under the pinned ancestor', () => {
    // Corrupt/moved state: `docs` now lives outside the ancestor's source — recovery must bail
    // (bytes would land outside the ancestor shell) and the ordinary fresh selection applies.
    const nested = createDirectoryItem('dir-nested', 'dir-parent')
    nested.data = { source: '/elsewhere/docs' }
    knowledgeItemGetByIdMock.mockReturnValueOnce({
      ...createDirectoryItem('dir-parent'),
      data: { source: '/abs/project', relativePath: 'project' as PosixRelativeFilePath }
    })
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('docs')

    expect(pinDirectoryPathPrefix(baseId, nested)).toBe('docs')

    expect(chooseDirectoryPathPrefixMock.mock.calls[0][3]).toBeUndefined()
    // Diagnostics (f9): the rejected recovery must leave a trail — bytes escaping the ancestor
    // shell mean the row is corrupt and the rename is a real identity shift.
    expect(loggerWarnMock).toHaveBeenCalledWith(
      'Directory namespace recovery rejected',
      expect.objectContaining({ itemId: nested.id, reason: 'source-not-nested-under-ancestor' })
    )
  })

  it('offers no recovery for a row that already owns a pin (the f7/f8 reuse rules own it)', () => {
    const nested = createDirectoryItem('dir-nested', 'dir-parent')
    nested.data = { source: '/abs/project/docs', relativePath: 'project/docs' as PosixRelativeFilePath }
    knowledgeItemGetByIdMock.mockReturnValueOnce({
      ...createDirectoryItem('dir-parent'),
      data: { source: '/abs/project', relativePath: 'project' as PosixRelativeFilePath }
    })
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('project/docs')

    pinDirectoryPathPrefix(baseId, nested)

    expect(chooseDirectoryPathPrefixMock.mock.calls[0][3]).toBeUndefined()
  })

  it('terminates the ancestor walk on a groupId cycle', () => {
    // Corrupt rows: parent chain loops. The recovery must stop (visited guard), not hang,
    // and fall through to the ordinary selection.
    const nested = createDirectoryItem('dir-nested', 'dir-a')
    nested.data = { source: '/abs/project/docs' }
    knowledgeItemGetByIdMock
      .mockReturnValueOnce({ ...createDirectoryItem('dir-a', 'dir-b'), data: { source: '/abs/project' } })
      .mockReturnValueOnce({ ...createDirectoryItem('dir-b', 'dir-a'), data: { source: '/abs' } })
      .mockReturnValue({ ...createDirectoryItem('dir-a', 'dir-b'), data: { source: '/abs/project' } })
    chooseDirectoryPathPrefixMock.mockReturnValueOnce('docs')

    expect(pinDirectoryPathPrefix(baseId, nested)).toBe('docs')
  })

  it('creates rows for an expanded tree and returns only file leaves', async () => {
    const root = createDirectoryItem('dir-root')
    const childDir = createDirectoryItem('dir-child', root.id)
    const childFile = createFileItem('file-child', childDir.id)
    knowledgeItemCreateActiveMock.mockReturnValueOnce(childDir).mockReturnValueOnce(childFile)

    await expect(
      createExpandedDirectoryChildren(
        baseId,
        root,
        [{ type: 'directory', data: childDir.data, children: [{ type: 'file', data: childFile.data }] }],
        new AbortController().signal
      )
    ).resolves.toEqual([childFile])

    expect(knowledgeItemCreateActiveMock).toHaveBeenNthCalledWith(1, baseId, {
      groupId: root.id,
      type: 'directory',
      data: childDir.data
    })
    expect(knowledgeItemCreateActiveMock).toHaveBeenNthCalledWith(2, baseId, {
      groupId: childDir.id,
      type: 'file',
      data: childFile.data
    })
    // `childDir` is a directory: it's created active as `preparing` by `createActive`,
    // then flipped to `processing` once its own children finish being created.
    expect(knowledgeItemUpdateStatusMock).toHaveBeenCalledWith(childDir.id, 'processing')
  })

  it('marks an empty directory root failed and returns no leaves', async () => {
    const root = createDirectoryItem('dir-root')

    await expect(createExpandedDirectoryChildren(baseId, root, [], new AbortController().signal)).resolves.toEqual([])

    expect(loggerWarnMock).toHaveBeenCalledWith('Directory expansion produced no indexable files', {
      baseId,
      itemId: root.id,
      source: root.data.source
    })
    expect(knowledgeItemUpdateStatusMock).toHaveBeenCalledWith(root.id, 'failed', {
      error: 'Directory contains no indexable files'
    })
  })

  it('creates no children once the runtime signal is aborted', async () => {
    const root = createDirectoryItem('dir-root')
    const controller = new AbortController()
    const abortError = new Error('interrupted')
    controller.abort(abortError)

    await expect(
      createExpandedDirectoryChildren(
        baseId,
        root,
        [
          {
            type: 'file',
            data: { source: '/docs/file-child.md', relativePath: 'file-child.md' as PosixRelativeFilePath }
          }
        ],
        controller.signal
      )
    ).rejects.toBe(abortError)

    expect(knowledgeItemCreateActiveMock).not.toHaveBeenCalled()
    expect(knowledgeItemUpdateStatusMock).not.toHaveBeenCalled()
  })
})
