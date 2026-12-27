import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { knowledgeBaseTable, knowledgeItemTable } from '@data/db/schemas/knowledge'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import type { JobContext, JobHandler, JobSettledEvent } from '@main/core/job/types'
import { createUniqueModelId } from '@shared/data/types/model'
import { KeyedMutex } from '@shared/utils/async'

import { FileProcessingWaitManager } from '../../ingestion/FileProcessingWaitManager'
import { KnowledgeIngestionService, KnowledgeReindexPendingError } from '../../ingestion/KnowledgeIngestionService'
import * as embedding from '../../pipeline/indexing/embed'
import { createKnowledgeIndexStoreAtPath } from '../../pipeline/vectorstore/indexStore/createIndexStore'
import type { KnowledgeIndexStore } from '../../pipeline/vectorstore/indexStore/KnowledgeIndexStore'
import { toKnowledgeBaseId, toKnowledgeItemId } from '../../types'
import { createIndexDocumentsJobHandler } from '../indexDocumentsJobHandler'
import { createPrepareRootJobHandler } from '../prepareRootJobHandler'
import { createReindexSubtreeJobHandler } from '../reindexSubtreeJobHandler'

type QueuedJob = {
  id: string
  type: string
  queue: string
  status: 'pending' | 'running' | 'completed' | 'failed'
  input: unknown
  parentId: string | null
}

