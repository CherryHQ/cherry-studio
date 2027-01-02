import { MockMainCacheServiceExport } from '@test-mocks/main/CacheService'
import { describe, expect, it } from 'vitest'

import type { KnowledgeItem } from '@shared/data/types/knowledge'
import { KeyedMutex } from '@shared/utils/async'
import type { PosixRelativeFilePath } from '@shared/utils/file'

import { getKnowledgeBaseFilePath } from '../../pathStorage'
import {
  createCtx,
  createDirectoryItem,
  createFileItem,
  createNoteItem,
  createExpandedDirectoryChildrenMock,
  createPrepareRootJobHandler,
  deleteItemsByIdsMock,
  deleteKnowledgeItemFilesBestEffortMock,
  deleteMaterialsMock,
  expandDirectoryOwnerToTreeMock,
  ingestionService,
  knowledgeItemGetByIdMock,
  knowledgeItemGetItemsByBaseIdMock,
  knowledgeItemGetSubtreeItemsMock,
  knowledgeItemSetSubtreeStatusMock,
  knowledgeItemUpdateStatusMock,
  knowledgeLockManager,
  pinDirectoryPathPrefixMock,
  removeDirMock,
  scheduleItemMock
} from './jobHandlerTestUtils'

/** A directory container whose `raw/<prefix>` was pinned by a prior attempt (pin-before-copy). */
function createPinnedDirectoryItem(relativePath: string) {
  const container = createDirectoryItem()
  return { ...container, data: { ...container.data, relativePath } }
}

// Real directory expansion creates files, never notes.
function createExpandedFile(id: string, parent: string, status: 'processing' | 'deleting' = 'processing') {
  const file = createFileItem(id, status)
  const relativePath = `${parent}/${id}.pdf` as PosixRelativeFilePath
  return { ...file, groupId: parent, data: { source: `/${relativePath}`, relativePath } }
}

