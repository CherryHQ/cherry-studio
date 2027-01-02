import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { and, count, eq, isNull } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { groupTable } from '@data/db/schemas/group'
import { jobTable } from '@data/db/schemas/job'
import { knowledgeBaseTable, knowledgeItemTable } from '@data/db/schemas/knowledge'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { generateOrderKeySequence } from '@data/services/utils/orderKey'
import type { JobContext, JobHandler } from '@main/core/job/types'
import { BaseService } from '@main/core/lifecycle'
import {
  DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
  DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
  KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL,
  KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED
} from '@shared/data/types/knowledge'
import { createUniqueModelId } from '@shared/data/types/model'
import type { AbsoluteFilePath } from '@shared/types/file'
import type { PosixRelativeFilePath } from '@shared/utils/file'

import type * as KnowledgeItemsModule from '../items'
import * as pathStorage from '../pathStorage'

const {
  getIndexStoreMock,
  deleteStoreMock,
  enqueueMock,
  enqueueTxMock,
  listMock,
  registerHandlerMock,
  classifySourceMock,
  getIndexStoreIfExistsMock,
  aiEmbedManyMock,
  aiRerankMock
} = vi.hoisted(() => ({
  getIndexStoreMock: vi.fn(),
  deleteStoreMock: vi.fn(),
  enqueueMock: vi.fn(),
  enqueueTxMock: vi.fn(),
  listMock: vi.fn(),
  registerHandlerMock: vi.fn(),
  classifySourceMock: vi.fn(),
  getIndexStoreIfExistsMock: vi.fn(),
  aiEmbedManyMock: vi.fn(),
  aiRerankMock: vi.fn()
}))

// Runs the real source check unless a test holds it open.
vi.mock('../items', async (importOriginal) => {
  const actual = await importOriginal<typeof KnowledgeItemsModule>()
  classifySourceMock.mockImplementation(actual.classifyKnowledgeItemReacquireSource)
  return { ...actual, classifyKnowledgeItemReacquireSource: classifySourceMock }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    JobManager: {
      cancel: vi.fn(),
      cancelMany: vi.fn(),
      enqueue: enqueueMock,
      enqueueTx: enqueueTxMock,
      list: listMock,
      registerHandler: registerHandlerMock
    },
    KnowledgeVectorStoreService: {
      getIndexStore: getIndexStoreMock,
      deleteStore: deleteStoreMock,
      getIndexStoreIfExists: getIndexStoreIfExistsMock
    },
    AiService: {
      embedMany: aiEmbedManyMock,
      rerank: aiRerankMock
    },
    FileProcessingService: {
      onDidChangeTask: vi.fn(() => ({ dispose: vi.fn() }))
    }
  } as Parameters<typeof mockApplicationFactory>[0])
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn()
    })
  }
}))

const { KnowledgeService } = await import('../KnowledgeService')
const { knowledgeQueueName, toKnowledgeBaseId } = await import('../types')
const { knowledgeItemService } = await import('@data/services/KnowledgeItemService')
const { knowledgeBaseService } = await import('@data/services/KnowledgeBaseService')
const { jobService } = await import('@data/services/JobService')

const SOURCE_BASE_ID = '11111111-1111-4111-8111-111111111111'
const SOURCE_GROUP_ID = '22222222-2222-4222-8222-222222222222'
const SOURCE_ROOT_ITEM_ID = '0198f3f2-7d1a-7abc-8def-123456789abc'
const SOURCE_CHILD_ITEM_ID = '0198f3f2-7d1b-7abc-8def-123456789abc'
const SOURCE_URL_ITEM_ID = '0198f3f2-7d1c-7abc-8def-123456789abc'

