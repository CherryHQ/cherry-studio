import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { knowledgeBaseTable, knowledgeItemTable } from '@data/db/schemas/knowledge'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { manageKnowledge } from '@main/ai/tools/knowledgeLookup'
import type { JobContext, JobHandler, JobSettledEvent } from '@main/core/job/types'
import type { KnowledgeItemOf } from '@shared/data/types/knowledge'
import { createUniqueModelId } from '@shared/data/types/model'
import { KeyedMutex } from '@shared/utils/async'
import type { PosixRelativeFilePath } from '@shared/utils/file'

import { FileProcessingWaitManager } from '../../ingestion/FileProcessingWaitManager'
import { KnowledgeIngestionService, KnowledgeReindexPendingError } from '../../ingestion/KnowledgeIngestionService'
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
const { env, queue, embedManyMock, serviceRegistry } = vi.hoisted(() => ({
  env: { dataRoot: '' } as { dataRoot: string; store?: KnowledgeIndexStore },
  queue: [] as QueuedJob[],
  serviceRegistry: {} as Record<string, unknown>,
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
    },
    // Synthesis pages are written through the real kb_manage surface (regression below);
    // its facade delegates to the ingestion service registered by beforeEach.
    KnowledgeService: {
      getBase: (baseId: string) => ({ id: baseId, status: 'completed' }),
      addItems: (baseId: string, inputs: unknown) =>
        (serviceRegistry.ingestion as KnowledgeIngestionService).addItems(baseId, inputs as never)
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
    dbh.db.insert(userProviderTable).values({ providerId: 'openai', name: 'OpenAI', orderKey: 'a0' }).run()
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

  async function addIndexedFile(id: string, name: string, paragraphs: string[], processedName?: string) {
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
    await drainJobs()
  }

  async function drainJobs() {
    for (
      let job = queue.find((entry) => entry.status === 'pending');
      job;
      job = queue.find((entry) => entry.status === 'pending')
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

  // Regression (PR #31408 f7, I1 directory face): a container's pinned `raw/` prefix is the
  // material identity that synthesis `sources` citations resolve by. Re-selecting it from the
  // folder basename at every expand shifted suffixed names down after a same-titled sibling was
  // deleted (bot repro: `docs_1/a.md` → `docs/a.md`, `docs_2/a.md` → `docs_1/a.md`), so a
  // citation silently resolved to another folder's content or vanished. The prefix a container
  // already owns must survive restore and reindex whenever no other item took that name.
  describe('directory prefix identity across restore and reindex', () => {
    const RESTORED_ID = '22222222-2222-4222-8222-222222222222'

    function makeSameTitledFolder(parentName: string, topic: string): string {
      const dir = path.join(env.dataRoot, parentName, 'docs')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'note.md'), paragraph(topic))
      return dir
    }

    function deleteFolderRows(baseId: string, folderId: string): void {
      for (const descendant of knowledgeItemService.getSubtreeItems(baseId, [folderId])) {
        knowledgeItemService.delete(descendant.id)
      }
      knowledgeItemService.delete(folderId)
    }

    async function importSameTitledFolders(topics: string[]) {
      const sources = topics.map((topic, index) => makeSameTitledFolder(`parent-${index}`, topic))
      await ingestion.addItems(
        BASE_ID,
        sources.map((source) => ({ type: 'directory' as const, data: { source } }))
      )
      await drainJobs()
      return knowledgeItemService.getRootItemsByBaseId(BASE_ID)
    }

    it('keeps a suffixed prefix when a reindex finds the base name free', async () => {
      const [folderA, folderB] = await importSameTitledFolders(['harbour', 'glacier'])
      expect([folderA, folderB].map((folder) => folder.data.relativePath)).toEqual(['docs', 'docs_1'])
      const citedMaterial = store.getMaterialByRelativePath('docs_1/note.md')
      expect(citedMaterial).not.toBeNull()

      // The approved citation is `/docs_1/note.md` (glacier). Free the plain `docs` name, then
      // reindex the citing folder — the old basename-first rule pulled it up to `docs/note.md`,
      // leaving `/docs_1/note.md` pointing at another document or nothing.
      fs.rmSync(path.dirname(folderA.data.source), { recursive: true, force: true })
      deleteFolderRows(BASE_ID, folderA.id)
      // A real delete also purges the shell bytes; without this the leftover `raw/docs/`
      // would be the harness's residue, not evidence about where B lands.
      fs.rmSync(rawPath('docs'), { recursive: true, force: true })
      await ingestion.reindexItems(BASE_ID, [folderB.id])
      await drainJobs()

      expect(knowledgeItemService.getById(folderB.id).data.relativePath).toBe('docs_1')
      expect(fs.readFileSync(rawPath(path.join('docs_1', 'note.md')), 'utf8')).toContain('glacier')
      expect(fs.existsSync(rawPath(path.join('docs', 'note.md')))).toBe(false)
      expect(store.getMaterialByRelativePath('docs_1/note.md')).not.toBeNull()
    })

    it('restores same-titled folders onto their pinned prefixes so citations resolve to the approved content', async () => {
      const [folderA, folderB, folderC] = await importSameTitledFolders(['harbour', 'glacier', 'orchard'])
      expect([folderA, folderB, folderC].map((folder) => folder.data.relativePath)).toEqual([
        'docs',
        'docs_1',
        'docs_2'
      ])
      const citations = [
        { resource: '/docs_1/note.md', marker: 'glacier' },
        { resource: '/docs_2/note.md', marker: 'orchard' }
      ]

      // Delete the first folder, then restore the base into a fresh one. Restore creates each
      // container through the real add surface carrying source + pinned relativePath — exactly
      // what `toRestoreRuntimeInput` passes (its carry-through is pinned in KnowledgeService.test.ts).
      deleteFolderRows(BASE_ID, folderA.id)
      const [baseRow] = dbh.db.select().from(knowledgeBaseTable).all()
      dbh.db
        .insert(knowledgeBaseTable)
        .values({
          id: RESTORED_ID,
          name: 'Restored KB',
          orderKey: 'a1',
          status: 'completed',
          embeddingModelId: baseRow.embeddingModelId,
          dimensions: baseRow.dimensions,
          chunkSize: baseRow.chunkSize,
          chunkOverlap: baseRow.chunkOverlap
        })
        .run()
      const restoredStore = createKnowledgeIndexStoreAtPath(path.join(env.dataRoot, 'index-restored.sqlite'), {
        baseId: RESTORED_ID
      })
      env.store = restoredStore
      try {
        await ingestion.addItems(
          RESTORED_ID,
          [folderB, folderC].map((folder) => {
            const live = knowledgeItemService.getById(folder.id)
            return {
              type: 'directory' as const,
              data: { source: live.data.source, relativePath: live.data.relativePath }
            }
          })
        )
        await drainJobs()

        const restoredFolders = knowledgeItemService.getRootItemsByBaseId(RESTORED_ID)
        expect(restoredFolders.map((folder) => folder.data.relativePath)).toEqual(['docs_1', 'docs_2'])
        // Citation-to-content identity: every approved path resolves in the restored base to the
        // very content it was approved against — no redirection, no dangling path.
        for (const { resource, marker } of citations) {
          const relativePath = resource.slice(1)
          expect(restoredStore.getMaterialByRelativePath(relativePath)).not.toBeNull()
          expect(fs.readFileSync(path.join(env.dataRoot, RESTORED_ID, 'raw', relativePath), 'utf8')).toContain(marker)
        }
        // The shifted-spelling state the old code produced must not exist: nothing lands at `docs`.
        expect(fs.existsSync(path.join(env.dataRoot, RESTORED_ID, 'raw', 'docs', 'note.md'))).toBe(false)
        expect(restoredStore.getMaterialByRelativePath('docs/note.md')).toBeNull()
      } finally {
        restoredStore.close()
        env.store = store
      }
    })
  })

  // Regression (PR #31408 f8, I1 — repeat delivery #3): directories created by a folder SCAN
  // carried no stored namespace, so reindexing one subfolder from inside the parent moved its
  // whole subtree to a fresh top-level prefix (`project/docs/a.md` → `docs/a.md`). After a
  // restore re-scanned the parent (back to `project/docs/…`), the freed `docs` name was taken
  // by an unrelated import — and synthesis pages approved against the drifted paths silently
  // resolved to the new folder's content while keeping `verified.by = human:owner`.
  describe('nested directory identity across reindex and restore', () => {
    const RESTORED_NESTED_ID = '33333333-3333-4333-8333-333333333333'

    it('keeps citations stable through nested reindex, real synthesis approval, restore, and reuse of the freed name', async () => {
      // 1. Import `project` containing docs/a.md and b.md.
      const project = path.join(sourceDir, 'project')
      fs.mkdirSync(path.join(project, 'docs'), { recursive: true })
      fs.writeFileSync(path.join(project, 'docs', 'a.md'), paragraph('glacier'))
      fs.writeFileSync(path.join(project, 'b.md'), paragraph('harbour'))
      await ingestion.addItems(BASE_ID, [{ type: 'directory', data: { source: project } }])
      await drainJobs()
      serviceRegistry.ingestion = ingestion

      const [projectRow] = knowledgeItemService.getRootItemsByBaseId(BASE_ID)
      const nested = knowledgeItemService
        .getSubtreeItems(BASE_ID, [projectRow.id])
        .filter((i): i is KnowledgeItemOf<'directory'> => i.type === 'directory')
        .find((i) => i.id !== projectRow.id)!
      expect(nested).toBeDefined()
      // A scan-created subfolder belongs under its parent's namespace, not under a name of
      // its own picked at reindex time — the namespace must be recorded on the row at creation.
      expect(nested.data.relativePath).toBe('project/docs')

      // 2. Reindex the subfolder alone (ordinary UI operation) and confirm material identities
      //    reported by the store are untouched.
      await ingestion.reindexItems(BASE_ID, [nested.id])
      await drainJobs()
      expect(knowledgeItemService.getById(nested.id).status).toBe('completed')
      expect(store.getMaterialByRelativePath('project/docs/a.md')).not.toBeNull()
      expect(store.getMaterialByRelativePath('docs/a.md')).toBeNull()
      expect(fs.readFileSync(rawPath(path.join('project', 'docs', 'a.md')), 'utf8')).toContain('glacier')

      // 3. Approve a synthesis through the real kb_manage surface, citing the ids the reindex
      //    actually produced (file rows' stored relativePaths — what kb_search reports).
      const leafFiles = knowledgeItemService
        .getSubtreeItems(BASE_ID, [projectRow.id])
        .filter((i): i is KnowledgeItemOf<'file'> => i.type === 'file')
      const fileA = leafFiles.find((i) => i.data.relativePath === 'project/docs/a.md')!
      const fileB = leafFiles.find((i) => i.data.relativePath === 'project/b.md')!
      const manageResult = await manageKnowledge(
        {
          action: 'add',
          baseId: BASE_ID,
          type: 'note',
          title: 'Synthesis',
          content: 'The glacier and the harbour complement each other.',
          sources: [{ conceptId: fileA.data.relativePath }, { conceptId: fileB.data.relativePath }]
        },
        [],
        { humanApproved: true }
      )
      await drainJobs()
      expect(manageResult).not.toHaveProperty('error')
      const synthesisRow = knowledgeItemService
        .getRootItemsByBaseId(BASE_ID)
        .filter((i): i is KnowledgeItemOf<'note'> => i.type === 'note')
        .find((i) => i.data.synthesis)
      expect(synthesisRow?.data.synthesis).toMatchObject({ verified: { by: 'human:owner' } })
      const approvedSources = (synthesisRow!.data.synthesis as { sources: Array<{ resource: string }> }).sources
        .map((s) => s.resource)
        .sort()
      expect(approvedSources).toEqual(['/project/b.md', '/project/docs/a.md'])

      // 4. Restore without touching any source: container roots are recreated through the real
      //    add surface carrying source + pinned relativePath — the shape `toRestoreRuntimeInput`
      //    produces — and the nested folder is recreated by the parent's scan.
      const [baseRow] = dbh.db.select().from(knowledgeBaseTable).all()
      dbh.db
        .insert(knowledgeBaseTable)
        .values({
          id: RESTORED_NESTED_ID,
          name: 'Restored Nested KB',
          orderKey: 'a1',
          status: 'completed',
          embeddingModelId: baseRow.embeddingModelId,
          dimensions: baseRow.dimensions,
          chunkSize: baseRow.chunkSize,
          chunkOverlap: baseRow.chunkOverlap
        })
        .run()
      const restoredStore = createKnowledgeIndexStoreAtPath(path.join(env.dataRoot, 'index-nested.sqlite'), {
        baseId: RESTORED_NESTED_ID
      })
      env.store = restoredStore
      const restoredIngestion = new KnowledgeIngestionService(new KeyedMutex(), new FileProcessingWaitManager())
      serviceRegistry.ingestion = restoredIngestion
      try {
        await restoredIngestion.addItems(RESTORED_NESTED_ID, [
          { type: 'directory', data: { source: project, relativePath: 'project' as PosixRelativeFilePath } },
          {
            type: 'note',
            data: {
              source: 'Synthesis',
              content: synthesisRow!.data.content,
              synthesis: synthesisRow!.data.synthesis
            }
          }
        ])
        await drainJobs()

        // 5. Import an unrelated folder named `docs` — the freed top-level slot a drifted
        //    nested-namespace citation would silently resolve into.
        const unrelated = path.join(env.dataRoot, 'unrelated', 'docs')
        fs.mkdirSync(unrelated, { recursive: true })
        fs.writeFileSync(path.join(unrelated, 'a.md'), 'Unrelated payroll information.\n\n' + paragraph('ledger'))
        await restoredIngestion.addItems(RESTORED_NESTED_ID, [{ type: 'directory', data: { source: unrelated } }])
        await drainJobs()
        expect(fs.readFileSync(path.join(env.dataRoot, RESTORED_NESTED_ID, 'raw', 'docs', 'a.md'), 'utf8')).toContain(
          'payroll'
        )

        // Every stored citation resolves to exactly the content it was approved against.
        const restoredSynthesis = knowledgeItemService
          .getRootItemsByBaseId(RESTORED_NESTED_ID)
          .filter((i): i is KnowledgeItemOf<'note'> => i.type === 'note')
          .find((i) => i.data.synthesis)!
        for (const citation of (restoredSynthesis.data.synthesis as { sources: Array<{ resource: string }> }).sources) {
          const relativePath = citation.resource.slice(1)
          expect(restoredStore.getMaterialByRelativePath(relativePath)).not.toBeNull()
          const bytes = fs.readFileSync(path.join(env.dataRoot, RESTORED_NESTED_ID, 'raw', relativePath), 'utf8')
          const marker = relativePath === 'project/docs/a.md' ? 'glacier' : 'harbour'
          expect(bytes).toContain(marker)
          expect(bytes).not.toContain('payroll')
        }
      } finally {
        restoredStore.close()
        env.store = store
        serviceRegistry.ingestion = ingestion
      }
    })
  })
})