// Real database, filesystem, chunker and index store: only the job queue and the embedding provider are stubbed.
const { env, queue, embedManyMock } = vi.hoisted(() => ({
  env: { dataRoot: '' } as { dataRoot: string; store?: KnowledgeIndexStore },
  queue: [] as QueuedJob[],
  embedManyMock: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const mocked = mockApplicationFactory({
    AiService: { embedMany: embedManyMock },
    JobManager: {
      enqueue: (type: string, input: unknown, options: { queue?: string; parentId?: string }) => {
        const job: QueuedJob = {
          id: `job-${queue.length}-${type}`,
          type,
          queue: options.queue ?? '',
          status: 'pending',
          input,
          parentId: options.parentId ?? null
        }
        queue.push(job)
        return { id: job.id, snapshot: {}, finished: Promise.resolve({}) }
      },
      list: async (filter: { queue?: string; type?: string; status?: string[]; limit?: number }) => {
        const matched = queue.filter(
          (job) =>
            (!filter.queue || job.queue === filter.queue) &&
            (!filter.type || job.type === filter.type) &&
            (!filter.status || filter.status.includes(job.status))
        )
        return filter.limit === undefined ? matched : matched.slice(0, filter.limit)
      }
    },
    KnowledgeVectorStoreService: {
      getIndexStore: () => env.store,
      getIndexStoreIfExists: () => env.store
    }
  } as Parameters<typeof mockApplicationFactory>[0])
  mocked.application.getPath = vi.fn(() => env.dataRoot)
  return mocked
})

const BASE_ID = '11111111-1111-4111-8111-111111111111'
const ITEM_ID = '0198f3f2-7d1a-7abc-8def-123456789abc'
const OTHER_ITEM_ID = '0198f3f2-7d1b-7abc-8def-123456789abc'
const DIMENSIONS = 3

function paragraph(topic: string): string {
  return Array.from({ length: 12 }, (_, index) => `The ${topic} section explains detail number ${index}.`).join(' ')
}

const PARAGRAPHS = ['harbour', 'glacier', 'orchard', 'lantern'].map(paragraph)

describe('reindex vector reuse on a real index store', () => {
  const dbh = setupTestDatabase()
  let sourceDir: string
  let store: KnowledgeIndexStore
  let ingestion: KnowledgeIngestionService
  let handlers: Record<string, JobHandler<never>>
  let providerVector: number[]

  beforeEach(() => {
    queue.length = 0
    embedManyMock.mockReset()
    providerVector = [1, 0, 0]
    embedManyMock.mockImplementation(async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => providerVector)
    }))

    env.dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-knowledge-reindex-'))
    sourceDir = path.join(env.dataRoot, 'originals')
    fs.mkdirSync(sourceDir)
    fs.mkdirSync(path.join(env.dataRoot, BASE_ID, 'raw'), { recursive: true })
    store = createKnowledgeIndexStoreAtPath(path.join(env.dataRoot, 'index.sqlite'), { baseId: BASE_ID })
    env.store = store

    const lock = new KeyedMutex()
    const waits = new FileProcessingWaitManager()
    ingestion = new KnowledgeIngestionService(lock, waits)
    handlers = {
      'knowledge.prepare-root': createPrepareRootJobHandler(lock, ingestion),
      'knowledge.index-documents': createIndexDocumentsJobHandler(lock),
      'knowledge.reindex-subtree': createReindexSubtreeJobHandler(lock, ingestion, waits)
    }

    const embeddingModelId = createUniqueModelId('openai', 'embed')
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'openai', name: 'OpenAI', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: embeddingModelId,
        providerId: 'openai',
        modelId: 'embed',
        presetModelId: 'embed',
        name: 'embed',
        isEnabled: true,
        isHidden: false,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(knowledgeBaseTable)
      .values({
        id: BASE_ID,
        name: 'KB',
        orderKey: 'a0',
        status: 'completed',
        embeddingModelId,
        dimensions: DIMENSIONS,
        chunkSize: 128,
        chunkOverlap: 0
      })
      .run()
  })

  afterEach(() => {
    store.close()
    fs.rmSync(env.dataRoot, { recursive: true, force: true })
  })

  function rawPath(relativePath: string) {
    return path.join(env.dataRoot, BASE_ID, 'raw', relativePath)
  }

  function writeSource(name: string, paragraphs: string[]) {
    fs.writeFileSync(path.join(sourceDir, name), paragraphs.join('\n\n'))
  }

  async function queueFile(id: string, name: string, paragraphs: string[], processedName?: string) {
    writeSource(name, paragraphs)
    fs.copyFileSync(path.join(sourceDir, name), rawPath(name))
    if (processedName) fs.copyFileSync(path.join(sourceDir, name), rawPath(processedName))
    dbh.db
      .insert(knowledgeItemTable)
      .values({
        id,
        baseId: BASE_ID,
        type: 'file',
        data: {
          source: path.join(sourceDir, name),
          relativePath: name,
          ...(processedName ? { indexedRelativePath: processedName } : {})
        } as typeof knowledgeItemTable.$inferInsert.data,
        status: 'processing'
      })
      .run()
    await ingestion.scheduleItem(toKnowledgeBaseId(BASE_ID), toKnowledgeItemId(id))
  }

  async function addIndexedFile(id: string, name: string, paragraphs: string[], processedName?: string) {
    await queueFile(id, name, paragraphs, processedName)
    await drainJobs()
  }

  async function drainJobs(predicate: (job: QueuedJob) => boolean = () => true) {
    for (
      let job = queue.find((entry) => entry.status === 'pending' && predicate(entry));
      job;
      job = queue.find((entry) => entry.status === 'pending' && predicate(entry))
    ) {
      job.status = 'running'
      const handler = handlers[job.type]
      try {
        await handler.execute({
          jobId: job.id,
          input: job.input,
          attempt: 1,
          parentId: job.parentId,
          signal: new AbortController().signal,
          metadata: {},
          patchMetadata: async () => {},
          reportProgress: () => {},
          logger: {} as JobContext['logger']
        } as unknown as JobContext<never>)
        job.status = 'completed'
      } catch (error) {
        job.status = 'failed'
        await handler.onSettled?.({
          jobId: job.id,
          status: 'failed',
          input: job.input,
          error: { message: (error as Error).message }
        } as unknown as JobSettledEvent<never>)
      }
    }
  }

  async function reindex(options?: { force?: boolean }) {
    embedManyMock.mockClear()
    await ingestion.reindexItems(BASE_ID, [ITEM_ID], options)
    await drainJobs()
  }

  function embeddedTexts(): string[] {
    return embedManyMock.mock.calls.flatMap(([request]) => request.values as string[])
  }

  function indexedTexts(id = ITEM_ID): string[] {
    return store.listMaterialUnits(id).map((unit) => unit.text)
  }

  function setProviderEnabled(isEnabled: boolean) {
    dbh.db.update(userProviderTable).set({ isEnabled }).where(eq(userProviderTable.providerId, 'openai')).run()
  }

  it('fails a queued indexing job without embedding when its provider was disabled after enqueueing', async () => {
    await queueFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    expect(queue).toMatchObject([{ type: 'knowledge.index-documents', status: 'pending' }])
    setProviderEnabled(false)
    using embedTexts = vi.spyOn(embedding, 'embedKnowledgeTexts')

    await drainJobs()

    expect(knowledgeItemService.getById(ITEM_ID)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('disabled')
    })
    expect(embedTexts).not.toHaveBeenCalled()
    expect(embedManyMock).not.toHaveBeenCalled()
  })

  it('completes an ordinary reindex of an unchanged file when its provider is disabled before indexing starts', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    const before = indexedTexts()
    expect(before.length).toBeGreaterThan(1)
    embedManyMock.mockClear()

    // Queue an ordinary reindex while enabled and let reindex-subtree activate the item
    // while preserving its existing index, then disable the provider before indexing runs.
    await ingestion.reindexItems(BASE_ID, [ITEM_ID])
    await drainJobs((job) => job.type === 'knowledge.reindex-subtree')
    expect(knowledgeItemService.getById(ITEM_ID).status).toBe('processing')
    expect(queue.filter((job) => job.status === 'pending')).toMatchObject([{ type: 'knowledge.index-documents' }])

    setProviderEnabled(false)
    using embedTexts = vi.spyOn(embedding, 'embedKnowledgeTexts')

    await drainJobs()

    expect(knowledgeItemService.getById(ITEM_ID)).toMatchObject({ status: 'completed', error: null })
    expect(embedTexts).not.toHaveBeenCalled()
    expect(embedManyMock).not.toHaveBeenCalled()
    expect(indexedTexts()).toEqual(before)
    const hits = store.search({ queryText: '', queryEmbedding: [1, 0, 0], mode: 'vector', topK: 50 })
    expect(hits.map((hit) => hit.text).sort()).toEqual([...before].sort())
  })

  it('fails a changed-file ordinary reindex without embedding when its provider is disabled before indexing starts', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    embedManyMock.mockClear()

    writeSource('guide.txt', [...PARAGRAPHS.slice(0, 3), paragraph('volcano')])
    await ingestion.reindexItems(BASE_ID, [ITEM_ID])
    await drainJobs((job) => job.type === 'knowledge.reindex-subtree')
    expect(queue.filter((job) => job.status === 'pending')).toMatchObject([{ type: 'knowledge.index-documents' }])

    setProviderEnabled(false)
    using embedTexts = vi.spyOn(embedding, 'embedKnowledgeTexts')

    await drainJobs()

    expect(knowledgeItemService.getById(ITEM_ID)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('disabled')
    })
    expect(embedTexts).not.toHaveBeenCalled()
    expect(embedManyMock).not.toHaveBeenCalled()
  })

  it('fails a forced reindex without embedding when its provider is disabled before indexing starts', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    embedManyMock.mockClear()

    await ingestion.reindexItems(BASE_ID, [ITEM_ID], { force: true })
    setProviderEnabled(false)
    using embedTexts = vi.spyOn(embedding, 'embedKnowledgeTexts')

    await drainJobs()

    expect(knowledgeItemService.getById(ITEM_ID)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('disabled')
    })
    expect(embedTexts).not.toHaveBeenCalled()
    expect(embedManyMock).not.toHaveBeenCalled()
  })

  it('keeps the indexed folder if a regular file replaces its source while reindex is queued', async () => {
    writeSource('guide.txt', ['Harbour hours'])
    await ingestion.addItems(BASE_ID, [{ type: 'directory', data: { source: sourceDir } }])
    await drainJobs()
    const [folder] = knowledgeItemService.getRootItemsByBaseId(BASE_ID)
    const [guide] = knowledgeItemService.getSubtreeItems(BASE_ID, [folder.id])
    expect(indexedTexts(guide.id)).toEqual(['Harbour hours'])

    await ingestion.reindexItems(BASE_ID, [folder.id])
    fs.renameSync(sourceDir, sourceDir + '.old')
    fs.writeFileSync(sourceDir, 'See the wiki')
    await drainJobs()

    expect(knowledgeItemService.getById(folder.id).status).toBe('completed')
    expect(indexedTexts(guide.id)).toEqual(['Harbour hours'])
    expect(fs.readFileSync(rawPath('originals/guide.txt'), 'utf8')).toBe('Harbour hours')
  })

  it('rejects reindex before enqueue when a directory replaces a file', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', ['Harbour hours'])
    const source = path.join(sourceDir, 'guide.txt')
    fs.renameSync(source, source + '.old')
    fs.mkdirSync(source)

    await expect(ingestion.reindexItems(BASE_ID, [ITEM_ID])).rejects.toThrow('source file or folder no longer exists')
    expect(knowledgeItemService.getById(ITEM_ID).status).toBe('completed')
  })

  it('does not call the embedding provider when an unchanged file is reindexed', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    const before = indexedTexts()
    expect(before.length).toBeGreaterThan(1)

    await reindex()

    expect(embeddedTexts()).toEqual([])
    expect(knowledgeItemService.getById(ITEM_ID).status).toBe('completed')
    expect(indexedTexts()).toEqual(before)
    const hits = store.search({ queryText: '', queryEmbedding: [1, 0, 0], mode: 'vector', topK: 50 })
    expect(hits.map((hit) => hit.text).sort()).toEqual([...before].sort())
  })

  it('embeds only the new text of an edited file and drops the vectors of removed text', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    const before = indexedTexts()

    writeSource('guide.txt', [...PARAGRAPHS.slice(0, 3), paragraph('volcano')])
    await reindex()

    const after = indexedTexts()
    const added = after.filter((text) => !before.includes(text))
    expect(added.length).toBeGreaterThan(0)
    expect(added.length).toBeLessThan(after.length)
    expect(embeddedTexts().sort()).toEqual(added.sort())
    expect(store.describeIndexCounts()).toMatchObject({
      embeddings: new Set(after).size,
      unitsMissingEmbedding: 0
    })
    expect(store.search({ queryText: 'lantern', mode: 'bm25', topK: 5 })).toEqual([])
  })

  it('replaces the stored vectors of an unchanged file on a forced reindex', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    const texts = indexedTexts()

    providerVector = [0, 1, 0]
    await reindex({ force: true })

    expect(embeddedTexts().sort()).toEqual([...texts].sort())
    const [top] = store.search({ queryText: '', queryEmbedding: [0, 1, 0], mode: 'vector', topK: 1 })
    expect(top.score).toBeCloseTo(1)
  })

  it('keeps the vectors of unchanged text when a rebuild fails, so the retry reuses them', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    const before = indexedTexts()

    writeSource('guide.txt', [...PARAGRAPHS.slice(0, 3), paragraph('volcano')])
    embedManyMock.mockRejectedValueOnce(new Error('provider unavailable'))
    await reindex()
    expect(knowledgeItemService.getById(ITEM_ID)).toMatchObject({ status: 'failed', error: 'provider unavailable' })

    await reindex()

    expect(knowledgeItemService.getById(ITEM_ID).status).toBe('completed')
    expect(embeddedTexts().filter((text) => before.includes(text))).toEqual([])
  })

  // Dropping a processed artifact frees its path; a rebuild that then fails must not leave the index holding it.
  it('lets a new file take the path of a dropped processed artifact after a failed rebuild', async () => {
    await addIndexedFile(ITEM_ID, 'report.txt', PARAGRAPHS, 'report.md')
    expect(store.getMaterialByRelativePath('report.md')).toMatchObject({ materialId: ITEM_ID })

    writeSource('report.txt', [paragraph('volcano')])
    embedManyMock.mockRejectedValueOnce(new Error('provider unavailable'))
    await reindex()
    expect(knowledgeItemService.getById(ITEM_ID)).toMatchObject({
      status: 'failed',
      data: { relativePath: 'report.txt' }
    })

    await addIndexedFile(OTHER_ITEM_ID, 'report.md', [paragraph('meadow')])

    expect(knowledgeItemService.getById(OTHER_ITEM_ID)).toMatchObject({ status: 'completed', error: null })
    await reindex()
    expect(knowledgeItemService.getById(ITEM_ID).status).toBe('completed')
    expect(store.getMaterialByRelativePath('report.txt')).toMatchObject({ materialId: ITEM_ID })
    expect(store.getMaterialByRelativePath('report.md')).toMatchObject({ materialId: OTHER_ITEM_ID })
  })

  it('rejects a forced reindex for an item with a pending reindex, while allowing unrelated items and settled reindexes', async () => {
    await addIndexedFile(ITEM_ID, 'guide.txt', PARAGRAPHS)
    await addIndexedFile(OTHER_ITEM_ID, 'other.txt', [paragraph('meadow')])
    await ingestion.reindexItems(BASE_ID, [ITEM_ID])

    await expect(ingestion.reindexItems(BASE_ID, [ITEM_ID], { force: true })).rejects.toBeInstanceOf(
      KnowledgeReindexPendingError
    )
    // An unrelated item in the same base has its own per-root idempotency key and is not blocked.
    await expect(ingestion.reindexItems(BASE_ID, [OTHER_ITEM_ID], { force: true })).resolves.toBeUndefined()
    expect(queue.filter((job) => job.status === 'pending' && job.type === 'knowledge.reindex-subtree')).toHaveLength(2)

    await drainJobs()

    // Once the pending reindex settles, forcing the same item is accepted again.
    await expect(ingestion.reindexItems(BASE_ID, [ITEM_ID], { force: true })).resolves.toBeUndefined()
    await drainJobs()
    expect(knowledgeItemService.getById(ITEM_ID).status).toBe('completed')
  })
})