describe('prepare-root job handler', () => {
  it.each(['note', 'hidden-file', 'hidden-directory'])(
    'preserves independently added notes in prepare-root retry cleanup: %s',
    async (kind) => {
      const root = createDirectoryItem('dir-1')
      const note =
        kind === 'note' ? createNoteItem('independent-note', 'dir-1') : createExpandedFile('independent-note', 'dir-1')
      if (kind !== 'note')
        note.data.source = kind === 'hidden-file' ? '/dir-1/.independent.md' : '/dir-1/.private/independent.md'
      knowledgeItemGetByIdMock.mockReturnValue(root)
      knowledgeItemGetSubtreeItemsMock.mockReturnValue([note])
      const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
      await expect(handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }))).rejects.toThrow(
        'independently added documents'
      )
      expect(deleteMaterialsMock).not.toHaveBeenCalled()
      expect(deleteKnowledgeItemFilesBestEffortMock).not.toHaveBeenCalled()
      expect(deleteItemsByIdsMock).not.toHaveBeenCalled()
      expect(removeDirMock).not.toHaveBeenCalled()
      expect(expandDirectoryOwnerToTreeMock).not.toHaveBeenCalled()
      expect(note.type === 'note' ? note.data.content : note.data.source).toBe(
        kind === 'note'
          ? 'hello independent-note'
          : kind === 'hidden-file'
            ? '/dir-1/.independent.md'
            : '/dir-1/.private/independent.md'
      )
    }
  )

  it.each(['doc.md', 'nested/doc.md'])('protects individually added %s on prepare retry', async (source) => {
    const root = createPinnedDirectoryItem('docs')
    const nested = { ...createDirectoryItem('nested'), groupId: 'dir-1', data: { source: '/dir-1/nested' } }
    const placedFile = {
      ...createFileItem('approved-doc', 'completed'),
      groupId: 'dir-1',
      data: { source: `/dir-1/${source}`, relativePath: 'doc.md' as PosixRelativeFilePath }
    }
    knowledgeItemGetByIdMock.mockReturnValue(root)
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([nested, placedFile])
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    await expect(handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }))).rejects.toThrow(
      'independently added documents'
    )
    expect(deleteMaterialsMock).not.toHaveBeenCalled()
    expect(deleteKnowledgeItemFilesBestEffortMock).not.toHaveBeenCalled()
    expect(deleteItemsByIdsMock).not.toHaveBeenCalled()
    expect(removeDirMock).not.toHaveBeenCalled()
    expect(expandDirectoryOwnerToTreeMock).not.toHaveBeenCalled()
  })

  it('clears stale expansion and schedules recreated leaves', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(knowledgeItemGetSubtreeItemsMock).toHaveBeenCalledWith('kb-1', ['dir-1'])
    // Nothing to purge (no prior expansion) — purgeKnowledgeSubtreeWithinLock is a no-op for an empty subtree.
    expect(deleteItemsByIdsMock).not.toHaveBeenCalled()
    expect(expandDirectoryOwnerToTreeMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dir-1' }),
      'kb-1',
      'dir-1',
      expect.any(AbortSignal),
      expect.any(Function)
    )
    expect(scheduleItemMock).toHaveBeenCalledWith('kb-1', 'leaf-1', 'prepare-job')
  })

  it('pins the prefix before copying and creates child rows only after the copy', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    // A crash mid-copy must leave the pinned prefix for the retry to reclaim, and no child row may
    // point at bytes that have not landed yet.
    expect(pinDirectoryPathPrefixMock.mock.invocationCallOrder[0]).toBeLessThan(
      expandDirectoryOwnerToTreeMock.mock.invocationCallOrder[0]
    )
    expect(expandDirectoryOwnerToTreeMock.mock.invocationCallOrder[0]).toBeLessThan(
      createExpandedDirectoryChildrenMock.mock.invocationCallOrder[0]
    )
  })

  it('leaves the base lock free while the directory copies', async () => {
    const lock = new KeyedMutex()
    const handler = createPrepareRootJobHandler(lock, ingestionService)
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    let releaseCopy!: () => void
    const copyStarted = new Promise<void>((resolveStarted) => {
      expandDirectoryOwnerToTreeMock.mockImplementationOnce(
        () =>
          new Promise((resolveCopy) => {
            releaseCopy = () => resolveCopy([])
            resolveStarted()
          })
      )
    })

    const execution = handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))
    await copyStarted

    // Any other mutation on the same base (delete, add, an index write) gets the lock mid-copy.
    await expect(lock.runExclusive('kb-1', () => 'other mutation')).resolves.toBe('other mutation')

    releaseCopy()
    await execution
  })

  it('creates no children when the root is deleted while it copies', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    // Live for the pre-lock load, the shell-reclaim guard, and the pin; deleting once the copy is done.
    knowledgeItemGetByIdMock
      .mockReturnValueOnce(createDirectoryItem())
      .mockReturnValueOnce(createDirectoryItem())
      .mockReturnValueOnce(createDirectoryItem())
      .mockReturnValue(createDirectoryItem('dir-1', 'deleting'))
    const ctx = createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job')

    await handler.execute(ctx)

    expect(expandDirectoryOwnerToTreeMock).toHaveBeenCalled()
    expect(createExpandedDirectoryChildrenMock).not.toHaveBeenCalled()
    expect(scheduleItemMock).not.toHaveBeenCalled()
    expect(ctx.reportProgress).toHaveBeenCalledWith(100, { stage: 'deleting' })
  })

  it('propagates copy failures without marking the root failed itself', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    expandDirectoryOwnerToTreeMock.mockRejectedValueOnce(new Error('directory expansion failed'))

    await expect(handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))).rejects.toThrow(
      'directory expansion failed'
    )

    // The job's onSettled owns the failed flip.
    expect(knowledgeItemUpdateStatusMock).not.toHaveBeenCalledWith('dir-1', 'failed', expect.anything())
    expect(createExpandedDirectoryChildrenMock).not.toHaveBeenCalled()
  })

  it('publishes directory copy progress by item id', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    expandDirectoryOwnerToTreeMock.mockImplementation(async (_item, _baseId, _prefix, _signal, onCopyProgress) => {
      onCopyProgress(50)
      return []
    })
    const ctx = createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job')

    await handler.execute(ctx)

    expect(MockMainCacheServiceExport.cacheService.setShared).toHaveBeenCalledWith(
      'knowledge.item.directory_copy_progress.dir-1',
      50
    )
  })

  it('clears stale directory copy progress before retry cleanup starts', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    MockMainCacheServiceExport.cacheService.setShared('knowledge.item.directory_copy_progress.dir-1', 100)
    knowledgeItemGetSubtreeItemsMock.mockImplementation(() => {
      expect(MockMainCacheServiceExport.cacheService.getShared('knowledge.item.directory_copy_progress.dir-1')).toBe(
        undefined
      )
      return []
    })

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(MockMainCacheServiceExport.cacheService.deleteShared).toHaveBeenCalledWith(
      'knowledge.item.directory_copy_progress.dir-1'
    )
    expect(MockMainCacheServiceExport.cacheService.getShared('knowledge.item.directory_copy_progress.dir-1')).toBe(
      undefined
    )
  })

  it('clears stale expansion vectors before deleting rows', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    const activeChild = createExpandedFile('active-note', 'dir-1')
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([activeChild])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(deleteMaterialsMock).toHaveBeenCalledWith(['active-note'])
    expect(deleteItemsByIdsMock).toHaveBeenCalledWith('kb-1', ['active-note'])
    expect(deleteMaterialsMock.mock.invocationCallOrder[0]).toBeLessThan(
      deleteItemsByIdsMock.mock.invocationCallOrder[0]
    )
  })

  it('routes stale-expansion cleanup through best-effort delete before deleting rows', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    const activeChild = createExpandedFile('active-note', 'dir-1')
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([activeChild])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(deleteKnowledgeItemFilesBestEffortMock).toHaveBeenCalledWith('kb-1', [activeChild], {
      baseId: 'kb-1',
      itemId: 'dir-1'
    })
    expect(deleteItemsByIdsMock).toHaveBeenCalledWith('kb-1', ['active-note'])
    // Cleanup is best-effort (swallows failures — see pathStorage test); row deletion must run after it.
    expect(deleteKnowledgeItemFilesBestEffortMock.mock.invocationCallOrder[0]).toBeLessThan(
      deleteItemsByIdsMock.mock.invocationCallOrder[0]
    )
  })

  it('leaves deleting descendants for delete-subtree cleanup', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    const activeChild = createExpandedFile('active-note', 'dir-1')
    const deletingChild = createExpandedFile('deleting-note', 'dir-1', 'deleting')
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([activeChild, deletingChild])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(deleteMaterialsMock).toHaveBeenCalledWith(['active-note'])
    expect(deleteItemsByIdsMock).toHaveBeenCalledWith('kb-1', ['active-note'])
    expect(deleteMaterialsMock).not.toHaveBeenCalledWith(expect.arrayContaining(['deleting-note']))
    expect(deleteItemsByIdsMock).not.toHaveBeenCalledWith('kb-1', expect.arrayContaining(['deleting-note']))
  })

  it('reclaims the container pinned prefix shell even when no descendant rows exist to purge', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    // A crash in the pin-before-copy window leaves orphan bytes under raw/docs but zero
    // descendant rows. getSubtreeItems excludes the container, so the row-scoped purge sees
    // nothing — only the explicit container removeDir can reclaim those orphan bytes.
    knowledgeItemGetByIdMock.mockReturnValue(createPinnedDirectoryItem('docs'))
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(deleteItemsByIdsMock).not.toHaveBeenCalled()
    expect(removeDirMock).toHaveBeenCalledWith(getKnowledgeBaseFilePath('kb-1', 'docs'))
  })

  it('does not reclaim a container shell when no prefix was ever pinned', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    // Default createDirectoryItem() carries data.source only, no relativePath — the guard
    // must skip removeDir so a never-expanded directory does not blow away an unrelated path.
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(removeDirMock).not.toHaveBeenCalled()
  })

  // Regression (PR #31408 f9, I2): legacy POSIX-folded rows can store a document OUTSIDE the
  // subtree inside the container's shell (`docs\extra.md` saved as `docs/extra.md` under the
  // old scanner). The shell-level recursive reclaim would delete that live row's bytes while
  // its row stayed `completed`. Foreign ownership inside the shell skips the shell rm — a
  // leaked crash-orphan beats destroying a sibling's only stored copy.
  it('skips the shell-level reclaim when rows outside the subtree own paths inside the shell', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    const foreign: KnowledgeItem = {
      ...createFileItem('foreign-legacy', 'completed'),
      groupId: null,
      data: { source: '/abs/legacy/docs\\extra.md', relativePath: 'docs/extra.md' as PosixRelativeFilePath }
    }
    knowledgeItemGetByIdMock.mockReturnValue(createPinnedDirectoryItem('docs'))
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([])
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([foreign])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(removeDirMock).not.toHaveBeenCalled()
  })

  it('still reclaims the shell when foreign paths inside it belong to the subtree itself', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    const child = createExpandedFile('child-doc', 'dir-1')
    knowledgeItemGetByIdMock.mockReturnValue(createPinnedDirectoryItem('docs'))
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([child])
    // getItemsByBaseId also returns the subtree rows — ownership inside the shell by descendant
    // rows must NOT disable the reclaim (that is the crash-orphan recovery f8 relies on).
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([createPinnedDirectoryItem('docs'), child])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(removeDirMock).toHaveBeenCalledWith(getKnowledgeBaseFilePath('kb-1', 'docs'))
  })

  it('purges descendant rows before reclaiming the container shell', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    const activeChild = createExpandedFile('active-note', 'dir-1')
    knowledgeItemGetByIdMock.mockReturnValue(createPinnedDirectoryItem('docs'))
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([activeChild])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(deleteItemsByIdsMock).toHaveBeenCalledWith('kb-1', ['active-note'])
    expect(removeDirMock).toHaveBeenCalledWith(getKnowledgeBaseFilePath('kb-1', 'docs'))
    // Row-scoped purge runs first; the container removeDir then sweeps whatever the purge
    // could not see (nested dir shells, bytes of rows that were never committed).
    expect(deleteItemsByIdsMock.mock.invocationCallOrder[0]).toBeLessThan(removeDirMock.mock.invocationCallOrder[0])
  })

  it('skips expansion when the root becomes deleting inside the mutation lock', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    // Live on the pre-lock load, then deleting for every in-lock re-resolve (the shell-reclaim
    // guard and the expansion guard both re-read the row); expansion must be skipped.
    knowledgeItemGetByIdMock
      .mockReturnValueOnce(createDirectoryItem())
      .mockReturnValue(createDirectoryItem('dir-1', 'deleting'))

    const ctx = createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job')
    await handler.execute(ctx)

    expect(pinDirectoryPathPrefixMock).not.toHaveBeenCalled()
    expect(expandDirectoryOwnerToTreeMock).not.toHaveBeenCalled()
    expect(knowledgeItemUpdateStatusMock).not.toHaveBeenCalledWith('dir-1', 'processing')
    expect(scheduleItemMock).not.toHaveBeenCalled()
    expect(ctx.reportProgress).toHaveBeenCalledWith(100, { stage: 'deleting' })
  })

  it('keeps terminal failure from an empty expansion', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    createExpandedDirectoryChildrenMock.mockResolvedValue([])

    await handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))

    expect(knowledgeItemUpdateStatusMock).not.toHaveBeenCalledWith('dir-1', 'processing')
    expect(scheduleItemMock).not.toHaveBeenCalled()
  })

  it('marks unscheduled child leaves failed when enqueueing a child fails', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    const leaves = [
      createExpandedFile('leaf-1', 'dir-1'),
      createExpandedFile('leaf-2', 'dir-1'),
      createExpandedFile('leaf-3', 'dir-1')
    ]
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    createExpandedDirectoryChildrenMock.mockResolvedValue(leaves)
    scheduleItemMock.mockResolvedValueOnce({ id: 'job-leaf-1' }).mockRejectedValueOnce(new Error('enqueue failed'))

    await expect(handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))).rejects.toThrow(
      'enqueue failed'
    )

    expect(scheduleItemMock).toHaveBeenCalledWith('kb-1', 'leaf-1', 'prepare-job')
    expect(scheduleItemMock).toHaveBeenCalledWith('kb-1', 'leaf-2', 'prepare-job')
    expect(scheduleItemMock).not.toHaveBeenCalledWith('kb-1', 'leaf-3', 'prepare-job')
    expect(knowledgeItemSetSubtreeStatusMock).not.toHaveBeenCalledWith('kb-1', ['leaf-1'], 'failed', expect.anything())
    expect(knowledgeItemSetSubtreeStatusMock).toHaveBeenCalledWith('kb-1', ['leaf-2'], 'failed', {
      error: 'Failed to schedule knowledge child item job: enqueue failed'
    })
    expect(knowledgeItemSetSubtreeStatusMock).toHaveBeenCalledWith('kb-1', ['leaf-3'], 'failed', {
      error: 'Failed to schedule knowledge child item job: enqueue failed'
    })
  })

  it('reports unrecovered leaves when failed status cleanup also fails', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    const leaves = [createExpandedFile('leaf-1', 'dir-1')]
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem())
    createExpandedDirectoryChildrenMock.mockResolvedValue(leaves)
    scheduleItemMock.mockRejectedValueOnce(new Error('enqueue failed'))
    knowledgeItemSetSubtreeStatusMock.mockImplementationOnce(() => {
      throw new Error('subtree busy')
    })

    await expect(handler.execute(createCtx({ baseId: 'kb-1', itemId: 'dir-1' }, 'prepare-job'))).rejects.toThrow(
      'unrecovered item ids: leaf-1'
    )
  })

  it('onSettled skips failed status when the item is deleting', async () => {
    const handler = createPrepareRootJobHandler(knowledgeLockManager as never, ingestionService)
    knowledgeItemGetByIdMock.mockReturnValue(createDirectoryItem('dir-1', 'deleting'))

    await handler.onSettled?.({
      jobId: 'prepare-job',
      type: 'knowledge.prepare-root',
      scheduleId: null,
      parentId: null,
      status: 'cancelled',
      input: { baseId: 'kb-1', itemId: 'dir-1' },
      error: { code: 'CANCELLED', message: 'cancelled', retryable: false },
      attempt: 1,
      metadata: {}
    })

    expect(knowledgeItemUpdateStatusMock).not.toHaveBeenCalledWith('dir-1', 'failed', expect.anything())
  })
})