describe('KnowledgeService integration', () => {
  const dbh = setupTestDatabase()
  const embeddingModelId = createUniqueModelId('openai', 'text-embedding-3-small')

  beforeEach(async () => {
    vi.clearAllMocks()
    // KnowledgeService extends the lifecycle BaseService singleton; reset so each test
    // can `new KnowledgeService()` without tripping the already-instantiated guard.
    BaseService.resetInstances()
    getIndexStoreMock.mockResolvedValue({})
    deleteStoreMock.mockResolvedValue(undefined)
    enqueueMock.mockResolvedValue({ id: 'job-1', snapshot: {}, finished: Promise.resolve({}) })
    enqueueTxMock.mockReturnValue({ id: 'job-1', snapshot: {}, finished: Promise.resolve({}) })
    listMock.mockResolvedValue([])

    const [providerOrderKey, embeddingModelOrderKey] = generateOrderKeySequence(2)
    await dbh.db.insert(userProviderTable).values({
      providerId: 'openai',
      name: 'OpenAI',
      isEnabled: true,
      orderKey: providerOrderKey
    })
    await dbh.db.insert(userModelTable).values({
      id: embeddingModelId,
      providerId: 'openai',
      modelId: 'text-embedding-3-small',
      presetModelId: 'text-embedding-3-small',
      name: 'text-embedding-3-small',
      isEnabled: true,
      isHidden: false,
      orderKey: embeddingModelOrderKey
    })
    await dbh.db.insert(groupTable).values({
      id: SOURCE_GROUP_ID,
      entityType: 'knowledge',
      name: 'Legacy group',
      orderKey: 'a0'
    })
    await dbh.db.insert(knowledgeBaseTable).values({
      orderKey: 'a0',
      id: SOURCE_BASE_ID,
      name: 'Legacy KB',
      groupId: SOURCE_GROUP_ID,
      dimensions: null,
      embeddingModelId: null,
      status: 'failed',
      error: KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL,
      rerankModelId: null,
      fileProcessorId: null,
      chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
      chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
      documentCount: null
    })
    await dbh.db.insert(knowledgeItemTable).values([
      {
        id: SOURCE_ROOT_ITEM_ID,
        baseId: SOURCE_BASE_ID,
        groupId: null,
        type: 'note',
        data: { source: 'source-root', content: 'root content' },
        status: 'processing',
        error: null
      },
      {
        id: SOURCE_CHILD_ITEM_ID,
        baseId: SOURCE_BASE_ID,
        groupId: SOURCE_ROOT_ITEM_ID,
        type: 'note',
        data: { source: 'source-child', content: 'child content' },
        status: 'processing',
        error: null
      }
    ])
  })

  it('rejects a protected directory rebuild before enqueueing and keeps the indexed rows', async () => {
    await dbh.db
      .update(knowledgeBaseTable)
      .set({ status: 'completed', error: null })
      .where(eq(knowledgeBaseTable.id, SOURCE_BASE_ID))
    await dbh.db
      .update(knowledgeItemTable)
      .set({ status: 'completed' })
      .where(eq(knowledgeItemTable.baseId, SOURCE_BASE_ID))
    await dbh.db
      .update(knowledgeItemTable)
      .set({ type: 'directory', data: { source: '/fixture/folder' } })
      .where(eq(knowledgeItemTable.id, SOURCE_ROOT_ITEM_ID))
    classifySourceMock.mockResolvedValueOnce('rebuildable')

    await expect(new KnowledgeService().reindexItems(SOURCE_BASE_ID, [SOURCE_ROOT_ITEM_ID])).rejects.toThrow(
      'independently added documents'
    )

    expect(enqueueMock).not.toHaveBeenCalled()
    const rows = await dbh.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.baseId, SOURCE_BASE_ID))
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: SOURCE_ROOT_ITEM_ID, status: 'completed' }),
        expect.objectContaining({ id: SOURCE_CHILD_ITEM_ID, status: 'completed', groupId: SOURCE_ROOT_ITEM_ID })
      ])
    )
  })

  it('marks every protected directory in a rejected batch without enqueueing the safe directory', async () => {
    const baseId = knowledgeBaseService.create({ name: 'Batch' }).id
    const roots = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((name) => {
      classifySourceMock.mockResolvedValueOnce('rebuildable')
      return dbh.db
        .insert(knowledgeItemTable)
        .values({ baseId, type: 'directory', data: { source: `/fixture/${name}` }, status: 'completed' })
        .returning({ id: knowledgeItemTable.id })
        .get().id
    })
    for (const groupId of roots.slice(0, 3)) {
      dbh.db
        .insert(knowledgeItemTable)
        .values({ baseId, groupId, type: 'note', data: { source: 'Note', content: 'Keep me' }, status: 'completed' })
        .run()
    }

    await expect(new KnowledgeService().reindexItems(baseId, roots)).rejects.toThrow('independently added documents')

    const reasons = roots.map((id) =>
      MockMainCacheServiceUtils.getSharedCacheValue(`knowledge.item.reindex_blocked.${id}`)
    )
    const blocked = expect.stringContaining('before reindexing')
    expect(reasons).toEqual([blocked, blocked, blocked, undefined])
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it.each([
    { count: 101, directories: [1, 101], protected: true },
    { count: 101, directories: [101], protected: true },
    { count: 101, directories: [1], protected: true },
    { count: 101, directories: [100, 101], protected: false },
    { count: 100, directories: [1, 100], protected: true }
  ])(
    'reindexes $count roots with directories at $directories (protected: $protected)',
    async ({ count, directories, protected: isProtected }) => {
      const baseId = knowledgeBaseService.create({ name: 'Batch' }).id
      const roots = Array.from({ length: count }, (_, index) => {
        const position = index + 1
        const directory = directories.includes(position)
        const id = dbh.db
          .insert(knowledgeItemTable)
          .values({
            baseId,
            status: 'completed',
            type: directory ? 'directory' : 'note',
            data: directory ? { source: `/fixture/${position}` } : { source: `Note ${position}`, content: 'Text' }
          })
          .returning({ id: knowledgeItemTable.id })
          .get().id
        if (directory && isProtected) {
          dbh.db
            .insert(knowledgeItemTable)
            .values({
              baseId,
              groupId: id,
              type: 'note',
              data: { source: 'Note', content: 'Keep me' },
              status: 'completed'
            })
            .run()
        }
        classifySourceMock.mockResolvedValueOnce('rebuildable')
        return id
      })

      const reindex = new KnowledgeService().reindexItems(baseId, roots)
      if (isProtected) {
        await expect(reindex).rejects.toThrow('independently added documents')
        expect(enqueueMock).not.toHaveBeenCalled()
      } else {
        await expect(reindex).resolves.toBeUndefined()
        const jobs = enqueueMock.mock.calls.map(([type, payload]) => ({ type, payload }))
        expect(jobs).toHaveLength(roots.length)
        expect(jobs).toEqual(
          expect.arrayContaining(
            roots.map((id) => ({
              type: 'knowledge.reindex-subtree',
              payload: { baseId, rootItemIds: [id] }
            }))
          )
        )
      }

      roots.forEach((id, index) => {
        const reason = MockMainCacheServiceUtils.getSharedCacheValue(`knowledge.item.reindex_blocked.${id}`)
        const blocked = isProtected && directories.includes(index + 1)
        expect(reason, `root ${index + 1}`).toEqual(blocked ? expect.stringContaining('before reindexing') : undefined)
      })
    }
  )

  it('marks both protected directories across 32,764 roots without scheduling or losing indexed items', async () => {
    const baseId = knowledgeBaseService.create({ name: 'Large batch' }).id
    const roots = dbh.db.transaction((tx) => {
      const [firstDirectory, lastDirectory] = [1, 32_764].map(
        (position) =>
          tx
            .insert(knowledgeItemTable)
            .values({ baseId, type: 'directory', data: { source: `/fixture/${position}` }, status: 'completed' })
            .returning({ id: knowledgeItemTable.id })
            .get().id
      )
      const noteIds: string[] = []
      for (let start = 0; start < 32_762; start += 500) {
        const rows = Array.from({ length: Math.min(500, 32_762 - start) }, () => ({
          baseId,
          status: 'completed' as const,
          type: 'note' as const,
          data: { source: 'Note', content: 'Text' }
        }))
        const inserted = tx.insert(knowledgeItemTable).values(rows).returning({ id: knowledgeItemTable.id }).all()
        noteIds.push(...inserted.map((row) => row.id))
      }
      for (const groupId of [firstDirectory, lastDirectory]) {
        tx.insert(knowledgeItemTable)
          .values({ baseId, groupId, type: 'note', data: { source: 'Note', content: 'Keep me' }, status: 'completed' })
          .run()
      }
      return [firstDirectory, ...noteIds, lastDirectory]
    })

    await classifySourceMock.withImplementation(
      async () => 'rebuildable',
      async () => {
        await expect(new KnowledgeService().reindexItems(baseId, roots)).rejects.toThrow(
          'independently added documents'
        )
      }
    )

    const reason = (id: string) => MockMainCacheServiceUtils.getSharedCacheValue(`knowledge.item.reindex_blocked.${id}`)
    expect(reason(roots[0])).toContain('before reindexing')
    expect(reason(roots[roots.length - 1])).toContain('before reindexing')
    expect(reason(roots[1])).toBeUndefined()
    expect(enqueueMock).not.toHaveBeenCalled()
    const completed = dbh.db
      .select({ total: count() })
      .from(knowledgeItemTable)
      .where(and(eq(knowledgeItemTable.baseId, baseId), eq(knowledgeItemTable.status, 'completed')))
      .get()
    expect(completed?.total).toBe(32_766)
  })

  it('recovers independent documents from a missing folder without counting its scanned files twice', async () => {
    const source = `${import.meta.dirname}/missing-folder`
    dbh.db
      .update(knowledgeItemTable)
      .set({ type: 'directory', data: { source } })
      .where(eq(knowledgeItemTable.id, SOURCE_ROOT_ITEM_ID))
      .run()
    const groupId = SOURCE_ROOT_ITEM_ID
    const url = 'https://example.com/rates'
    knowledgeItemService.createActive(SOURCE_BASE_ID, { type: 'url', groupId, data: { source: url, url } })
    for (const relativePath of ['missing-folder/scanned.md', 'separate.md']) {
      knowledgeItemService.createActive(SOURCE_BASE_ID, {
        type: 'file',
        groupId,
        data: { source: `${import.meta.dirname}/${relativePath}`, relativePath: relativePath as PosixRelativeFilePath }
      })
    }

    const { base, skippedMissingSourceCount } = await new KnowledgeService().restoreBase({
      sourceBaseId: SOURCE_BASE_ID,
      name: 'Recovered documents',
      embeddingModelId,
      dimensions: 1536
    })

    // Only the folder and the separately added file have missing sources.
    expect(skippedMissingSourceCount).toBe(2)
    expect(
      knowledgeItemService
        .getRootItemsByBaseId(base.id)
        .map((item) => item.data.source)
        .sort()
    ).toEqual([url, 'source-child'])
    expect(knowledgeItemService.getById(SOURCE_CHILD_ITEM_ID).groupId).toBe(groupId)
  })

  it('restores a failed base into a new base and enqueues indexing for restored roots', async () => {
    const service = new KnowledgeService()

    const { base: restoredBase, skippedMissingSourceCount } = await service.restoreBase({
      sourceBaseId: SOURCE_BASE_ID,
      name: 'Legacy KB_bak',
      embeddingModelId,
      dimensions: 1536
    })

    // All of this base's sources are present, so nothing is skipped.
    expect(skippedMissingSourceCount).toBe(0)
    expect(restoredBase).toMatchObject({
      name: 'Legacy KB_bak',
      groupId: SOURCE_GROUP_ID,
      dimensions: 1536,
      embeddingModelId,
      status: 'completed',
      error: null
    })
    expect(restoredBase.id).not.toBe(SOURCE_BASE_ID)
    expect(getIndexStoreMock).toHaveBeenCalledWith(expect.objectContaining({ id: restoredBase.id }))

    const [sourceBase] = await dbh.db.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, SOURCE_BASE_ID))
    expect(sourceBase).toMatchObject({
      id: SOURCE_BASE_ID,
      groupId: SOURCE_GROUP_ID,
      dimensions: null,
      embeddingModelId: null,
      status: 'failed',
      error: KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL
    })

    const restoredItems = await dbh.db
      .select()
      .from(knowledgeItemTable)
      .where(eq(knowledgeItemTable.baseId, restoredBase.id))
    expect(restoredItems).toHaveLength(1)
    expect(restoredItems[0]).toMatchObject({
      baseId: restoredBase.id,
      groupId: null,
      type: 'note',
      data: { source: 'source-root', content: 'root content' },
      status: 'processing',
      error: null
    })

    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.index-documents',
      { baseId: restoredBase.id, itemId: restoredItems[0].id },
      {
        idempotencyKey: `knowledge:${restoredBase.id}:${restoredItems[0].id}:index`,
        queue: `base.${restoredBase.id}`,
        parentId: undefined
      }
    )

    const sourceChildRows = await dbh.db
      .select()
      .from(knowledgeItemTable)
      .where(eq(knowledgeItemTable.id, SOURCE_CHILD_ITEM_ID))
    expect(sourceChildRows).toHaveLength(1)

    await expect(service.reindexItems(restoredBase.id, [restoredItems[0].id])).rejects.toMatchObject({
      message: 'Cannot reindex knowledge item until the entire subtree is completed or failed'
    })
    expect(enqueueMock).toHaveBeenCalledTimes(1)

    const ungroupedRestoredItems = await dbh.db
      .select()
      .from(knowledgeItemTable)
      .where(isNull(knowledgeItemTable.groupId))
    expect(ungroupedRestoredItems.some((item) => item.baseId === restoredBase.id)).toBe(true)
  })

  it('restores a base carrying a previously saved URL record that predates strict URL validation', async () => {
    // The persisted URL item schema (UrlItemDataSchema) allows any non-empty string,
    // so a base saved before add-time URL strictness can hold a value like this.
    // Restore must carry it verbatim - one malformed record must not abort
    // restoring the whole base, healthy sources included.
    await dbh.db.insert(knowledgeItemTable).values({
      id: SOURCE_URL_ITEM_ID,
      baseId: SOURCE_BASE_ID,
      groupId: null,
      type: 'url',
      data: { source: 'legacy-url', url: 'not a valid URL' },
      status: 'processing',
      error: null
    })

    const service = new KnowledgeService()

    const { base: restoredBase, skippedMissingSourceCount } = await service.restoreBase({
      sourceBaseId: SOURCE_BASE_ID,
      name: 'Legacy KB_bak',
      embeddingModelId,
      dimensions: 1536
    })

    expect(skippedMissingSourceCount).toBe(0)
    const restoredItems = await dbh.db
      .select()
      .from(knowledgeItemTable)
      .where(eq(knowledgeItemTable.baseId, restoredBase.id))
    // The healthy note restores alongside the pre-existing malformed URL record.
    expect(restoredItems.map((item) => item.type).sort()).toEqual(['note', 'url'])
    const restoredUrl = restoredItems.find((item) => item.type === 'url')
    expect(restoredUrl).toMatchObject({
      baseId: restoredBase.id,
      groupId: null,
      data: { source: 'legacy-url', url: 'not a valid URL' },
      status: 'processing',
      error: null
    })
  })

  it.each([
    { scenario: 'disabling embeddings', targetModelId: null, dimensions: null },
    {
      scenario: 'switching embedding models',
      targetModelId: createUniqueModelId('openai', 'text-embedding-3-large'),
      dimensions: 3072
    }
  ])('preserves custom chunking when restoring after $scenario', async ({ targetModelId, dimensions }) => {
    if (targetModelId) {
      dbh.db
        .insert(userModelTable)
        .values({
          id: targetModelId,
          providerId: 'openai',
          modelId: 'text-embedding-3-large',
          presetModelId: 'text-embedding-3-large',
          name: 'text-embedding-3-large',
          orderKey: 'a2'
        })
        .run()
    }
    dbh.db
      .update(knowledgeBaseTable)
      .set({
        status: 'completed',
        error: null,
        embeddingModelId,
        dimensions: 1536,
        chunkStrategy: 'delimiter',
        chunkSeparator: '##',
        chunkSize: 777,
        chunkOverlap: 77
      })
      .where(eq(knowledgeBaseTable.id, SOURCE_BASE_ID))
      .run()
    dbh.db.update(knowledgeItemTable).set({ status: 'completed' }).run()
    const sourceBase = knowledgeBaseService.getById(SOURCE_BASE_ID)
    const service = new KnowledgeService()

    const { base: restoredBase } = await service.restoreBase({
      sourceBaseId: SOURCE_BASE_ID,
      name: 'Configured KB copy',
      embeddingModelId: targetModelId,
      dimensions
    })

    expect(knowledgeBaseService.getById(restoredBase.id)).toMatchObject({
      embeddingModelId: targetModelId,
      dimensions,
      chunkStrategy: 'delimiter',
      chunkSeparator: '##',
      chunkSize: 777,
      chunkOverlap: 77
    })
    expect(restoredBase.id).not.toBe(SOURCE_BASE_ID)
    expect(knowledgeItemService.getRootItemsByBaseId(restoredBase.id)).toHaveLength(1)
    expect(knowledgeBaseService.getById(SOURCE_BASE_ID)).toEqual(sourceBase)
  })

  it('rolls back the deleting status when enqueueTx fails inside deleteItems', async () => {
    const service = new KnowledgeService()
    enqueueTxMock.mockImplementationOnce(() => {
      throw new Error('enqueue failed')
    })

    await expect(service.deleteItems(SOURCE_BASE_ID, [SOURCE_ROOT_ITEM_ID])).rejects.toThrow('enqueue failed')

    const [rootRow] = await dbh.db
      .select()
      .from(knowledgeItemTable)
      .where(eq(knowledgeItemTable.id, SOURCE_ROOT_ITEM_ID))
    expect(rootRow.status).toBe('processing')
  })

  describe('addItems conflict resolution', () => {
    const COMPLETED_BASE_ID = '33333333-3333-4333-8333-333333333333'
    const EXISTING_NOTE_ID = '0198f3f2-7d2a-7abc-8def-123456789abc'

    const seedCompletedBaseWithNote = async () => {
      await dbh.db.insert(knowledgeBaseTable).values({
        orderKey: 'a0',
        id: COMPLETED_BASE_ID,
        name: 'Active KB',
        groupId: null,
        dimensions: 1536,
        embeddingModelId,
        status: 'completed',
        error: null,
        rerankModelId: null,
        fileProcessorId: null,
        chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
        chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
        documentCount: null
      })
      await dbh.db.insert(knowledgeItemTable).values({
        id: EXISTING_NOTE_ID,
        baseId: COMPLETED_BASE_ID,
        groupId: null,
        type: 'note',
        data: { source: 'Doc A', content: 'Doc A\noriginal body' },
        status: 'completed',
        error: null
      })
    }

    const noteInput = (content: string) => ({
      type: 'note' as const,
      data: { source: content.split('\n')[0], content }
    })

    // A note drafted in the dialog carries a title independent of its body, so the two can differ.
    const titledNoteInput = (title: string, content: string) => ({
      type: 'note' as const,
      data: { source: title, content }
    })

    const baseRows = () =>
      dbh.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.baseId, COMPLETED_BASE_ID))

    it('adds ten URLs as distinct processing rows in one batch', async () => {
      await seedCompletedBaseWithNote()
      dbh.db.delete(knowledgeItemTable).where(eq(knowledgeItemTable.id, EXISTING_NOTE_ID)).run()
      const urls = Array.from({ length: 10 }, (_, i) => `https://example.com/source-${i}`)
      const service = new KnowledgeService()

      const result = await service.addItems(
        COMPLETED_BASE_ID,
        urls.map((url) => ({ type: 'url' as const, data: { source: url, url } })),
        'detect'
      )

      expect(result).toEqual({ status: 'added' })
      const rows = await baseRows()
      expect(rows).toHaveLength(10)
      expect(new Set(rows.map((row) => row.id)).size).toBe(10)
      expect(rows.map((row) => (row.data as { url: string }).url).sort()).toEqual([...urls].sort())
      expect(
        rows.map((row) => row.data as { source: string; url: string }).sort((a, b) => a.source.localeCompare(b.source))
      ).toEqual(urls.map((url) => ({ source: url, url })).sort((a, b) => a.source.localeCompare(b.source)))
      for (const row of rows) {
        expect(row.type).toBe('url')
        expect(row.status).toBe('processing')
      }
    })

    it('detect reports a same-name conflict and adds nothing', async () => {
      await seedCompletedBaseWithNote()
      const service = new KnowledgeService()

      const result = await service.addItems(COMPLETED_BASE_ID, [noteInput('Doc A\nnew body')], 'detect')

      expect(result).toEqual({ status: 'conflicts', conflicts: [{ type: 'note', title: 'Doc A' }] })
      const rows = await baseRows()
      expect(rows).toHaveLength(1)
      expect(rows[0].id).toBe(EXISTING_NOTE_ID)
      expect(enqueueMock).not.toHaveBeenCalled()
    })

    it('detect adds the item when nothing collides', async () => {
      await seedCompletedBaseWithNote()
      const service = new KnowledgeService()

      const result = await service.addItems(COMPLETED_BASE_ID, [noteInput('Doc B\nbody')], 'detect')

      expect(result).toEqual({ status: 'added' })
      expect(await baseRows()).toHaveLength(2)
    })

    it('replace purges the conflicting existing item and adds the incoming one', async () => {
      await seedCompletedBaseWithNote()
      const service = new KnowledgeService()

      const result = await service.addItems(COMPLETED_BASE_ID, [noteInput('Doc A\nreplacement body')], 'replace')

      expect(result).toEqual({ status: 'added' })
      const rows = await baseRows()
      expect(rows).toHaveLength(1)
      expect(rows[0].id).not.toBe(EXISTING_NOTE_ID)
      expect((rows[0].data as { content: string }).content).toBe('Doc A\nreplacement body')
    })

    it('does not collide when the titles differ, even though both bodies open with the same line', async () => {
      await seedCompletedBaseWithNote()
      const service = new KnowledgeService()

      const result = await service.addItems(COMPLETED_BASE_ID, [titledNoteInput('Doc B', 'Doc A\nnew body')], 'detect')

      expect(result).toEqual({ status: 'added' })
      expect(await baseRows()).toHaveLength(2)
    })

    it('replace leaves a differently-titled note alone even when both bodies open with the same line', async () => {
      await seedCompletedBaseWithNote()
      const service = new KnowledgeService()

      const result = await service.addItems(
        COMPLETED_BASE_ID,
        [titledNoteInput('Doc B', 'Doc A\nreplacement body')],
        'replace'
      )

      expect(result).toEqual({ status: 'added' })
      const rows = await baseRows()
      expect(rows).toHaveLength(2)
      // The whole point: "Doc A" must survive being told to replace "Doc B".
      expect(rows.some((row) => row.id === EXISTING_NOTE_ID)).toBe(true)
    })

    it('collides on a shared title even when the bodies open with different lines', async () => {
      await seedCompletedBaseWithNote()
      const service = new KnowledgeService()

      const result = await service.addItems(
        COMPLETED_BASE_ID,
        [titledNoteInput('Doc A', 'a totally different opening line\nbody')],
        'detect'
      )

      expect(result).toEqual({ status: 'conflicts', conflicts: [{ type: 'note', title: 'Doc A' }] })
      expect(await baseRows()).toHaveLength(1)
    })

    it('replace purges the same-titled note even though the bodies open with different lines', async () => {
      await seedCompletedBaseWithNote()
      const service = new KnowledgeService()

      // `detect` and `replace` read different halves of the resolution, so reporting the collision
      // does not prove the purge targets the right row.
      const result = await service.addItems(
        COMPLETED_BASE_ID,
        [titledNoteInput('Doc A', 'a totally different opening line\nreplacement body')],
        'replace'
      )

      expect(result).toEqual({ status: 'added' })
      const rows = await baseRows()
      expect(rows).toHaveLength(1)
      expect(rows[0].id).not.toBe(EXISTING_NOTE_ID)
    })

    it('defaults to rename (keep all) when no strategy is given, adding alongside the existing item', async () => {
      await seedCompletedBaseWithNote()
      const service = new KnowledgeService()

      const result = await service.addItems(COMPLETED_BASE_ID, [noteInput('Doc A\nanother body')])

      expect(result).toEqual({ status: 'added' })
      const rows = await baseRows()
      expect(rows).toHaveLength(2)
      expect(rows.some((row) => row.id === EXISTING_NOTE_ID)).toBe(true)
    })

    it('replace preserves an existing file when the replacement source is renamed before confirmation, and claims its name when present', async () => {
      await seedCompletedBaseWithNote()
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-kb-replace-file-'))
      try {
        const sourcePath = path.join(tempDir, 'guide.md') as AbsoluteFilePath
        const existingFileId = '0198f3f2-7d2b-7abc-8def-123456789abc'
        await dbh.db.insert(knowledgeItemTable).values({
          id: existingFileId,
          baseId: COMPLETED_BASE_ID,
          groupId: null,
          type: 'file',
          data: { source: sourcePath, relativePath: 'guide.md' as PosixRelativeFilePath },
          status: 'completed',
          error: null
        })
        fs.writeFileSync(sourcePath, 'updated text')
        const service = new KnowledgeService()
        const fileInput = { type: 'file' as const, data: { source: sourcePath, path: sourcePath } }

        expect(await service.addItems(COMPLETED_BASE_ID, [fileInput], 'detect')).toEqual({
          status: 'conflicts',
          conflicts: [{ type: 'file', title: 'guide.md' }]
        })

        // Source disappears after conflict detection and before the user confirms Replace.
        const renamedPath = path.join(tempDir, 'guide-renamed.md') as AbsoluteFilePath
        fs.renameSync(sourcePath, renamedPath)

        await expect(service.addItems(COMPLETED_BASE_ID, [fileInput], 'replace')).rejects.toMatchObject({
          code: 'VALIDATION_ERROR'
        })

        let rows = await baseRows()
        expect(rows.find((row) => row.id === existingFileId)).toMatchObject({ status: 'completed' })
        expect(enqueueMock).not.toHaveBeenCalled()

        // Restoring the source allows Replace to proceed and reuse the freed `guide.md` name.
        fs.renameSync(renamedPath, sourcePath)
        await expect(service.addItems(COMPLETED_BASE_ID, [fileInput], 'replace')).resolves.toEqual({ status: 'added' })

        rows = await baseRows()
        const replaced = rows.filter((row) => row.type === 'file')
        expect(replaced).toHaveLength(1)
        expect(replaced[0].id).not.toBe(existingFileId)
        expect((replaced[0].data as { relativePath: string }).relativePath).toBe('guide.md')
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    })

    it('replace preserves an existing folder and its child when a regular file takes the folder path', async () => {
      await seedCompletedBaseWithNote()
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-kb-replace-dir-'))
      try {
        const folderPath = path.join(tempDir, 'docs')
        const existingDirId = '0198f3f2-7d2c-7abc-8def-123456789abc'
        const existingChildId = '0198f3f2-7d2d-7abc-8def-123456789abc'
        await dbh.db.insert(knowledgeItemTable).values([
          {
            id: existingDirId,
            baseId: COMPLETED_BASE_ID,
            groupId: null,
            type: 'directory',
            data: { source: folderPath, relativePath: 'docs' as PosixRelativeFilePath },
            status: 'completed',
            error: null
          },
          {
            id: existingChildId,
            baseId: COMPLETED_BASE_ID,
            groupId: existingDirId,
            type: 'file',
            data: { source: path.join(folderPath, 'a.md'), relativePath: 'docs/a.md' as PosixRelativeFilePath },
            status: 'completed',
            error: null
          }
        ])
        fs.writeFileSync(folderPath, 'file in place of directory')
        const service = new KnowledgeService()

        await expect(
          service.addItems(COMPLETED_BASE_ID, [{ type: 'directory', data: { source: folderPath } }], 'replace')
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

        const rows = await baseRows()
        expect(rows.find((row) => row.id === existingDirId)).toMatchObject({ status: 'completed' })
        expect(rows.find((row) => row.id === existingChildId)).toMatchObject({ status: 'completed' })
        expect(enqueueMock).not.toHaveBeenCalled()
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    })

    it('replace ignores a missing earlier duplicate in the same batch when the last same-name input is readable', async () => {
      await seedCompletedBaseWithNote()
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-kb-replace-dedup-'))
      try {
        const missingDir = path.join(tempDir, 'a')
        const validDir = path.join(tempDir, 'b')
        fs.mkdirSync(validDir)
        const missingPath = path.join(missingDir, 'guide.md') as AbsoluteFilePath
        const validPath = path.join(validDir, 'guide.md') as AbsoluteFilePath
        fs.writeFileSync(validPath, 'kept body')
        const existingFileId = '0198f3f2-7d2e-7abc-8def-123456789abc'
        await dbh.db.insert(knowledgeItemTable).values({
          id: existingFileId,
          baseId: COMPLETED_BASE_ID,
          groupId: null,
          type: 'file',
          data: { source: missingPath, relativePath: 'guide.md' as PosixRelativeFilePath },
          status: 'completed',
          error: null
        })
        const service = new KnowledgeService()

        await expect(
          service.addItems(
            COMPLETED_BASE_ID,
            [
              { type: 'file', data: { source: missingPath, path: missingPath } },
              { type: 'file', data: { source: validPath, path: validPath } }
            ],
            'replace'
          )
        ).resolves.toEqual({ status: 'added' })

        const replaced = (await baseRows()).filter((row) => row.type === 'file')
        expect(replaced).toHaveLength(1)
        expect(replaced[0].id).not.toBe(existingFileId)
        expect((replaced[0].data as { source: string; relativePath: string }).source).toBe(validPath)
        expect((replaced[0].data as { source: string; relativePath: string }).relativePath).toBe('guide.md')
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    })
  })
  describe('enableEmbeddingModel backfill', () => {
    const BM25_BASE_ID = '44444444-4444-4444-8444-444444444444'
    const FILE_ID = '0198f3f2-7d3a-7abc-8def-123456789abc'
    const NOTE_ID = '0198f3f2-7d3b-7abc-8def-123456789abc'
    const URL_ID = '0198f3f2-7d3c-7abc-8def-123456789abc'
    const DIR_ID = '0198f3f2-7d3d-7abc-8def-123456789abc'
    const CHILD_ID = '0198f3f2-7d3e-7abc-8def-123456789abc'
    const FAILED_URL_ID = '0198f3f2-7d3f-7abc-8def-123456789abc'
    const DELETING_NOTE_ID = '0198f3f2-7d40-7abc-8def-123456789abc'
    const LEAF_IDS = [FILE_ID, NOTE_ID, URL_ID, CHILD_ID]

    // Originals live under a path that does not exist, as if the user had moved them after importing.
    const seedBm25Base = async () => {
      await dbh.db.insert(knowledgeBaseTable).values({
        orderKey: 'a1',
        id: BM25_BASE_ID,
        name: 'BM25 KB',
        groupId: null,
        dimensions: null,
        embeddingModelId: null,
        status: 'completed',
        error: null,
        rerankModelId: null,
        fileProcessorId: 'paddleocr',
        chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
        chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
        documentCount: null
      })
      const path = (value: string) => value as PosixRelativeFilePath
      const row = (id: string, fields: Omit<typeof knowledgeItemTable.$inferInsert, 'id' | 'baseId'>) => ({
        id,
        baseId: BM25_BASE_ID,
        ...fields
      })
      const completed = { status: 'completed', error: null } as const
      const rows: Array<typeof knowledgeItemTable.$inferInsert> = [
        row(FILE_ID, {
          ...completed,
          type: 'file',
          data: {
            source: '/moved/report.pdf',
            relativePath: path('report.pdf'),
            indexedRelativePath: path('report.md')
          }
        }),
        row(NOTE_ID, {
          ...completed,
          type: 'note',
          data: { source: 'Note', content: 'Note\nbody', relativePath: path('Note.md') }
        }),
        row(URL_ID, {
          ...completed,
          type: 'url',
          data: { source: 'https://example.com', url: 'https://example.com', relativePath: path('example.md') }
        }),
        row(DIR_ID, { ...completed, type: 'directory', data: { source: '/moved/docs', relativePath: path('docs') } }),
        row(CHILD_ID, {
          ...completed,
          groupId: DIR_ID,
          type: 'file',
          data: { source: '/moved/docs/a.md', relativePath: path('docs/a.md') }
        }),
        // Its first fetch failed, so it never captured a snapshot.
        row(FAILED_URL_ID, {
          status: 'failed',
          error: 'fetch failed',
          type: 'url',
          data: { source: 'https://unreachable.example', url: 'https://unreachable.example' }
        }),
        row(DELETING_NOTE_ID, {
          status: 'deleting',
          error: null,
          type: 'note',
          data: { source: 'Gone', content: 'Gone\nbody' }
        })
      ]
      await dbh.db.insert(knowledgeItemTable).values(rows)
    }

    const statusOf = async (id: string) =>
      (await dbh.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, id)))[0]
    const enqueuedTypes = () => enqueueMock.mock.calls.map(([type]) => type)
    const indexedItemIds = () =>
      enqueueMock.mock.calls
        .filter(([type]) => type === 'knowledge.index-documents')
        .map(([, payload]) => (payload as { itemId: string }).itemId)
    const enable = (service: InstanceType<typeof KnowledgeService>) =>
      service.enableEmbeddingModel(BM25_BASE_ID, { embeddingModelId, dimensions: 1536 })

    it('takes every completed leaf out of completed with the model, then indexes each from the in-base copy', async () => {
      await seedBm25Base()
      const service = new KnowledgeService()

      const updated = await enable(service)

      expect(updated.embeddingModelId).toBe(embeddingModelId)
      for (const id of [...LEAF_IDS, DIR_ID]) {
        expect((await statusOf(id)).status).toBe('processing')
      }
      expect((await statusOf(DELETING_NOTE_ID)).status).toBe('deleting')
      // Scheduling the snapshotless url would fetch it; a failed leaf keeps its own error instead.
      expect(await statusOf(FAILED_URL_ID)).toMatchObject({ status: 'failed', error: 'fetch failed' })
      // One regular indexing job per leaf, even though every original is gone; nothing re-acquires
      // from the originals and the pinned processed artifact is indexed without reprocessing.
      expect([...indexedItemIds()].sort()).toEqual([...LEAF_IDS].sort())
      expect(enqueuedTypes().every((type) => type === 'knowledge.index-documents')).toBe(true)
    })

    it('leaves no leaf completed without vectors when the app quits mid-backfill', async () => {
      await seedBm25Base()
      const service = new KnowledgeService()
      await enable(service)
      // One leaf finished indexing before the quit.
      await dbh.db.update(knowledgeItemTable).set({ status: 'completed' }).where(eq(knowledgeItemTable.id, NOTE_ID))

      // The next start's boot sweep (recoverInterruptedItems).
      knowledgeItemService.failInterruptedItems(KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED)

      expect((await statusOf(NOTE_ID)).status).toBe('completed')
      for (const id of [FILE_ID, URL_ID, CHILD_ID]) {
        expect(await statusOf(id)).toMatchObject({ status: 'failed', error: KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED })
      }
    })

    it('commits neither the model nor any status when activating the leaves fails', async () => {
      await seedBm25Base()
      const service = new KnowledgeService()
      const activate = vi.spyOn(knowledgeItemService, 'activateCompletedLeavesTx').mockImplementationOnce(() => {
        throw new Error('activation failed')
      })

      await expect(enable(service)).rejects.toThrow('activation failed')

      const [base] = await dbh.db.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, BM25_BASE_ID))
      expect(base.embeddingModelId).toBeNull()
      expect((await statusOf(FILE_ID)).status).toBe('completed')
      expect(enqueueMock).not.toHaveBeenCalled()
      activate.mockRestore()
    })

    it('fails only the leaf whose indexing job cannot be scheduled', async () => {
      await seedBm25Base()
      const service = new KnowledgeService()
      enqueueMock.mockImplementation((_type: string, payload: { itemId?: string }) => {
        if (payload.itemId === URL_ID) throw new Error('queue unavailable')
        return { id: 'job-1', snapshot: {}, finished: Promise.resolve({}) }
      })

      await enable(service)

      expect(await statusOf(URL_ID)).toMatchObject({
        status: 'failed',
        error: 'Failed to schedule knowledge item job: queue unavailable'
      })
      expect(indexedItemIds()).toEqual(expect.arrayContaining([FILE_ID, NOTE_ID, CHILD_ID]))
    })

    it('rejects while an item of the base is still running, before committing the model', async () => {
      await seedBm25Base()
      await dbh.db.update(knowledgeItemTable).set({ status: 'embedding' }).where(eq(knowledgeItemTable.id, NOTE_ID))
      const service = new KnowledgeService()

      await expect(enable(service)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

      const [base] = await dbh.db.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, BM25_BASE_ID))
      expect(base.embeddingModelId).toBeNull()
      expect((await statusOf(FILE_ID)).status).toBe('completed')
      expect(enqueueMock).not.toHaveBeenCalled()
    })

    // A refresh's items stay `completed` until its job resets them, so the backfill must see the job itself.
    it('rejects while a reindex of the base is pending, and enables once it settles', async () => {
      await seedBm25Base()
      listMock.mockImplementation(async (filter) => jobService.list(filter))
      const reindexJob = (baseId: string) => ({
        type: 'knowledge.reindex-subtree',
        status: 'pending',
        queue: knowledgeQueueName(toKnowledgeBaseId(baseId)),
        scheduledAt: Date.now(),
        input: { baseId, rootItemIds: [FILE_ID] }
      })
      const [pending] = await dbh.db.insert(jobTable).values(reindexJob(BM25_BASE_ID)).returning()
      const service = new KnowledgeService()

      await expect(enable(service)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

      const [base] = await dbh.db.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, BM25_BASE_ID))
      expect(base.embeddingModelId).toBeNull()
      expect((await statusOf(FILE_ID)).status).toBe('completed')
      expect(enqueueMock).not.toHaveBeenCalled()

      // Once it settles, a reindex pending on another base does not block this one.
      await dbh.db.update(jobTable).set({ status: 'completed' }).where(eq(jobTable.id, pending.id))
      await dbh.db.insert(jobTable).values(reindexJob(SOURCE_BASE_ID))
      await expect(enable(service)).resolves.toMatchObject({ embeddingModelId })
    })

    // Reindex awaits its source check before taking the lock, so the backfill can land in between.
    it('rejects a reindex whose items a backfill activated while their sources were checked', async () => {
      await seedBm25Base()
      let finishSourceCheck!: () => void
      classifySourceMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSourceCheck = () => resolve('rebuildable')
          })
      )
      const service = new KnowledgeService()

      const reindex = service.reindexItems(BM25_BASE_ID, [NOTE_ID])
      await enable(service)
      finishSourceCheck()

      await expect(reindex).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      expect(enqueuedTypes()).not.toContain('knowledge.reindex-subtree')
    })

    it('rejects when an add starts an item while enabling waits for the base lock', async () => {
      await seedBm25Base()
      let finishPurge: (() => void) | undefined
      // A replace add holds the lock while it purges the old note's index entries.
      getIndexStoreIfExistsMock.mockReturnValueOnce({
        deleteMaterials: () =>
          new Promise<void>((resolve) => {
            finishPurge = resolve
          })
      })
      const service = new KnowledgeService()

      const add = service.addItems(
        BM25_BASE_ID,
        [{ type: 'note', data: { source: 'Note', content: 'Note\nnew' } }],
        'replace'
      )
      await vi.waitFor(() => expect(finishPurge).toBeDefined())
      const enabling = enable(service)
      finishPurge?.()
      await add

      await expect(enabling).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      const [base] = await dbh.db.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, BM25_BASE_ID))
      expect(base.embeddingModelId).toBeNull()
      expect((await statusOf(FILE_ID)).status).toBe('completed')
    })

    it('rejects a failed base before committing the model', async () => {
      const service = new KnowledgeService()

      await expect(
        service.enableEmbeddingModel(SOURCE_BASE_ID, { embeddingModelId, dimensions: 1536 })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Cannot enableEmbeddingModel failed knowledge base'
      })

      const [base] = await dbh.db.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, SOURCE_BASE_ID))
      expect(base.embeddingModelId).toBeNull()
      expect(enqueueMock).not.toHaveBeenCalled()
    })
  })

  describe('disabled provider enforcement (#29258)', () => {
    const setProviderEnabled = (providerId: string, isEnabled: boolean) =>
      dbh.db.update(userProviderTable).set({ isEnabled }).where(eq(userProviderTable.providerId, providerId)).run()

    async function startUnrelatedDeletionHoldingLock(
      service: InstanceType<typeof KnowledgeService>,
      baseId: string,
      deletingItemId: string
    ) {
      ;(service as unknown as { onInit: () => void }).onInit()
      const deleteHandler = registerHandlerMock.mock.calls.find(
        ([type]) => type === 'knowledge.delete-subtree'
      )?.[1] as JobHandler<{ baseId: string; rootItemIds: string[] }> | undefined
      expect(deleteHandler).toBeDefined()

      const lockEntered = Promise.withResolvers<void>()
      const releaseLock = Promise.withResolvers<void>()
      const deleteMaterialsMock = vi.fn(async (ids: string[]) => {
        if (ids.includes(deletingItemId)) {
          lockEntered.resolve()
          await releaseLock.promise
        }
      })
      getIndexStoreIfExistsMock.mockReturnValue({
        deleteMaterials: deleteMaterialsMock,
        reclaimSpace: vi.fn().mockReturnValue({ vacuumed: false, reclaimedBytes: 0 })
      })

      const deleteRun = deleteHandler!.execute({
        jobId: 'delete-lock-holder',
        input: { baseId, rootItemIds: [deletingItemId] },
        attempt: 1,
        parentId: null,
        signal: new AbortController().signal,
        metadata: {},
        patchMetadata: async () => {},
        reportProgress: () => {},
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      } as unknown as JobContext<{ baseId: string; rootItemIds: string[] }>)

      await lockEntered.promise
      return {
        deleteMaterialsMock,
        release: async () => {
          releaseLock.resolve()
          await deleteRun
        }
      }
    }

    function createSearchBase() {
      const rerankModelId = createUniqueModelId('cohere', 'rerank-v3.5')
      dbh.db
        .insert(userProviderTable)
        .values({ providerId: 'cohere', name: 'Cohere', isEnabled: true, orderKey: 'a2' })
        .run()
      dbh.db
        .insert(userModelTable)
        .values({
          id: rerankModelId,
          providerId: 'cohere',
          modelId: 'rerank-v3.5',
          presetModelId: 'rerank-v3.5',
          name: 'Rerank',
          isEnabled: true,
          orderKey: 'a3'
        })
        .run()
      const base = knowledgeBaseService.create({
        name: 'Bound Vector KB',
        embeddingModelId,
        dimensions: 3,
        rerankModelId
      })
      const existingNote = knowledgeItemService.createActive(base.id, {
        type: 'note',
        data: { source: 'Existing note', content: 'Initial content' }
      })
      knowledgeItemService.updateStatus(existingNote.id, 'completed')

      getIndexStoreMock.mockReturnValue({
        search: vi
          .fn()
          .mockResolvedValue([
            { materialId: existingNote.id, unitId: 'chunk-1', unitIndex: 0, text: 'Initial content', score: 0.75 }
          ]),
        listMaterialUnits: vi.fn().mockReturnValue([])
      })
      aiEmbedManyMock.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] })
      aiRerankMock.mockResolvedValue({ ranking: [{ originalIndex: 0, score: 0.9 }] })
      return { base, existingNote }
    }

    it('keeps retrieval results when only the rerank provider is disabled', async () => {
      const { base, existingNote } = createSearchBase()
      const service = new KnowledgeService()
      setProviderEnabled('cohere', false)

      await expect(service.search(base.id, 'query')).resolves.toMatchObject([
        { itemId: existingNote.id, pageContent: 'Initial content', score: 0.75, scoreKind: 'ranking' }
      ])
      expect(aiEmbedManyMock).toHaveBeenCalledWith(expect.objectContaining({ uniqueModelId: embeddingModelId }))
      expect(aiRerankMock).not.toHaveBeenCalled()

      setProviderEnabled('cohere', true)
      await expect(service.search(base.id, 'query')).resolves.toMatchObject([{ score: 0.9, scoreKind: 'relevance' }])
      expect(aiRerankMock).toHaveBeenCalledWith(expect.objectContaining({ uniqueModelId: base.rerankModelId }))
    })

    it('rejects reindex before enqueueing when the embedding provider is disabled during the source probe', async () => {
      const base = knowledgeBaseService.create({ name: 'Vector KB', embeddingModelId, dimensions: 3 })
      const file = knowledgeItemService.createActive(base.id, {
        type: 'file',
        data: { source: '/docs/guide.txt', relativePath: 'guide.txt' as PosixRelativeFilePath }
      })
      knowledgeItemService.updateStatus(file.id, 'completed')
      const probe = Promise.withResolvers<string>()
      classifySourceMock.mockReturnValueOnce(probe.promise)

      const reindex = new KnowledgeService().reindexItems(base.id, [file.id])
      expect(classifySourceMock).toHaveBeenCalledWith(expect.objectContaining({ id: file.id, status: 'completed' }))
      setProviderEnabled('openai', false)
      probe.resolve('rebuildable')

      await expect(reindex).rejects.toThrow('disabled')
      expect(enqueueMock).not.toHaveBeenCalled()
      expect(knowledgeItemService.getById(file.id).status).toBe('completed')
    })

    it('blocks search and addItems when only embedding is disabled, keeps read/delete working, and restores access on re-enable', async () => {
      const { base, existingNote } = createSearchBase()
      const service = new KnowledgeService()
      setProviderEnabled('openai', false)

      await expect(service.search(base.id, 'private query')).rejects.toThrow('disabled')
      await expect(
        service.addItems(base.id, [{ type: 'note', data: { source: 'New note', content: 'Sensitive body' } }])
      ).rejects.toThrow('disabled')

      expect(aiEmbedManyMock).not.toHaveBeenCalled()
      expect(aiRerankMock).not.toHaveBeenCalled()
      expect(knowledgeItemService.getRootItemsByBaseId(base.id).map((item) => item.id)).toEqual([existingNote.id])

      // Read/delete operations remain available while disabled.
      await expect(service.listItemChunks(base.id, existingNote.id)).resolves.toEqual([])
      await expect(service.deleteItems(base.id, [existingNote.id])).resolves.toBeUndefined()

      // Re-enabling restores search and addItems.
      setProviderEnabled('openai', true)

      await expect(service.search(base.id, 'query after re-enable')).resolves.toEqual([])
      await expect(
        service.addItems(base.id, [{ type: 'note', data: { source: 'Allowed note', content: 'Now allowed' } }])
      ).resolves.toEqual({ status: 'added' })
      expect(aiEmbedManyMock).toHaveBeenCalledTimes(1)
    })

    it('rejects enableEmbeddingModel without committing or activating leaves when the provider is disabled while awaiting the base lock', async () => {
      const bm25Base = knowledgeBaseService.create({
        name: 'BM25 Lock Race KB',
        embeddingModelId: null,
        dimensions: null
      })
      const completedLeaf = knowledgeItemService.createActive(bm25Base.id, {
        type: 'note',
        data: { source: 'Completed leaf', content: 'Completed leaf\nbody' }
      })
      knowledgeItemService.updateStatus(completedLeaf.id, 'completed')
      const unrelatedDeleting = knowledgeItemService.createActive(bm25Base.id, {
        type: 'note',
        data: { source: 'Deleting leaf', content: 'Deleting leaf\nbody' }
      })
      knowledgeItemService.updateStatus(unrelatedDeleting.id, 'deleting')

      const service = new KnowledgeService()
      const lockHolder = await startUnrelatedDeletionHoldingLock(service, bm25Base.id, unrelatedDeleting.id)

      const enabling = service.enableEmbeddingModel(bm25Base.id, { embeddingModelId, dimensions: 1536 })
      setProviderEnabled('openai', false)
      await lockHolder.release()

      await expect(enabling).rejects.toMatchObject({
        code: 'INVALID_OPERATION',
        message: expect.stringContaining('disabled')
      })
      expect(knowledgeBaseService.getById(bm25Base.id)).toMatchObject({
        embeddingModelId: null,
        dimensions: null
      })
      expect(knowledgeItemService.getById(completedLeaf.id).status).toBe('completed')
      expect(enqueueMock).not.toHaveBeenCalled()
    })

    it('rejects enableEmbeddingModel without committing or activating leaves when the provider is disabled during the pending-reindex check', async () => {
      const bm25Base = knowledgeBaseService.create({
        name: 'BM25 Reindex Check Race KB',
        embeddingModelId: null,
        dimensions: null
      })
      const completedLeaf = knowledgeItemService.createActive(bm25Base.id, {
        type: 'note',
        data: { source: 'Completed leaf', content: 'Completed leaf\nbody' }
      })
      knowledgeItemService.updateStatus(completedLeaf.id, 'completed')

      const pendingCheck = Promise.withResolvers<unknown[]>()
      listMock.mockReturnValueOnce(pendingCheck.promise)

      const service = new KnowledgeService()
      const enabling = service.enableEmbeddingModel(bm25Base.id, { embeddingModelId, dimensions: 1536 })
      await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))

      setProviderEnabled('openai', false)
      pendingCheck.resolve([])

      await expect(enabling).rejects.toMatchObject({
        code: 'INVALID_OPERATION',
        message: expect.stringContaining('disabled')
      })
      expect(knowledgeBaseService.getById(bm25Base.id)).toMatchObject({
        embeddingModelId: null,
        dimensions: null
      })
      expect(knowledgeItemService.getById(completedLeaf.id).status).toBe('completed')
      expect(enqueueMock).not.toHaveBeenCalled()
    })

    it('rejects addItems replace without purging the existing document when the provider is disabled while awaiting job cancellation', async () => {
      const base = knowledgeBaseService.create({
        name: 'Replace Cancel Race KB',
        embeddingModelId,
        dimensions: 3
      })
      const existingDoc = knowledgeItemService.createActive(base.id, {
        type: 'note',
        data: {
          source: 'Doc A',
          content: 'Doc A\noriginal body',
          relativePath: 'Doc A.md' as PosixRelativeFilePath
        }
      })
      knowledgeItemService.updateStatus(existingDoc.id, 'completed')

      const deleteMaterialsMock = vi.fn().mockResolvedValue(undefined)
      getIndexStoreIfExistsMock.mockReturnValue({ deleteMaterials: deleteMaterialsMock })
      using deleteFilesSpy = vi.spyOn(pathStorage, 'deleteKnowledgeItemFilesBestEffort')

      const cancelList = Promise.withResolvers<unknown[]>()
      listMock.mockReturnValueOnce(cancelList.promise)

      const service = new KnowledgeService()
      const replacing = service.addItems(
        base.id,
        [{ type: 'note', data: { source: 'Doc A', content: 'Doc A\nreplacement body' } }],
        'replace'
      )
      await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))

      setProviderEnabled('openai', false)
      cancelList.resolve([])

      await expect(replacing).rejects.toMatchObject({
        code: 'INVALID_OPERATION',
        message: expect.stringContaining('disabled')
      })
      expect(deleteMaterialsMock).not.toHaveBeenCalled()
      expect(deleteFilesSpy).not.toHaveBeenCalled()
      expect(enqueueMock).not.toHaveBeenCalled()
      expect(knowledgeItemService.getRootItemsByBaseId(base.id)).toMatchObject([
        {
          id: existingDoc.id,
          status: 'completed',
          data: { source: 'Doc A', content: 'Doc A\noriginal body', relativePath: 'Doc A.md' }
        }
      ])
    })

    it('rejects addItems replace without purging the existing document when the provider is disabled while awaiting the base lock', async () => {
      const base = knowledgeBaseService.create({
        name: 'Replace Lock Race KB',
        embeddingModelId,
        dimensions: 3
      })
      const existingDoc = knowledgeItemService.createActive(base.id, {
        type: 'note',
        data: {
          source: 'Doc A',
          content: 'Doc A\noriginal body',
          relativePath: 'Doc A.md' as PosixRelativeFilePath
        }
      })
      knowledgeItemService.updateStatus(existingDoc.id, 'completed')
      const unrelatedDeleting = knowledgeItemService.createActive(base.id, {
        type: 'note',
        data: { source: 'Deleting doc', content: 'Deleting doc\nbody' }
      })
      knowledgeItemService.updateStatus(unrelatedDeleting.id, 'deleting')

      using deleteFilesSpy = vi.spyOn(pathStorage, 'deleteKnowledgeItemFilesBestEffort')
      const service = new KnowledgeService()
      const lockHolder = await startUnrelatedDeletionHoldingLock(service, base.id, unrelatedDeleting.id)

      const replacing = service.addItems(
        base.id,
        [{ type: 'note', data: { source: 'Doc A', content: 'Doc A\nreplacement body' } }],
        'replace'
      )
      // Wait for addItems's cancelActiveKnowledgeJobs list call so it is blocked specifically on the base lock.
      await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))

      setProviderEnabled('openai', false)
      await lockHolder.release()

      await expect(replacing).rejects.toMatchObject({
        code: 'INVALID_OPERATION',
        message: expect.stringContaining('disabled')
      })
      // Only the unrelated deletion purged its item; the conflicting existing document was never touched.
      expect(lockHolder.deleteMaterialsMock).toHaveBeenCalledTimes(1)
      expect(lockHolder.deleteMaterialsMock).toHaveBeenCalledWith([unrelatedDeleting.id])
      expect(
        deleteFilesSpy.mock.calls.some(([, items]) => items.some((item) => 'id' in item && item.id === existingDoc.id))
      ).toBe(false)
      expect(enqueueMock).not.toHaveBeenCalled()
      expect(knowledgeItemService.getRootItemsByBaseId(base.id)).toMatchObject([
        {
          id: existingDoc.id,
          status: 'completed',
          data: { source: 'Doc A', content: 'Doc A\noriginal body', relativePath: 'Doc A.md' }
        }
      ])
    })
  })
})
