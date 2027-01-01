import { existsSync } from 'node:fs'
import path, { basename, resolve as resolvePath } from 'node:path'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as LifecycleModule from '@main/core/lifecycle'
import type {
  FileProcessingTask,
  FileProcessingTaskId,
  SettledFileProcessingTask,
  StartedFileProcessingTask
} from '@main/features/fileProcessing'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import { FILE_PROCESSING_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED } from '@shared/data/types/fileProcessing'
import {
  KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL,
  KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED,
  type KnowledgeBase,
  type KnowledgeItemOf,
  type KnowledgeSynthesisMeta
} from '@shared/data/types/knowledge'
import type { AbsoluteFilePath } from '@shared/types/file'
import type { PosixRelativeFilePath } from '@shared/utils/file'

import { getKnowledgeBaseFilePath } from '../pathStorage'
import type * as PathStorage from '../pathStorage'

const {
  cancelManyMock,
  cancelMock,
  loggerErrorMock,
  getIndexStoreMock,
  deleteStoreMock,
  enqueueMock,
  enqueueTxMock,
  fileProcessingCancelTaskMock,
  fileProcessingOnDidChangeTaskMock,
  fileProcessingStartTaskMock,
  getJobMock,
  aiEmbedManyMock,
  knowledgeBaseCreateMock,
  knowledgeBaseDeleteMock,
  knowledgeBaseGetByIdMock,
  knowledgeBaseListAllIdsMock,
  knowledgeBaseListForDiscoveryMock,
  knowledgeBaseListMock,
  knowledgeBaseUpdateMock,
  knowledgeItemCreateActiveMock,
  knowledgeItemDeleteMock,
  knowledgeItemGetDeletingRootGroupsMock,
  knowledgeItemFailInterruptedItemsMock,
  knowledgeItemClearIndexedRelativePathMock,
  knowledgeItemGetByIdMock,
  knowledgeItemGetItemsByBaseIdMock,
  knowledgeItemGetOutermostSelectedItemIdsMock,
  knowledgeItemGetRootItemsByBaseIdMock,
  knowledgeItemGetSubtreeItemsMock,
  knowledgeItemSetSubtreeStatusMock,
  knowledgeItemSetSubtreeStatusTxMock,
  knowledgeItemUpdateStatusMock,
  listMock,
  registerHandlerMock,
  rerankKnowledgeSearchResultsMock,
  copyFileIntoKnowledgeBaseAtMock,
  writeFileIntoKnowledgeBaseAtMock,
  deleteKnowledgeItemFilesBestEffortMock,
  fsLstatMock,
  fsStatMock,
  deleteMaterialsMock,
  listMaterialUnitsMock,
  storeSearchMock,
  getMaterialByRelativePathMock,
  readMaterialContentMock,
  probeKnowledgeFileMock,
  probeKnowledgeSourcePathMock
} = vi.hoisted(() => ({
  cancelManyMock: vi.fn(),
  cancelMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  getIndexStoreMock: vi.fn(),
  deleteStoreMock: vi.fn(),
  enqueueMock: vi.fn(),
  enqueueTxMock: vi.fn(),
  fileProcessingCancelTaskMock: vi.fn(),
  fileProcessingOnDidChangeTaskMock: vi.fn(),
  fileProcessingStartTaskMock: vi.fn(),
  getJobMock: vi.fn(),
  aiEmbedManyMock: vi.fn(),
  knowledgeBaseCreateMock: vi.fn(),
  knowledgeBaseDeleteMock: vi.fn(),
  knowledgeBaseGetByIdMock: vi.fn(),
  knowledgeBaseListAllIdsMock: vi.fn(),
  knowledgeBaseListForDiscoveryMock: vi.fn(),
  knowledgeBaseListMock: vi.fn(),
  knowledgeBaseUpdateMock: vi.fn(),
  knowledgeItemCreateActiveMock: vi.fn(),
  knowledgeItemDeleteMock: vi.fn(),
  knowledgeItemGetDeletingRootGroupsMock: vi.fn(),
  knowledgeItemFailInterruptedItemsMock: vi.fn(),
  knowledgeItemGetByIdMock: vi.fn(),
  knowledgeItemGetItemsByBaseIdMock: vi.fn(),
  knowledgeItemGetOutermostSelectedItemIdsMock: vi.fn(),
  knowledgeItemGetRootItemsByBaseIdMock: vi.fn(),
  knowledgeItemGetSubtreeItemsMock: vi.fn(),
  knowledgeItemSetSubtreeStatusMock: vi.fn(),
  knowledgeItemClearIndexedRelativePathMock: vi.fn(),
  knowledgeItemSetSubtreeStatusTxMock: vi.fn(),
  knowledgeItemUpdateStatusMock: vi.fn(),
  listMock: vi.fn(),
  registerHandlerMock: vi.fn(),
  rerankKnowledgeSearchResultsMock: vi.fn(),
  copyFileIntoKnowledgeBaseAtMock: vi.fn(),
  writeFileIntoKnowledgeBaseAtMock: vi.fn(),
  deleteKnowledgeItemFilesBestEffortMock: vi.fn(),
  fsLstatMock: vi.fn(),
  fsStatMock: vi.fn(),
  deleteMaterialsMock: vi.fn(),
  listMaterialUnitsMock: vi.fn(),
  storeSearchMock: vi.fn(),
  getMaterialByRelativePathMock: vi.fn(),
  readMaterialContentMock: vi.fn(),
  probeKnowledgeFileMock: vi.fn(),
  probeKnowledgeSourcePathMock: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const { default: nodePath } = await import('node:path')
  const mocked = mockApplicationFactory({
    FileProcessingService: {
      cancelTask: fileProcessingCancelTaskMock,
      onDidChangeTask: fileProcessingOnDidChangeTaskMock,
      startTask: fileProcessingStartTaskMock
    },
    JobManager: {
      cancel: cancelMock,
      cancelMany: cancelManyMock,
      enqueue: enqueueMock,
      enqueueTx: enqueueTxMock,
      get: getJobMock,
      list: listMock,
      registerHandler: registerHandlerMock
    },
    KnowledgeVectorStoreService: {
      getIndexStore: getIndexStoreMock,
      getIndexStoreIfExists: getIndexStoreMock,
      deleteStore: deleteStoreMock
    },
    AiService: {
      embedMany: aiEmbedManyMock
    }
  } as Parameters<typeof mockApplicationFactory>[0])
  // The shared `/mock/<key>` stub has no drive, so `path.join` on Windows yields `\mock\…`, which
  // AbsoluteFilePathSchema rejects; resolve it to a host-absolute root instead.
  mocked.application.getPath = vi.fn((key: string, filename?: string) => nodePath.resolve('/mock', key, filename ?? ''))
  return mocked
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      error: loggerErrorMock,
      info: vi.fn(),
      warn: vi.fn()
    })
  }
}))

vi.mock('node:fs/promises', () => ({
  default: {
    lstat: fsLstatMock,
    stat: fsStatMock
  }
}))

vi.mock('@main/core/lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof LifecycleModule>()

  class MockBaseService {
    registerDisposable = vi.fn((disposableOrFn: { dispose: () => void } | (() => void)) => {
      return typeof disposableOrFn === 'function' ? { dispose: disposableOrFn } : disposableOrFn
    })
  }

  return {
    ...actual,
    BaseService: MockBaseService
  }
})

vi.mock('@data/services/KnowledgeBaseService', () => ({
  knowledgeBaseService: {
    create: knowledgeBaseCreateMock,
    delete: knowledgeBaseDeleteMock,
    getById: knowledgeBaseGetByIdMock,
    listAllIds: knowledgeBaseListAllIdsMock,
    listForDiscovery: knowledgeBaseListForDiscoveryMock,
    list: knowledgeBaseListMock,
    update: knowledgeBaseUpdateMock
  }
}))

vi.mock('@data/services/KnowledgeItemService', () => ({
  knowledgeItemService: {
    clearIndexedRelativePath: knowledgeItemClearIndexedRelativePathMock,
    createActive: knowledgeItemCreateActiveMock,
    delete: knowledgeItemDeleteMock,
    getDeletingRootGroups: knowledgeItemGetDeletingRootGroupsMock,
    failInterruptedItems: knowledgeItemFailInterruptedItemsMock,
    getById: knowledgeItemGetByIdMock,
    getSubtreeItems: knowledgeItemGetSubtreeItemsMock,
    getItemsByBaseId: knowledgeItemGetItemsByBaseIdMock,
    getOutermostSelectedItemIds: knowledgeItemGetOutermostSelectedItemIdsMock,
    getRootItemsByBaseId: knowledgeItemGetRootItemsByBaseIdMock,
    setSubtreeStatus: knowledgeItemSetSubtreeStatusMock,
    setSubtreeStatusTx: knowledgeItemSetSubtreeStatusTxMock,
    updateStatus: knowledgeItemUpdateStatusMock
  }
}))

vi.mock('../pipeline/indexing/rerank', () => ({
  rerankKnowledgeSearchResults: rerankKnowledgeSearchResultsMock
}))

vi.mock('../pathStorage', async () => {
  const actual = await vi.importActual<typeof PathStorage>('../pathStorage')
  return {
    ...actual,
    copyFileIntoKnowledgeBaseAt: copyFileIntoKnowledgeBaseAtMock,
    writeFileIntoKnowledgeBaseAt: writeFileIntoKnowledgeBaseAtMock,
    deleteKnowledgeItemFilesBestEffort: deleteKnowledgeItemFilesBestEffortMock,
    probeKnowledgeFile: probeKnowledgeFileMock,
    probeKnowledgeSourcePath: probeKnowledgeSourcePathMock
  }
})

vi.mock('@main/utils/binaryResolver', () => ({
  getBinaryPath: async () =>
    `${process.cwd()}/resources/binaries/${process.platform}-${process.arch}/rg${process.platform === 'win32' ? '.exe' : ''}`
}))

const { KnowledgeService } = await import('../KnowledgeService')
const ripgrepModule = await import('@main/ai/mcp/servers/filesystem/types')
// Unit-test CI does not download the bundled binaries; the real-ripgrep cases run wherever `pnpm dev` fetched them.
const hasBundledRipgrep = existsSync(await ripgrepModule.getRipgrepBinaryPath())
const { KNOWLEDGE_TREE_MAX_NODES } = await import('../query/KnowledgeConceptService')

const knowledgeDataPath = (...segments: string[]) => path.resolve('/mock/feature.knowledgebase.data', ...segments)

const NOTE_ITEM_ID = '0198f3f2-7d1a-7abc-8def-123456789abc'
const DELETING_NOTE_ITEM_ID = '0198f3f2-7d1b-7abc-8def-123456789abc'
const MISSING_NOTE_ITEM_ID = '0198f3f2-7d1c-7abc-8def-123456789abc'
const FAILED_NOTE_ITEM_ID = '0198f3f2-7d1d-7abc-8def-123456789abc'
const PROCESSING_NOTE_ITEM_ID = '0198f3f2-7d1e-7abc-8def-123456789abc'
const EMBEDDING_NOTE_ITEM_ID = '0198f3f2-7d1f-7abc-8def-123456789abc'
function createBase(overrides: Partial<KnowledgeBase> = {}): KnowledgeBase {
  return {
    orderKey: 'a0',
    id: 'kb-1',
    name: 'KB',
    groupId: null,
    dimensions: 3,
    embeddingModelId: 'provider::embed',
    rerankModelId: null,
    fileProcessorId: null,
    status: 'completed',
    error: null,
    chunkSize: 1024,
    chunkOverlap: 200,
    chunkStrategy: 'structured',
    chunkSeparator: '\\n\\n',
    documentCount: 10,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z',
    ...overrides
  }
}

function createNoteItem(
  id = 'note-1',
  baseId = 'kb-1',
  groupId: string | null = null,
  status: KnowledgeItemOf<'note'>['status'] = 'processing'
): KnowledgeItemOf<'note'> {
  const lifecycle =
    status === 'failed' ? ({ status, error: `failed ${id}` } as const) : ({ status, error: null } as const)

  return {
    id,
    baseId,
    groupId,
    type: 'note',
    data: { source: id, content: `hello ${id}` },
    ...lifecycle,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z'
  }
}

function createDirectoryItem(
  id = 'dir-1',
  groupId: string | null = null,
  status: KnowledgeItemOf<'directory'>['status'] = 'processing'
): KnowledgeItemOf<'directory'> {
  const lifecycle =
    status === 'failed' ? ({ status, error: `failed ${id}` } as const) : ({ status, error: null } as const)

  return {
    id,
    baseId: 'kb-1',
    groupId,
    type: 'directory',
    data: { source: `/${id}` },
    ...lifecycle,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z'
  }
}

function createFileItem(
  id = 'file-1',
  baseId = 'kb-1',
  source = resolvePath('/docs/source.pdf'),
  status: KnowledgeItemOf<'file'>['status'] = 'processing',
  indexedRelativePath?: PosixRelativeFilePath
): KnowledgeItemOf<'file'> {
  const lifecycle =
    status === 'failed' ? ({ status, error: `failed ${id}` } as const) : ({ status, error: null } as const)

  return {
    id,
    baseId,
    groupId: null,
    type: 'file',
    data: {
      source,
      relativePath: basename(source) as PosixRelativeFilePath,
      ...(indexedRelativePath ? { indexedRelativePath } : {})
    },
    ...lifecycle,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z'
  }
}

function expectFailedBaseGuard(error: unknown, operation: string) {
  expect(isDataApiError(error)).toBe(true)
  expect(error).toMatchObject({
    code: ErrorCode.VALIDATION_ERROR,
    message: `Cannot ${operation} failed knowledge base`
  })
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve
    reject = promiseReject
  })
  return { promise, resolve, reject }
}

/** `[from, relativePath]` for every byte copy the enqueued `knowledge.copy-sources` jobs owe, in order. */
function enqueuedSourceCopies(): Array<[string, string]> {
  return enqueueMock.mock.calls
    .filter(([type]) => type === 'knowledge.copy-sources')
    .flatMap(([, payload]) =>
      (payload as { copies: Array<{ from: string; relativePath: string }> }).copies.map((copy): [string, string] => [
        copy.from,
        copy.relativePath
      ])
    )
}

type IngestionInternals = {
  addItems(
    baseId: string,
    inputs: unknown[],
    conflictStrategy?: 'rename' | 'detect' | 'replace',
    options?: { copyInline?: boolean }
  ): Promise<unknown>
  scheduleItem(baseId: string, itemId: string, parentJobId?: string | null): Promise<void>
}

function ingestionOf(service: unknown): IngestionInternals {
  return (service as { ingestionService: IngestionInternals }).ingestionService
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function queuedTask(): Extract<FileProcessingTask, { status: 'queued' }> {
  return {
    id: 'fp-task-1' as FileProcessingTaskId,
    feature: 'document_to_markdown',
    processorId: 'doc2x',
    status: 'queued'
  }
}

function completedTask(): SettledFileProcessingTask {
  return {
    ...queuedTask(),
    status: 'completed',
    artifact: { kind: 'file', format: 'markdown', path: resolvePath('/kb/raw/source.md') as AbsoluteFilePath }
  }
}

function startedTask(done: Promise<SettledFileProcessingTask>): StartedFileProcessingTask {
  return { task: queuedTask(), done }
}

const createdItemBaseIds = new Map<string, string>()

describe('KnowledgeService', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    createdItemBaseIds.clear()
    knowledgeBaseCreateMock.mockReturnValue(createBase())
    knowledgeBaseDeleteMock.mockReturnValue(undefined)
    deleteStoreMock.mockResolvedValue(undefined)
    knowledgeBaseGetByIdMock.mockReturnValue(createBase())
    knowledgeBaseListAllIdsMock.mockReturnValue(new Set())
    knowledgeBaseListForDiscoveryMock.mockReturnValue({ items: [], total: 0 })
    knowledgeBaseUpdateMock.mockImplementation((_id: string, patch: Partial<KnowledgeBase>) => createBase(patch))
    fsStatMock.mockResolvedValue({
      isFile: () => true,
      size: 1024,
      birthtime: new Date('2026-04-08T00:00:00.000Z')
    })
    fsLstatMock.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    // Reindex source-existence gate: default every source readable so existing reindex tests are
    // unaffected; the missing/unverifiable-source tests override these per case.
    probeKnowledgeFileMock.mockResolvedValue('readable')
    probeKnowledgeSourcePathMock.mockResolvedValue('readable')
    copyFileIntoKnowledgeBaseAtMock.mockImplementation(
      async (_baseId: string, _sourcePath: string, relativePath: string) => relativePath
    )
    writeFileIntoKnowledgeBaseAtMock.mockImplementation(
      async (_baseId: string, relativePath: string, _content: string) => relativePath
    )
    knowledgeItemCreateActiveMock.mockImplementation(
      (baseId: string, input: { type?: string; data: { source: string } }) => {
        createdItemBaseIds.set(input.data.source, baseId)
        if (input.type === 'file') {
          return createFileItem(input.data.source, baseId, input.data.source, 'processing')
        }
        return createNoteItem(input.data.source, baseId, null, 'processing')
      }
    )
    knowledgeItemDeleteMock.mockReturnValue(undefined)
    deleteKnowledgeItemFilesBestEffortMock.mockResolvedValue(undefined)
    knowledgeItemGetDeletingRootGroupsMock.mockReturnValue([])
    knowledgeItemFailInterruptedItemsMock.mockReturnValue(0)
    knowledgeItemGetByIdMock.mockImplementation((id: string) => {
      return createNoteItem(id, createdItemBaseIds.get(id) ?? 'kb-1')
    })
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([])
    knowledgeItemGetOutermostSelectedItemIdsMock.mockImplementation((_baseId: string, itemIds: string[]) => [
      ...new Set(itemIds)
    ])
    knowledgeItemGetSubtreeItemsMock.mockImplementation(
      (_baseId: string, rootIds: string[], options: { includeRoots?: boolean; leafOnly?: boolean } = {}) => {
        if (options.leafOnly) {
          return [createNoteItem('note-1', 'kb-1', null, 'completed')]
        }

        return options.includeRoots ? rootIds.map((id) => createNoteItem(id, 'kb-1', null, 'completed')) : []
      }
    )
    knowledgeItemSetSubtreeStatusMock.mockReturnValue(['note-1'])
    knowledgeItemSetSubtreeStatusTxMock.mockReturnValue(['note-1'])
    knowledgeItemUpdateStatusMock.mockImplementation((id: string, status: KnowledgeItemOf<'note'>['status']) => {
      return createNoteItem(id, createdItemBaseIds.get(id) ?? 'kb-1', null, status)
    })
    enqueueMock.mockReturnValue({ id: 'job-1', snapshot: {}, finished: Promise.resolve({}) })
    enqueueTxMock.mockReturnValue({ id: 'job-1', snapshot: {}, finished: Promise.resolve({}) })
    fileProcessingStartTaskMock.mockResolvedValue(startedTask(Promise.resolve(completedTask())))
    fileProcessingCancelTaskMock.mockResolvedValue('cancelled')
    fileProcessingOnDidChangeTaskMock.mockReturnValue({ dispose: vi.fn() })
    getJobMock.mockResolvedValue(null)
    listMock.mockResolvedValue([])
    getIndexStoreMock.mockReturnValue({
      deleteMaterials: deleteMaterialsMock,
      search: storeSearchMock,
      listMaterialUnits: listMaterialUnitsMock,
      getMaterialByRelativePath: getMaterialByRelativePathMock,
      readMaterialContent: readMaterialContentMock
    })
    deleteMaterialsMock.mockResolvedValue(undefined)
    listMaterialUnitsMock.mockReturnValue([])
    storeSearchMock.mockResolvedValue([])
    getMaterialByRelativePathMock.mockResolvedValue(null)
    readMaterialContentMock.mockResolvedValue(null)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValue([])
    aiEmbedManyMock.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] })
    rerankKnowledgeSearchResultsMock.mockImplementation(async (_base, _query, results) => results)
  })

  it('does not cancel knowledge jobs during service shutdown', async () => {
    const service = new KnowledgeService()
    const stop = (service as unknown as { onStop?: () => Promise<void> }).onStop

    if (stop) {
      await stop.call(service)
    }

    expect(cancelManyMock).not.toHaveBeenCalled()
  })

  it('recovers deleting roots by enqueueing delete cleanup jobs after all services are ready', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetDeletingRootGroupsMock.mockReturnValueOnce([
      { baseId: 'kb-1', rootItemIds: ['note-1'] },
      { baseId: 'kb-2', rootItemIds: ['dir-1', 'note-2'] }
    ])

    await (service as unknown as { onAllReady: () => Promise<void> }).onAllReady()

    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.delete-subtree',
      { baseId: 'kb-1', rootItemIds: ['note-1'] },
      expect.objectContaining({
        idempotencyKey: 'knowledge:kb-1:note-1:delete',
        queue: 'base.kb-1'
      })
    )
    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.delete-subtree',
      { baseId: 'kb-2', rootItemIds: ['dir-1', 'note-2'] },
      expect.objectContaining({
        idempotencyKey: 'knowledge:kb-2:dir-1,note-2:delete',
        queue: 'base.kb-2'
      })
    )
  })

  it('keeps recovering other deleting roots when one recovery enqueue fails', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetDeletingRootGroupsMock.mockReturnValueOnce([
      { baseId: 'kb-1', rootItemIds: ['note-1'] },
      { baseId: 'kb-2', rootItemIds: ['note-2'] }
    ])
    enqueueMock
      .mockImplementationOnce(() => {
        throw new Error('enqueue failed')
      })
      .mockReturnValueOnce({
        id: 'job-2',
        snapshot: {},
        finished: Promise.resolve({})
      })

    await expect((service as unknown as { onAllReady: () => Promise<void> }).onAllReady()).resolves.toBeUndefined()

    expect(enqueueMock).toHaveBeenCalledTimes(2)
  })

  it('logs and stops startup deleting recovery when the initial scan fails', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetDeletingRootGroupsMock.mockImplementationOnce(() => {
      throw new Error('scan failed')
    })

    await expect((service as unknown as { onAllReady: () => Promise<void> }).onAllReady()).resolves.toBeUndefined()

    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('parks items interrupted mid-indexing at failed after all services are ready', async () => {
    const service = new KnowledgeService()
    knowledgeItemFailInterruptedItemsMock.mockReturnValueOnce(3)

    await (service as unknown as { onAllReady: () => Promise<void> }).onAllReady()

    expect(knowledgeItemFailInterruptedItemsMock).toHaveBeenCalledWith(KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED)
  })

  it('does not let interrupted-item recovery failure abort startup', async () => {
    const service = new KnowledgeService()
    knowledgeItemFailInterruptedItemsMock.mockImplementationOnce(() => {
      throw new Error('mark failed')
    })

    await expect((service as unknown as { onAllReady: () => Promise<void> }).onAllReady()).resolves.toBeUndefined()

    expect(knowledgeItemFailInterruptedItemsMock).toHaveBeenCalledWith(KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED)
  })

  it('creates vector artifacts after creating the base and rolls back on artifact failure', async () => {
    const service = new KnowledgeService()
    const base = createBase({ id: 'created-base' })
    knowledgeBaseCreateMock.mockReturnValueOnce(base)

    await expect(service.createBase({ name: 'KB', dimensions: 3, embeddingModelId: 'provider::embed' })).resolves.toBe(
      base
    )
    expect(getIndexStoreMock).toHaveBeenCalledWith(base)

    getIndexStoreMock.mockImplementationOnce(() => {
      throw new Error('store failed')
    })
    await expect(
      service.createBase({ name: 'KB', dimensions: 3, embeddingModelId: 'provider::embed' })
    ).rejects.toThrow('store failed')
    expect(knowledgeBaseDeleteMock).toHaveBeenCalledWith('kb-1')
  })

  it('rollback removes the orphaned index dir and still surfaces the original error when cleanup itself fails', async () => {
    const service = new KnowledgeService()
    getIndexStoreMock.mockImplementationOnce(() => {
      throw new Error('store failed')
    })
    // Even if the orphan-dir cleanup throws, the caller must see the open error.
    deleteStoreMock.mockRejectedValueOnce(new Error('cleanup boom'))

    await expect(
      service.createBase({ name: 'KB', dimensions: 3, embeddingModelId: 'provider::embed' })
    ).rejects.toThrow('store failed')

    expect(deleteStoreMock).toHaveBeenCalledWith('kb-1')
    expect(knowledgeBaseDeleteMock).toHaveBeenCalledWith('kb-1')
  })

  it('removes orphan artifacts only when the base is still unowned', async () => {
    const service = new KnowledgeService()

    await expect(service.removeOrphanBaseArtifacts('orphan-base')).resolves.toBe(true)
    expect(deleteStoreMock).toHaveBeenCalledWith('orphan-base')

    knowledgeBaseListAllIdsMock.mockReturnValueOnce(new Set(['owned-base']))
    await expect(service.removeOrphanBaseArtifacts('owned-base')).resolves.toBe(false)
    expect(deleteStoreMock).not.toHaveBeenCalledWith('owned-base')
  })

  it('serializes orphan cleanup and artifact creation for the same base', async () => {
    const service = new KnowledgeService()
    const cleanupEntered = createDeferred()
    const releaseCleanup = createDeferred()
    const base = createBase({ id: 'kb-1' })
    deleteStoreMock.mockImplementationOnce(async () => {
      cleanupEntered.resolve()
      await releaseCleanup.promise
    })
    knowledgeBaseCreateMock.mockReturnValueOnce(base)

    const cleanup = service.removeOrphanBaseArtifacts(base.id)
    await cleanupEntered.promise
    const creation = service.createBase({ name: 'KB', dimensions: 3, embeddingModelId: 'provider::embed' })
    await flushMicrotasks()

    expect(getIndexStoreMock).not.toHaveBeenCalled()

    releaseCleanup.resolve()
    await expect(cleanup).resolves.toBe(true)
    await expect(creation).resolves.toBe(base)
    expect(getIndexStoreMock).toHaveBeenCalledWith(base)
  })

  it('deletes the SQLite base without waiting for slow artifact cleanup', async () => {
    const service = new KnowledgeService()
    const cleanup = createDeferred()
    deleteStoreMock.mockReturnValueOnce(cleanup.promise)

    const deletion = service.deleteBase('kb-1')
    await flushMicrotasks()

    expect(listMock).toHaveBeenCalledWith({
      queue: 'base.kb-1',
      status: ['pending', 'delayed', 'running'],
      type: [
        'knowledge.copy-sources',
        'knowledge.prepare-root',
        'knowledge.index-documents',
        'knowledge.check-file-processing-result',
        'knowledge.delete-subtree',
        'knowledge.reindex-subtree'
      ],
      limit: 5000
    })
    expect(deleteStoreMock).toHaveBeenCalledWith('kb-1')
    expect(knowledgeBaseDeleteMock).toHaveBeenCalledWith('kb-1')
    expect(listMock.mock.invocationCallOrder[0]).toBeLessThan(deleteStoreMock.mock.invocationCallOrder[0])
    await expect(deletion).resolves.toBeUndefined()

    cleanup.resolve()
    await cleanup.promise
  })

  it('keeps a logically deleted base removed when background artifact cleanup fails', async () => {
    const service = new KnowledgeService()
    const cleanupError = new Error('directory busy')
    deleteStoreMock.mockRejectedValueOnce(cleanupError)

    await expect(service.deleteBase('kb-1')).resolves.toBeUndefined()
    await flushMicrotasks()

    expect(knowledgeBaseDeleteMock).toHaveBeenCalledWith('kb-1')
    expect(loggerErrorMock).toHaveBeenCalledWith('Failed to delete knowledge base vector artifacts', cleanupError, {
      baseId: 'kb-1'
    })
  })

  it('cancels the file processing items are waiting on before deleting a base', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(
      createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
    )
    fileProcessingStartTaskMock.mockResolvedValueOnce(startedTask(new Promise(() => {})))
    await ingestionOf(service).scheduleItem('kb-1', 'file-1')

    await service.deleteBase('kb-1')

    expect(fileProcessingCancelTaskMock).toHaveBeenCalledWith('fp-task-1', 'delete-base')
    expect(fileProcessingCancelTaskMock.mock.invocationCallOrder[0]).toBeLessThan(
      deleteStoreMock.mock.invocationCallOrder[0]
    )
  })

  it('restores a failed base by creating a new base and enqueueing restored root items', async () => {
    const service = new KnowledgeService()
    const restoredBase = createBase({ id: 'restored-kb', embeddingModelId: 'provider::new', dimensions: 6 })
    knowledgeBaseGetByIdMock
      .mockReturnValueOnce(createBase({ id: 'source-kb', status: 'failed' }))
      .mockReturnValueOnce(restoredBase)
      .mockReturnValueOnce(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([createNoteItem('source-note', 'source-kb')])

    await expect(
      service.restoreBase({
        sourceBaseId: 'source-kb',
        name: 'Restored KB',
        embeddingModelId: 'provider::new',
        dimensions: 6
      })
    ).resolves.toEqual({ base: restoredBase, skippedMissingSourceCount: 0 })

    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.index-documents',
      expect.objectContaining({ baseId: 'restored-kb' }),
      expect.objectContaining({ idempotencyKey: expect.stringContaining('knowledge:restored-kb:') })
    )
  })

  it('carries synthesis provenance through restore instead of downgrading the page to a plain note', async () => {
    // Regression (PR #31408 review): `toRestoreRuntimeInput` rebuilt note data as
    // { source, content }, dropping the persisted `data.synthesis` — the restored base
    // then re-captured the page as a plain Note, losing its §5.1 sources and §5.2 trust
    // records. Review f7 extended the carry to the snapshot path: the row pins the original
    // name and its bytes are copied, so citations to this page keep resolving to it.
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb' })
    const restoredBase = createBase({ id: 'restored-kb' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    const synthesis: KnowledgeSynthesisMeta = {
      sources: [{ resource: '/docs/a.md', title: 'A' }, { resource: 'kb://other/x.md' }],
      generated: { by: 'cherry-agent', at: '2026-06-11T10:00:00.000Z' },
      verified: { by: 'human:owner', at: '2026-06-11T10:05:00.000Z' }
    }
    const sourceNote: KnowledgeItemOf<'note'> = {
      ...createNoteItem('source-note', 'source-kb'),
      data: {
        source: 'source-note',
        content: 'synthesis body',
        synthesis,
        relativePath: 'source-note.md' as PosixRelativeFilePath
      }
    }
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([sourceNote])

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::embed',
      dimensions: 3
    })

    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledWith(
      'restored-kb',
      expect.objectContaining({
        type: 'note',
        data: { source: 'source-note', content: 'synthesis body', synthesis, relativePath: 'source-note.md' }
      }),
      expect.anything()
    )
  })

  it('carries the original note snapshot path and bytes through restore so synthesis citations stay accurate', async () => {
    // Regression (PR #31408 f6, I1): restore discarded each note's material relativePath and
    // re-captured lazily, so same-titled notes were renamed on re-capture while a synthesis page's
    // preserved `/Research_1.md`-style citations silently redirected to another document (or
    // vanished). Restore must carry the snapshot path/name (and its bytes) so a restored note keeps
    // the identity its citations point at. Mirror the URL restore: carry the source snapshot file
    // so first index reads it offline instead of re-capturing under a fresh name.
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb' })
    const restoredBase = createBase({ id: 'restored-kb' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    const synthesis: KnowledgeSynthesisMeta = {
      sources: [{ resource: '/Research_1.md' }, { resource: '/Research_2.md' }],
      generated: { by: 'cherry-agent', at: '2026-06-11T10:00:00.000Z' },
      verified: { by: 'human:owner', at: '2026-06-11T10:05:00.000Z' }
    }
    const synthNote: KnowledgeItemOf<'note'> = {
      ...createNoteItem('synth', 'source-kb'),
      data: {
        source: 'Synthesis',
        content: 'combined body',
        synthesis,
        relativePath: 'Synthesis.md' as PosixRelativeFilePath
      }
    }
    const cited1: KnowledgeItemOf<'note'> = {
      ...createNoteItem('cited-1', 'source-kb'),
      data: { source: 'Research', content: 'body one', relativePath: 'Research_1.md' as PosixRelativeFilePath }
    }
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([synthNote, cited1])

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::embed',
      dimensions: 3
    })

    // The restored rows pin the original snapshot name (first index then reads the copied file
    // instead of re-capturing under a fresh name), and the original bytes are copied in under the
    // same names — so the citation `/Research_1.md` still resolves to its body.
    expect(knowledgeItemCreateActiveMock.mock.calls.map(([, input]) => input.data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'Synthesis',
          content: 'combined body',
          synthesis,
          relativePath: 'Synthesis.md'
        }),
        expect.objectContaining({
          source: 'Research',
          content: 'body one',
          relativePath: 'Research_1.md'
        })
      ])
    )
    expect(copyFileIntoKnowledgeBaseAtMock.mock.calls).toEqual(
      expect.arrayContaining([
        ['restored-kb', getKnowledgeBaseFilePath('source-kb', 'Synthesis.md' as PosixRelativeFilePath), 'Synthesis.md'],
        [
          'restored-kb',
          getKnowledgeBaseFilePath('source-kb', 'Research_1.md' as PosixRelativeFilePath),
          'Research_1.md'
        ]
      ])
    )
    // Pinned rows persist only source/content/synthesis/relativePath — the restore-only carrier
    // fields never reach the strict row schema.
    for (const [, row] of knowledgeItemCreateActiveMock.mock.calls) {
      expect(row.data).not.toHaveProperty('snapshotName')
      expect(row.data).not.toHaveProperty('snapshotPath')
    }
  })

  it('rebuilds a note snapshot at its original name when the snapshot file is unreadable', async () => {
    // Remedy (PR #31408 f6 review P2-1): a note whose captured snapshot the disk no longer
    // holds must NOT fall back to lazy re-capture — the name re-allocation would drift with
    // scheduling order and re-open the misdirection hole. The content is in-hand, so restore
    // deterministically rebuilds the snapshot bytes under the original name instead.
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb' })
    const restoredBase = createBase({ id: 'restored-kb' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    probeKnowledgeFileMock.mockImplementation(async (_baseId: string, relativePath: string) =>
      relativePath === 'Gone.md' ? 'missing' : 'readable'
    )
    const stale: KnowledgeItemOf<'note'> = {
      ...createNoteItem('stale-note', 'source-kb'),
      data: { source: 'Gone', content: 'still in db', relativePath: 'Gone.md' as PosixRelativeFilePath }
    }
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([stale])

    await expect(
      service.restoreBase({
        sourceBaseId: 'source-kb',
        name: 'Restored KB',
        embeddingModelId: 'provider::embed',
        dimensions: 3
      })
    ).resolves.toEqual({ base: restoredBase, skippedMissingSourceCount: 0 })

    // The note's snapshot was probed, found missing, and rebuilt: the row still pins the
    // original name, and the snapshot bytes (OKF frontmatter + in-hand content) are written there.
    expect(probeKnowledgeFileMock).toHaveBeenCalledWith('source-kb', 'Gone.md')
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledWith(
      'restored-kb',
      expect.objectContaining({
        type: 'note',
        data: { source: 'Gone', content: 'still in db', relativePath: 'Gone.md' }
      }),
      expect.anything()
    )
    expect(writeFileIntoKnowledgeBaseAtMock).toHaveBeenCalledWith(
      'restored-kb',
      'Gone.md',
      expect.stringContaining('still in db')
    )
    expect(copyFileIntoKnowledgeBaseAtMock).not.toHaveBeenCalled()
    // The restore-only carrier fields must not persist onto the row (createInput is rebuilt from
    // source/content/synthesis + pinned name only). A leaked key would hit the strict row schema.
    const rebuiltRow = knowledgeItemCreateActiveMock.mock.calls.find(([, i]) => i.data.relativePath === 'Gone.md')?.[1]
    expect(rebuiltRow?.data).not.toHaveProperty('snapshotName')
    expect(rebuiltRow?.data).not.toHaveProperty('snapshotPath')
  })

  // Regression (PR #31408 f7, I1 directory face): synthesis pages also cite folder-imported
  // materials, whose identity is the container's pinned `raw/` prefix. Restore must carry that
  // pinned prefix through verbatim (the expansion side keeps it — see chooseDirectoryPathPrefix);
  // a refactor that rebuilt directory data without `relativePath` would silently hand the
  // citation-identity fix back to re-allocation.
  it('carries pinned directory prefixes through restore so expanded citations keep their identity', async () => {
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb' })
    const restoredBase = createBase({ id: 'restored-kb' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    const synthesis: KnowledgeSynthesisMeta = {
      sources: [{ resource: '/docs_1/a.md' }, { resource: '/docs_2/a.md' }],
      generated: { by: 'cherry-agent', at: '2026-06-11T10:00:00.000Z' }
    }
    const synthNote: KnowledgeItemOf<'note'> = {
      ...createNoteItem('synth', 'source-kb'),
      data: {
        source: 'Synthesis',
        content: 'combined body',
        synthesis,
        relativePath: 'Synthesis.md' as PosixRelativeFilePath
      }
    }
    const dirB: KnowledgeItemOf<'directory'> = {
      ...createDirectoryItem('dir-b'),
      baseId: 'source-kb',
      data: { source: resolvePath('/parents/second/docs'), relativePath: 'docs_1' as PosixRelativeFilePath }
    }
    const dirC: KnowledgeItemOf<'directory'> = {
      ...createDirectoryItem('dir-c'),
      baseId: 'source-kb',
      data: { source: resolvePath('/parents/third/docs'), relativePath: 'docs_2' as PosixRelativeFilePath }
    }
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([synthNote, dirB, dirC])

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::embed',
      dimensions: 3
    })

    const directoryRows = knowledgeItemCreateActiveMock.mock.calls
      .filter(([, input]) => input.type === 'directory')
      .map(([, input]) => input.data)
    expect(directoryRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relativePath: 'docs_1' }),
        expect.objectContaining({ relativePath: 'docs_2' })
      ])
    )
    // The citing page's `sources` survive verbatim — every citation path still names the prefix
    // its container was pinned to, so after expansion each resolves to the approved document.
    const synthRow = knowledgeItemCreateActiveMock.mock.calls.find(([, input]) => input.type === 'note')?.[1]
    expect(synthRow?.data).toEqual(expect.objectContaining({ synthesis }))
  })

  it('keeps same-titled notes apart when both snapshots are unreadable (restore-order independence)', async () => {
    // The compound state that kept I1 alive (PR #31408 f6 review P2-1): two same-titled notes
    // whose snapshot bytes are BOTH gone previously fell back to lazy re-capture, where names
    // are re-allocated against scheduling order — the `_1` suffixes could swap and a synthesis
    // citation would silently redirect to the other note's bytes. Rebuilding each under its
    // own original name keeps the identities fixed regardless of scheduling.
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb' })
    const restoredBase = createBase({ id: 'restored-kb' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    probeKnowledgeFileMock.mockResolvedValue('missing')
    const synthesis: KnowledgeSynthesisMeta = {
      sources: [{ resource: '/Research_1.md' }, { resource: '/Research_2.md' }],
      generated: { by: 'cherry-agent', at: '2026-06-11T10:00:00.000Z' },
      verified: { by: 'human:owner', at: '2026-06-11T10:05:00.000Z' }
    }
    const note = (id: string, relativePath: string, content: string): KnowledgeItemOf<'note'> => ({
      ...createNoteItem(id, 'source-kb'),
      data: { source: 'Research', content, relativePath: relativePath as PosixRelativeFilePath }
    })
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([
      note('cited-b', 'Research_1.md', 'body one'),
      note('cited-c', 'Research_2.md', 'body two'),
      {
        ...createNoteItem('synth', 'source-kb'),
        data: {
          source: 'Weekly',
          content: 'combined',
          synthesis,
          relativePath: 'Weekly.md' as PosixRelativeFilePath
        }
      }
    ])

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::embed',
      dimensions: 3
    })

    // Each cited note pins its own original name and receives its own rebuilt bytes.
    const written = new Map(writeFileIntoKnowledgeBaseAtMock.mock.calls.map(([, rel, text]) => [rel, text]))
    expect(written.get('Research_1.md')).toContain('body one')
    expect(written.get('Research_2.md')).toContain('body two')
    // So the synthesis citation `/Research_1.md` still identifies "body one", never its twin.
    expect(knowledgeItemCreateActiveMock.mock.calls.map(([, input]) => input.data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: 'body one', relativePath: 'Research_1.md' }),
        expect.objectContaining({ content: 'body two', relativePath: 'Research_2.md' }),
        expect.objectContaining({ content: 'combined', synthesis, relativePath: 'Weekly.md' })
      ])
    )
  })

  it('restores a base without embeddings as BM25-only', async () => {
    const service = new KnowledgeService()
    const restoredBase = createBase({ id: 'restored-kb', embeddingModelId: null, dimensions: null })
    knowledgeBaseGetByIdMock
      .mockReturnValueOnce(createBase({ id: 'source-kb' }))
      .mockReturnValueOnce(restoredBase)
      .mockReturnValueOnce(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([createNoteItem('source-note', 'source-kb')])

    await expect(
      service.restoreBase({
        sourceBaseId: 'source-kb',
        name: 'Restored BM25 KB',
        embeddingModelId: null,
        dimensions: null
      })
    ).resolves.toEqual({ base: restoredBase, skippedMissingSourceCount: 0 })

    expect(knowledgeBaseCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ embeddingModelId: null, dimensions: null })
    )
  })

  it('carries the source base rerank threshold into the restored base', async () => {
    // Restore must not silently reset the configured rerank threshold: `KnowledgeBaseService.create`
    // persists `threshold ?? null`, so omitting it from the create DTO would relax post-rerank
    // relevance filtering after a rebuild even though the migration and RAG config preserve it.
    const service = new KnowledgeService()
    const restoredBase = createBase({ id: 'restored-kb', embeddingModelId: 'provider::new', dimensions: 6 })
    knowledgeBaseGetByIdMock
      .mockReturnValueOnce(
        createBase({ id: 'source-kb', status: 'failed', rerankModelId: 'provider::rerank', threshold: 0.42 })
      )
      .mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([createNoteItem('source-note', 'source-kb')])

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::new',
      dimensions: 6
    })

    expect(knowledgeBaseCreateMock).toHaveBeenCalledWith(expect.objectContaining({ threshold: 0.42 }))
  })

  it('skips roots missing a required copy and restores the rest (partial restore)', async () => {
    // M4: a failed base often holds an item whose source no longer exists — a v1-migrated directory
    // child has a virtual path with no raw/ file, and a deleted file has no material to copy. Because
    // addItems is atomic, one such item used to abort the whole restore. Restore now probes each root
    // and skips only the genuinely-missing ones, restoring the rest.
    const service = new KnowledgeService()
    const restoredBase = createBase({ id: 'restored-kb', embeddingModelId: 'provider::new', dimensions: 6 })
    knowledgeBaseGetByIdMock
      .mockReturnValueOnce(createBase({ id: 'source-kb', status: 'failed' }))
      .mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([
      createNoteItem('keep-note', 'source-kb'),
      createFileItem('gone-file', 'source-kb', resolvePath('/docs/gone.pdf')),
      createFileItem(
        'processed',
        'source-kb',
        resolvePath('/docs/report.pdf'),
        'completed',
        'report.md' as PosixRelativeFilePath
      ),
      {
        ...createNoteItem('captured', 'source-kb'),
        type: 'url',
        data: { source: 'https://example.com', url: 'https://example.com', relativePath: 'page.md' }
      }
    ])
    // Only the processed Markdown survives. Restore also needs its PDF and the captured URL needs its snapshot.
    probeKnowledgeFileMock.mockImplementation(async (_baseId, path) => (path === 'report.md' ? 'readable' : 'missing'))

    await expect(
      service.restoreBase({
        sourceBaseId: 'source-kb',
        name: 'Restored KB',
        embeddingModelId: 'provider::new',
        dimensions: 6
      })
    ).resolves.toEqual({ base: restoredBase, skippedMissingSourceCount: 3 })

    expect(createdItemBaseIds.get('keep-note')).toBe('restored-kb')
    expect(copyFileIntoKnowledgeBaseAtMock).not.toHaveBeenCalled()
  })

  it('keeps an unverifiable source during restore instead of skipping it (restore is not reindex)', async () => {
    // The restore docstring promises an `unverifiable` source (a transient/permission probe error, not
    // a genuine ENOENT) is KEPT — the invariant that separates restore from reindex, which skips both
    // `missing` and `unverifiable`. Restore skips only `missing`. A refactor that also skipped
    // `unverifiable` would silently drop recoverable items and still pass every other restore test.
    const service = new KnowledgeService()
    const restoredBase = createBase({ id: 'restored-kb', embeddingModelId: 'provider::new', dimensions: 6 })
    knowledgeBaseGetByIdMock
      .mockReturnValueOnce(createBase({ id: 'source-kb', status: 'failed' }))
      .mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([
      createFileItem('probe-fail-file', 'source-kb', resolvePath('/docs/report.pdf'))
    ])
    // A transient/permission probe error classifies the source as `unverifiable`, not `missing`.
    probeKnowledgeFileMock.mockResolvedValue('unverifiable')

    await expect(
      service.restoreBase({
        sourceBaseId: 'source-kb',
        name: 'Restored KB',
        embeddingModelId: 'provider::new',
        dimensions: 6
      })
    ).resolves.toEqual({ base: restoredBase, skippedMissingSourceCount: 0 })

    // The unverifiable-source file is restored into the new base, not dropped.
    expect(createdItemBaseIds.get(resolvePath('/docs/report.pdf'))).toBe('restored-kb')
  })

  it('creates an empty base and counts every root when all sources are missing', async () => {
    // When every root's source is genuinely gone, restorableRootItems is empty: createBase still builds
    // the fully-configured base, addItems([]) short-circuits without enqueuing an index job, and
    // skippedMissingSourceCount equals the root count. This is the deliberate never-abort tradeoff (the
    // dialog surfaces the generic skipped-sources warning) — pin the count so it can't silently change.
    const service = new KnowledgeService()
    const restoredBase = createBase({ id: 'restored-kb', embeddingModelId: 'provider::new', dimensions: 6 })
    knowledgeBaseGetByIdMock
      .mockReturnValueOnce(createBase({ id: 'source-kb', status: 'failed' }))
      .mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([
      createFileItem('gone-1', 'source-kb', resolvePath('/docs/gone-1.pdf')),
      createFileItem('gone-2', 'source-kb', resolvePath('/docs/gone-2.pdf'))
    ])
    probeKnowledgeFileMock.mockResolvedValue('missing')

    await expect(
      service.restoreBase({
        sourceBaseId: 'source-kb',
        name: 'Restored KB',
        embeddingModelId: 'provider::new',
        dimensions: 6
      })
    ).resolves.toEqual({ base: restoredBase, skippedMissingSourceCount: 2 })

    // The empty base is still created; nothing is enqueued because addItems([]) short-circuits.
    expect(knowledgeBaseCreateMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(createdItemBaseIds.size).toBe(0)
  })

  it('restores a completed base when embedding model and dimensions are unchanged', async () => {
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb', embeddingModelId: 'provider::embed', dimensions: 3 })
    const restoredBase = createBase({ id: 'restored-kb', embeddingModelId: 'provider::embed', dimensions: 3 })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([])

    await expect(
      service.restoreBase({
        sourceBaseId: 'source-kb',
        name: 'Restored KB',
        embeddingModelId: 'provider::embed',
        dimensions: 3
      })
    ).resolves.toEqual({ base: restoredBase, skippedMissingSourceCount: 0 })

    expect(knowledgeBaseCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Restored KB',
        embeddingModelId: 'provider::embed',
        dimensions: 3
      })
    )
  })

  it('removes a failed restored base even when background artifact cleanup also fails', async () => {
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb', embeddingModelId: 'provider::embed', dimensions: 3 })
    const restoredBase = createBase({ id: 'restored-kb', embeddingModelId: 'provider::embed', dimensions: 3 })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([createNoteItem('source-note', 'source-kb')])
    enqueueMock.mockImplementationOnce(() => {
      throw new Error('enqueue failed')
    })
    deleteStoreMock.mockRejectedValueOnce(new Error('delete store failed'))

    await expect(
      service.restoreBase({
        sourceBaseId: 'source-kb',
        name: 'Restored KB',
        embeddingModelId: 'provider::embed',
        dimensions: 3
      })
    ).rejects.toThrow('Failed to restore knowledge items: enqueue failed')

    await flushMicrotasks()
    expect(knowledgeBaseDeleteMock).toHaveBeenCalledWith('restored-kb')
    expect(loggerErrorMock).toHaveBeenCalledWith(
      'Failed to delete knowledge base vector artifacts',
      expect.objectContaining({ message: 'delete store failed' }),
      { baseId: 'restored-kb' }
    )
  })

  it('restores a file that is still being copied in from its original, not the missing base copy', async () => {
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb' })
    const restoredBase = createBase({ id: 'restored-kb' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)
    const original = path.resolve('/docs/report.pdf')
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([
      createFileItem('src-file', 'source-kb', original, 'preparing')
    ])
    const restoredFile = createFileItem('restored-file', 'restored-kb', original, 'processing')
    knowledgeItemCreateActiveMock.mockReturnValueOnce(restoredFile)
    knowledgeItemGetByIdMock.mockReturnValue(restoredFile)

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::embed',
      dimensions: 3
    })

    // The source base never received the bytes, so the original is what gets probed and copied.
    expect(probeKnowledgeSourcePathMock).toHaveBeenCalledWith(original, 'file')
    expect(probeKnowledgeFileMock).not.toHaveBeenCalled()
    expect(copyFileIntoKnowledgeBaseAtMock.mock.calls).toEqual([['restored-kb', original, 'report.pdf']])
  })

  it('restores a processed file by copying its source and artifact, then indexes without reprocessing', async () => {
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb', fileProcessorId: 'doc2x' })
    const restoredBase = createBase({ id: 'restored-kb', fileProcessorId: 'doc2x' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)

    const processedSourceFile = {
      ...createFileItem('src-file', 'source-kb', resolvePath('/docs/report.pdf')),
      data: {
        source: resolvePath('/docs/report.pdf'),
        relativePath: 'report.pdf' as PosixRelativeFilePath,
        indexedRelativePath: 'report.md' as PosixRelativeFilePath
      }
    }
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([processedSourceFile])

    const restoredFile = {
      ...createFileItem('restored-file', 'restored-kb', resolvePath('/docs/report.pdf'), 'processing'),
      data: {
        source: resolvePath('/docs/report.pdf'),
        relativePath: 'report.pdf' as PosixRelativeFilePath,
        indexedRelativePath: 'report.md' as PosixRelativeFilePath
      }
    }
    knowledgeItemCreateActiveMock.mockReturnValueOnce(restoredFile)
    knowledgeItemGetByIdMock.mockReturnValue(restoredFile)

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::embed',
      dimensions: 3
    })

    // Both the source file and its already-processed artifact are copied into the restored base.
    expect(copyFileIntoKnowledgeBaseAtMock.mock.calls).toEqual([
      ['restored-kb', knowledgeDataPath('source-kb', 'raw', 'report.pdf'), 'report.pdf'],
      ['restored-kb', knowledgeDataPath('source-kb', 'raw', 'report.md'), 'report.md']
    ])
    // The created item carries the artifact path.
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledWith(
      'restored-kb',
      expect.objectContaining({
        type: 'file',
        data: {
          source: resolvePath('/docs/report.pdf'),
          relativePath: 'report.pdf' as PosixRelativeFilePath,
          indexedRelativePath: 'report.md' as PosixRelativeFilePath
        }
      }),
      { awaitingCopy: false }
    )
    // The file processor is skipped and indexing runs straight from the artifact (re-embedding still happens).
    expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.index-documents',
      expect.objectContaining({ baseId: 'restored-kb', itemId: 'restored-file' }),
      expect.anything()
    )
  })

  it('restores a url with a captured snapshot by copying it in so the first index reads it offline', async () => {
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb' })
    const restoredBase = createBase({ id: 'restored-kb' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)

    const sourceUrl = {
      ...createNoteItem('source-url', 'source-kb'),
      type: 'url' as const,
      data: {
        source: 'https://example.com',
        url: 'https://example.com',
        relativePath: 'example-page.md' as PosixRelativeFilePath
      }
    }
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([sourceUrl])

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::embed',
      dimensions: 3
    })

    // The snapshot markdown is copied into the restored base under the same name.
    expect(copyFileIntoKnowledgeBaseAtMock).toHaveBeenCalledWith(
      'restored-kb',
      knowledgeDataPath('source-kb', 'raw', 'example-page.md'),
      'example-page.md'
    )
    // The created url item is pinned to the copied snapshot so first index reads it offline.
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledWith(
      'restored-kb',
      expect.objectContaining({
        type: 'url',
        data: {
          source: 'https://example.com',
          url: 'https://example.com',
          relativePath: 'example-page.md' as PosixRelativeFilePath
        }
      }),
      { awaitingCopy: false }
    )
  })

  it('restores a url without a captured snapshot by re-fetching on first index', async () => {
    const service = new KnowledgeService()
    const sourceBase = createBase({ id: 'source-kb' })
    const restoredBase = createBase({ id: 'restored-kb' })
    knowledgeBaseGetByIdMock.mockReturnValueOnce(sourceBase).mockReturnValue(restoredBase)
    knowledgeBaseCreateMock.mockReturnValueOnce(restoredBase)

    const sourceUrl = {
      ...createNoteItem('source-url', 'source-kb'),
      type: 'url' as const,
      data: { source: 'https://example.com', url: 'https://example.com' }
    }
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValueOnce([sourceUrl])

    await service.restoreBase({
      sourceBaseId: 'source-kb',
      name: 'Restored KB',
      embeddingModelId: 'provider::embed',
      dimensions: 3
    })

    // No snapshot to carry: the restored url has no relativePath so first index re-captures it.
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledWith(
      'restored-kb',
      expect.objectContaining({ type: 'url', data: { source: 'https://example.com', url: 'https://example.com' } }),
      { awaitingCopy: false }
    )
    expect(copyFileIntoKnowledgeBaseAtMock).not.toHaveBeenCalled()
  })

  // Guard (PR #31408 f7, I2): the add boundary rejects a lone `snapshotPath` (schema coupling
  // test in shared/data/types), and the ingestion plan must additionally make it structurally
  // impossible for restore-only carrier fields to reach the persisted row — a leaked key breaks
  // strict row parsing later. Cast simulates a caller bypassing the schema.
  it('never persists restore-only note fields even when snapshotPath arrives without snapshotName', async () => {
    const service = new KnowledgeService()

    await service.addItems('kb-1', [
      {
        type: 'note',
        data: { source: 'smuggled', content: 'body', snapshotPath: resolvePath('/captured/Smuggled.md') }
      } as never
    ])

    const row = knowledgeItemCreateActiveMock.mock.calls.find(([, input]) => input.type === 'note')?.[1]
    expect(row).toBeDefined()
    expect(row?.data).not.toHaveProperty('snapshotPath')
    expect(row?.data).not.toHaveProperty('snapshotName')
    expect(row?.data).toEqual(expect.objectContaining({ source: 'smuggled', content: 'body' }))
  })

  it('schedules add, delete, and reindex through the new workflow jobs', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem('note-1'))

    await service.addItems('kb-1', [{ type: 'note', data: { source: 'note-1', content: 'hello' } }])
    await service.deleteItems('kb-1', ['note-1'])
    await service.reindexItems('kb-1', ['note-1'])

    expect(enqueueMock.mock.calls.map((call) => call[0])).toEqual([
      'knowledge.index-documents',
      'knowledge.reindex-subtree'
    ])
    expect(enqueueTxMock.mock.calls.map((call) => call[1])).toEqual(['knowledge.delete-subtree'])
    expect(knowledgeItemSetSubtreeStatusTxMock).toHaveBeenCalledWith(expect.anything(), 'kb-1', ['note-1'], 'deleting')
  })

  it('stores a language-independent missing OCR failure and propagates other scheduling errors', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'local-document' }))
    knowledgeItemGetByIdMock.mockReturnValue(
      createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
    )
    const schedule = () => ingestionOf(service).scheduleItem('kb-1', 'file-1')
    const error = Object.assign(new Error('Missing OCR model'), {
      code: FILE_PROCESSING_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED
    })
    fileProcessingStartTaskMock.mockRejectedValueOnce(error)
    await schedule()
    expect(knowledgeItemUpdateStatusMock).toHaveBeenCalledWith('file-1', 'failed', {
      error: 'local_ocr_model_not_downloaded'
    })

    const other = new Error(error.message)
    fileProcessingStartTaskMock.mockRejectedValueOnce(other)
    await expect(schedule()).rejects.toBe(other)

    const unknown = Object.assign(new Error(error.message), { code: 'unknown' })
    fileProcessingStartTaskMock.mockRejectedValueOnce(unknown)
    await expect(schedule()).rejects.toBe(unknown)
  })

  it("checks a copied document's file-processing result once its task settles, without polling", async () => {
    const service = new KnowledgeService()
    const processingFile = createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(processingFile)
    const done = createDeferred<SettledFileProcessingTask>()
    fileProcessingStartTaskMock.mockResolvedValueOnce(startedTask(done.promise))

    // The copy job hands a file to this step once its bytes are in raw/.
    await ingestionOf(service).scheduleItem('kb-1', 'file-1')

    expect(fileProcessingStartTaskMock).toHaveBeenCalledWith({
      feature: 'document_to_markdown',
      file: { kind: 'path', path: knowledgeDataPath('kb-1', 'raw', 'source.pdf') },
      output: { kind: 'path', path: knowledgeDataPath('kb-1', 'raw', 'source.md') },
      context: { dataId: 'file-1' },
      processorId: 'doc2x'
    })
    await flushMicrotasks()
    expect(enqueueMock).not.toHaveBeenCalled()

    done.resolve(completedTask())
    await flushMicrotasks()

    // A direct add has no parent, so the check job itself scopes the indexing that follows.
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.check-file-processing-result',
      {
        baseId: 'kb-1',
        itemId: 'file-1',
        fileProcessingTaskId: 'fp-task-1',
        processedRelativePath: 'source.md' as PosixRelativeFilePath
      },
      {
        idempotencyKey: 'knowledge:kb-1:file-1:fp-check:fp-task-1',
        queue: 'base.kb-1',
        parentId: undefined
      }
    )
  })

  it("shows a waiting file's processing progress on its item until its task settles", async () => {
    const service = new KnowledgeService()
    ;(service as unknown as { onInit: () => void }).onInit()
    const onDidChangeTask = fileProcessingOnDidChangeTaskMock.mock.calls[0][0] as (task: FileProcessingTask) => void
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(
      createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
    )
    const done = createDeferred<SettledFileProcessingTask>()
    fileProcessingStartTaskMock.mockResolvedValueOnce(startedTask(done.promise))
    await ingestionOf(service).scheduleItem('kb-1', 'file-1')

    onDidChangeTask({ ...queuedTask(), status: 'processing', progress: 42 })
    expect(MockMainCacheServiceUtils.getSharedCacheValue('knowledge.item.file_processing_progress.file-1')).toBe(42)

    done.resolve(completedTask())
    await flushMicrotasks()
    expect(
      MockMainCacheServiceUtils.getSharedCacheValue('knowledge.item.file_processing_progress.file-1')
    ).toBeUndefined()
  })

  it('auto-renames a duplicate uploaded file name instead of rejecting the import', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))
    knowledgeItemCreateActiveMock
      .mockReturnValueOnce(createFileItem('file-1', 'kb-1', resolvePath('/Users/me/a/notes.md'), 'processing'))
      .mockReturnValueOnce(createFileItem('file-2', 'kb-1', resolvePath('/Users/me/b/notes.md'), 'processing'))

    await service.addItems('kb-1', [
      {
        type: 'file',
        data: {
          source: resolvePath('/Users/me/a/notes.md'),
          path: resolvePath('/Users/me/a/notes.md') as AbsoluteFilePath
        }
      },
      {
        type: 'file',
        data: {
          source: resolvePath('/Users/me/b/notes.md'),
          path: resolvePath('/Users/me/b/notes.md') as AbsoluteFilePath
        }
      }
    ])

    // Both imports land; the second's relativePath is deduped (`_N`) rather than refused.
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledTimes(2)
    expect(enqueuedSourceCopies()).toEqual([
      [resolvePath('/Users/me/a/notes.md'), 'notes.md'],
      [resolvePath('/Users/me/b/notes.md'), 'notes_1.md']
    ])
  })

  it('auto-renames a file whose processed-markdown name would collide', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemCreateActiveMock
      .mockReturnValueOnce(createFileItem('file-1', 'kb-1', resolvePath('/Users/me/a/brief.md'), 'processing'))
      .mockReturnValueOnce(createFileItem('file-2', 'kb-1', resolvePath('/Users/me/b/brief.pdf'), 'processing'))

    await service.addItems('kb-1', [
      {
        type: 'file',
        data: {
          source: resolvePath('/Users/me/a/brief.md'),
          path: resolvePath('/Users/me/a/brief.md') as AbsoluteFilePath
        }
      },
      {
        type: 'file',
        data: {
          source: resolvePath('/Users/me/b/brief.pdf'),
          path: resolvePath('/Users/me/b/brief.pdf') as AbsoluteFilePath
        }
      }
    ])

    // brief.md occupies the name brief.pdf's processed artifact would take, so the pdf is
    // bumped to brief_1.pdf (whose brief_1.md sibling is free) even though brief.pdf itself
    // was never taken.
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledTimes(2)
    expect(enqueuedSourceCopies()).toEqual([
      [resolvePath('/Users/me/a/brief.md'), 'brief.md'],
      [resolvePath('/Users/me/b/brief.pdf'), 'brief_1.pdf']
    ])
  })

  it('auto-renames a restored url snapshot whose name collides with an existing url snapshot', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))
    // The base already holds a url whose captured snapshot occupies `example-page.md` under `raw/`.
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
      {
        ...createNoteItem('existing-url', 'kb-1'),
        type: 'url' as const,
        data: {
          source: 'https://example.com/old',
          url: 'https://example.com/old',
          relativePath: 'example-page.md' as PosixRelativeFilePath
        }
      }
    ])

    await ingestionOf(service).addItems(
      'kb-1',
      [
        {
          type: 'url',
          data: {
            source: 'https://example.com/new',
            url: 'https://example.com/new',
            snapshotPath: resolvePath('/captured/example-page.md') as AbsoluteFilePath
          }
        }
      ],
      undefined,
      { copyInline: true }
    )

    // The restored snapshot's name collides with the existing url's reserved path, so it is
    // deduped to `_N` instead of hard-failing the on-disk copy — the bug was that existing url
    // snapshots were never added to the reserved set, so reservation could not see the collision.
    expect(copyFileIntoKnowledgeBaseAtMock).toHaveBeenCalledWith(
      'kb-1',
      resolvePath('/captured/example-page.md'),
      'example-page_1.md'
    )
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledWith(
      'kb-1',
      expect.objectContaining({
        type: 'url',
        data: {
          source: 'https://example.com/new',
          url: 'https://example.com/new',
          relativePath: 'example-page_1.md' as PosixRelativeFilePath
        }
      }),
      { awaitingCopy: false }
    )
  })

  it('cleans up a restored url snapshot when a mid-batch create fails, so the url stays re-restorable', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([])
    // The url restore copies its snapshot to raw/ before the row is created; that create fails.
    knowledgeItemCreateActiveMock.mockImplementationOnce(() => {
      throw new Error('db down')
    })

    await expect(
      ingestionOf(service).addItems(
        'kb-1',
        [
          {
            type: 'url',
            data: {
              source: 'https://example.com/p',
              url: 'https://example.com/p',
              snapshotPath: resolvePath('/captured/example-page.md') as AbsoluteFilePath
            }
          }
        ],
        undefined,
        { copyInline: true }
      )
    ).rejects.toThrow('db down')

    // The copied url snapshot must be in the rollback cleanup list (the W1 fix); before it,
    // only file-type copies were tracked, so the snapshot leaked and a same-titled re-restore
    // later hard-failed on the orphan.
    expect(deleteKnowledgeItemFilesBestEffortMock).toHaveBeenCalledWith(
      'kb-1',
      [
        expect.objectContaining({
          type: 'url',
          data: expect.objectContaining({ relativePath: 'example-page.md' as PosixRelativeFilePath })
        })
      ],
      expect.anything()
    )
  })

  it('auto-renames a file whose name collides with an existing note snapshot', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))
    // The base already holds a note whose captured snapshot occupies `Meeting notes.md` under `raw/`.
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
      {
        ...createNoteItem('existing-note', 'kb-1'),
        type: 'note' as const,
        data: { source: 'Meeting notes', content: 'hello', relativePath: 'Meeting notes.md' as PosixRelativeFilePath }
      }
    ])
    knowledgeItemCreateActiveMock.mockReturnValueOnce(
      createFileItem('file-1', 'kb-1', resolvePath('/Users/me/Meeting notes.md'), 'processing')
    )

    await service.addItems('kb-1', [
      {
        type: 'file',
        data: {
          source: resolvePath('/Users/me/Meeting notes.md'),
          path: resolvePath('/Users/me/Meeting notes.md') as AbsoluteFilePath
        }
      }
    ])

    // The new file's name collides with the existing note's reserved snapshot path, so it is
    // deduped to `_N` instead of hard-failing the on-disk copy — note snapshots must enter the
    // reserved set just like url snapshots (they too live as base files under `raw/`).
    expect(enqueuedSourceCopies()).toEqual([[resolvePath('/Users/me/Meeting notes.md'), 'Meeting notes_1.md']])
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledWith(
      'kb-1',
      expect.objectContaining({
        type: 'file',
        data: {
          source: resolvePath('/Users/me/Meeting notes.md'),
          relativePath: 'Meeting notes_1.md' as PosixRelativeFilePath
        }
      }),
      { awaitingCopy: true }
    )
  })

  describe.each([
    ['zh-CN', '知识库文件已存在：'],
    ['en-US', 'Knowledge file already exists: ']
  ] as const)('processed file conflicts in %s', (language, prefix) => {
    beforeEach(() => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', language)
      knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
      knowledgeItemGetByIdMock.mockReturnValueOnce(
        createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
      )
    })

    it('reports the relative path reserved by another item', async () => {
      knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
        createFileItem('file-2', 'kb-1', resolvePath('/docs/source.md'), 'completed')
      ])

      await expect(ingestionOf(new KnowledgeService()).scheduleItem('kb-1', 'file-1')).rejects.toMatchObject({
        message: prefix + 'source.md'
      })
      expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
    })

    it('reports the full path of an existing file on disk', async () => {
      knowledgeItemGetItemsByBaseIdMock.mockReturnValue([])
      fsLstatMock.mockResolvedValueOnce({})

      await expect(ingestionOf(new KnowledgeService()).scheduleItem('kb-1', 'file-1')).rejects.toMatchObject({
        message: prefix + knowledgeDataPath('kb-1', 'raw', 'source.md')
      })
      expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
    })
  })

  it('throws when a file’s processed-markdown name collides with an existing note snapshot', async () => {
    const service = new KnowledgeService()
    const processingFile = createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(processingFile)
    // An existing note already occupies the `source.md` path the processor would write its output to.
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
      {
        ...createNoteItem('existing-note', 'kb-1'),
        type: 'note' as const,
        data: { source: 'Source', content: 'hello', relativePath: 'source.md' as PosixRelativeFilePath }
      }
    ])

    const ingestionService = (
      service as unknown as {
        ingestionService: {
          scheduleItem(baseId: string, itemId: string, parentJobId?: string | null): Promise<void>
        }
      }
    ).ingestionService

    // The processed-artifact reservation guard must treat the note snapshot as occupied (it lives
    // under `raw/` too), so it refuses the colliding `.md` output instead of overwriting it on disk.
    await expect(ingestionService.scheduleItem('kb-1', 'file-1')).rejects.toThrow(
      'Knowledge file already exists: source.md'
    )
    expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
  })

  it('refuses a processed-markdown name still owned by an item whose delete cleanup is pending', async () => {
    const service = new KnowledgeService()
    const processingFile = createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(processingFile)
    // Its copy never landed, so no file on disk guards source.md, yet its cleanup will still unlink it.
    const deletingFile = createFileItem('file-deleting', 'kb-1', resolvePath('/old/source.md'), 'deleting')
    knowledgeItemGetItemsByBaseIdMock.mockImplementation((_baseId: string, options?: { includeDeleting?: boolean }) =>
      options?.includeDeleting ? [processingFile, deletingFile] : [processingFile]
    )

    await expect(ingestionOf(service).scheduleItem('kb-1', 'file-1')).rejects.toThrow(
      'Knowledge file already exists: source.md'
    )
    expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
  })

  it('auto-renames against a file imported in an earlier addItems call, not just within one call', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))
    // A prior import already stored notes.md; loadReservedKnowledgeFilePaths must surface
    // the existing row's relativePath so a later import of the same name deduplicates
    // against it rather than colliding and failing the whole batch at assertTargetAvailable.
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
      createFileItem('file-existing', 'kb-1', resolvePath('/old/notes.md'))
    ])

    await service.addItems('kb-1', [
      {
        type: 'file',
        data: {
          source: resolvePath('/Users/me/c/notes.md'),
          path: resolvePath('/Users/me/c/notes.md') as AbsoluteFilePath
        }
      }
    ])

    expect(enqueuedSourceCopies()).toEqual([[resolvePath('/Users/me/c/notes.md'), 'notes_1.md']])
  })

  it('does not let a new file claim the name of an item whose delete cleanup is still pending', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))
    // Its copy never landed, so no file on disk guards the name, yet its cleanup will still unlink notes.md.
    const deletingItem = createFileItem('file-deleting', 'kb-1', resolvePath('/old/notes.md'), 'deleting')
    knowledgeItemGetItemsByBaseIdMock.mockImplementation((_baseId: string, options?: { includeDeleting?: boolean }) =>
      options?.includeDeleting ? [deletingItem] : []
    )

    await service.addItems('kb-1', [
      {
        type: 'file',
        data: {
          source: resolvePath('/Users/me/c/notes.md'),
          path: resolvePath('/Users/me/c/notes.md') as AbsoluteFilePath
        }
      }
    ])

    expect(enqueuedSourceCopies()).toEqual([[resolvePath('/Users/me/c/notes.md'), 'notes_1.md']])
  })

  it('auto-renames against the processed-markdown sibling reserved for an earlier-imported document', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    // The stored brief.pdf reserves both brief.pdf and its derived brief.md sibling. A later
    // brief.md import must dedupe against that derived reservation — guarding the sibling
    // derivation in loadReservedKnowledgeFilePaths, not just the stored relativePath.
    knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
      createFileItem('file-existing', 'kb-1', resolvePath('/old/brief.pdf'))
    ])

    await service.addItems('kb-1', [
      {
        type: 'file',
        data: {
          source: resolvePath('/Users/me/c/brief.md'),
          path: resolvePath('/Users/me/c/brief.md') as AbsoluteFilePath
        }
      }
    ])

    expect(enqueuedSourceCopies()).toEqual([[resolvePath('/Users/me/c/brief.md'), 'brief_1.md']])
  })

  it('rejects unsupported uploaded file extensions before copying files', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))

    await expect(
      service.addItems('kb-1', [
        {
          type: 'file',
          data: { source: resolvePath('/Users/me/app.exe'), path: resolvePath('/Users/me/app.exe') as AbsoluteFilePath }
        }
      ])
    ).rejects.toThrow(`Unsupported knowledge file type: ${resolvePath('/Users/me/app.exe')}`)

    expect(knowledgeItemCreateActiveMock).not.toHaveBeenCalled()
    expect(copyFileIntoKnowledgeBaseAtMock).not.toHaveBeenCalled()
    expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
  })

  it('accepts an interactive file add before copying any bytes, then enqueues one copy job per file', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemCreateActiveMock
      .mockReturnValueOnce(createFileItem('file-1', 'kb-1', resolvePath('/docs/a.pdf'), 'processing'))
      .mockReturnValueOnce(createFileItem('file-2', 'kb-1', resolvePath('/docs/b.pdf'), 'processing'))

    await expect(
      service.addItems('kb-1', [
        {
          type: 'file',
          data: { source: resolvePath('/docs/a.pdf'), path: resolvePath('/docs/a.pdf') as AbsoluteFilePath }
        },
        {
          type: 'file',
          data: { source: resolvePath('/docs/b.pdf'), path: resolvePath('/docs/b.pdf') as AbsoluteFilePath }
        }
      ])
    ).resolves.toEqual({ status: 'added' })

    expect(copyFileIntoKnowledgeBaseAtMock).not.toHaveBeenCalled()
    expect(knowledgeItemCreateActiveMock).toHaveBeenCalledTimes(2)
    // The rows wait in `preparing` until their bytes land.
    expect(knowledgeItemCreateActiveMock).toHaveBeenNthCalledWith(
      1,
      'kb-1',
      expect.objectContaining({ type: 'file' }),
      {
        awaitingCopy: true
      }
    )
    // One job per file, so a bad source fails only its own item.
    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.copy-sources',
      { baseId: 'kb-1', itemId: 'file-1', copies: [{ from: resolvePath('/docs/a.pdf'), relativePath: 'a.pdf' }] },
      { idempotencyKey: 'knowledge:kb-1:file-1:copy', queue: 'base.kb-1' }
    )
    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.copy-sources',
      { baseId: 'kb-1', itemId: 'file-2', copies: [{ from: resolvePath('/docs/b.pdf'), relativePath: 'b.pdf' }] },
      { idempotencyKey: 'knowledge:kb-1:file-2:copy', queue: 'base.kb-1' }
    )
    // Nothing that reads the bytes may start before the copy job lands them.
    expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalledWith('knowledge.index-documents', expect.anything(), expect.anything())
  })

  it('drops the stale processed artifact when a reindexed file will not be reprocessed', async () => {
    const service = new KnowledgeService()
    // The base's document processor was removed after this PDF was processed, so nothing will
    // regenerate source.md — indexing it would rebuild search from the pre-refresh document.
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(
      createFileItem(
        'file-1',
        'kb-1',
        resolvePath('/docs/source.pdf'),
        'processing',
        'source.md' as PosixRelativeFilePath
      )
    )

    const ingestionService = (
      service as unknown as {
        ingestionService: {
          scheduleItem(
            baseId: string,
            itemId: string,
            parentJobId?: string | null,
            options?: { forceFileReprocess?: boolean }
          ): Promise<void>
        }
      }
    ).ingestionService
    await ingestionService.scheduleItem('kb-1', 'file-1', 'reindex-job', { forceFileReprocess: true })

    expect(deleteMaterialsMock).toHaveBeenCalledWith(['file-1'])
    expect(knowledgeItemClearIndexedRelativePathMock).toHaveBeenCalledWith('file-1')
    // Nothing reserves source.md once the pin is gone, so its bytes must go too or a later
    // import of that name collides with an orphan.
    expect(deleteKnowledgeItemFilesBestEffortMock).toHaveBeenCalledWith(
      'kb-1',
      [{ type: 'file', data: { relativePath: 'source.md' } }],
      expect.objectContaining({ itemId: 'file-1', staleRelativePath: 'source.md' })
    )
    expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
  })

  it('keeps the processed-artifact pin when the reindexed file is reprocessed onto the same path', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(
      createFileItem(
        'file-1',
        'kb-1',
        resolvePath('/docs/source.pdf'),
        'processing',
        'source.md' as PosixRelativeFilePath
      )
    )

    const ingestionService = (
      service as unknown as {
        ingestionService: {
          scheduleItem(
            baseId: string,
            itemId: string,
            parentJobId?: string | null,
            options?: { forceFileReprocess?: boolean }
          ): Promise<void>
        }
      }
    ).ingestionService
    await ingestionService.scheduleItem('kb-1', 'file-1', 'reindex-job', { forceFileReprocess: true })

    // The processor rewrites source.md in place, so the pin still describes the refreshed file;
    // clearing it here would strand the check handler's availability guard on a live artifact,
    // and its stored vectors must remain available for reuse.
    expect(deleteMaterialsMock).not.toHaveBeenCalled()
    expect(knowledgeItemClearIndexedRelativePathMock).not.toHaveBeenCalled()
    expect(fileProcessingStartTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({
        output: { kind: 'path', path: knowledgeDataPath('kb-1', 'raw', 'source.md') }
      })
    )
  })

  it('checks a reindexed file under the reindex job once its task settles', async () => {
    const service = new KnowledgeService()
    const processingFile = createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(processingFile)

    const ingestionService = (
      service as unknown as {
        ingestionService: {
          scheduleItem(baseId: string, itemId: string, parentJobId?: string | null): Promise<void>
        }
      }
    ).ingestionService
    await ingestionService.scheduleItem('kb-1', 'file-1', 'reindex-job')
    await flushMicrotasks()

    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.check-file-processing-result',
      {
        baseId: 'kb-1',
        itemId: 'file-1',
        fileProcessingTaskId: 'fp-task-1',
        processedRelativePath: 'source.md' as PosixRelativeFilePath
      },
      {
        idempotencyKey: 'knowledge:kb-1:file-1:fp-check:fp-task-1',
        queue: 'base.kb-1',
        parentId: 'reindex-job'
      }
    )
  })

  it('uses the parent job as the direct indexing idempotency scope during reindex', async () => {
    const service = new KnowledgeService()
    const processingFile = createFileItem('file-1', 'kb-1', resolvePath('/docs/source.md'), 'processing')
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(processingFile)

    const ingestionService = (
      service as unknown as {
        ingestionService: {
          scheduleItem(baseId: string, itemId: string, parentJobId?: string | null): Promise<void>
        }
      }
    ).ingestionService
    await ingestionService.scheduleItem('kb-1', 'file-1', 'reindex-job')

    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.index-documents',
      { baseId: 'kb-1', itemId: 'file-1' },
      {
        idempotencyKey: 'knowledge:kb-1:file-1:index:reindex-job',
        queue: 'base.kb-1',
        parentId: 'reindex-job'
      }
    )
  })

  it('schedules direct indexing for a copied file when the extension does not need file processing', async () => {
    const service = new KnowledgeService()
    const processingFile = createFileItem('file-1', 'kb-1', resolvePath('/docs/source.md'), 'processing')
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: 'doc2x' }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(processingFile)

    await ingestionOf(service).scheduleItem('kb-1', 'file-1')

    expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.index-documents',
      { baseId: 'kb-1', itemId: 'file-1' },
      {
        idempotencyKey: 'knowledge:kb-1:file-1:index',
        queue: 'base.kb-1',
        parentId: undefined
      }
    )
  })

  it('schedules direct indexing for a copied document when the base has no file processor', async () => {
    const service = new KnowledgeService()
    const processingFile = createFileItem('file-1', 'kb-1', resolvePath('/docs/source.pdf'), 'processing')
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ fileProcessorId: null }))
    knowledgeItemGetByIdMock.mockReturnValueOnce(processingFile)

    await ingestionOf(service).scheduleItem('kb-1', 'file-1')

    expect(fileProcessingStartTaskMock).not.toHaveBeenCalled()
    expect(enqueueMock).toHaveBeenCalledWith(
      'knowledge.index-documents',
      { baseId: 'kb-1', itemId: 'file-1' },
      {
        idempotencyKey: 'knowledge:kb-1:file-1:index',
        queue: 'base.kb-1',
        parentId: undefined
      }
    )
  })

  it('marks accepted addItems rows failed when job scheduling fails', async () => {
    const service = new KnowledgeService()
    enqueueMock
      .mockReturnValueOnce({ id: 'job-1', snapshot: {}, finished: Promise.resolve({}) })
      .mockImplementationOnce(() => {
        throw new Error('enqueue failed')
      })

    await expect(
      service.addItems('kb-1', [
        { type: 'note', data: { source: 'note-1', content: 'hello 1' } },
        { type: 'note', data: { source: 'note-2', content: 'hello 2' } }
      ])
    ).rejects.toThrow('enqueue failed')

    expect(knowledgeItemSetSubtreeStatusMock).toHaveBeenCalledWith('kb-1', ['note-2'], 'failed', {
      error: 'Failed to schedule knowledge item job: enqueue failed'
    })
    expect(knowledgeItemSetSubtreeStatusMock).not.toHaveBeenCalledWith('kb-1', ['note-1'], 'failed', expect.anything())
  })

  it('rolls back already-created addItems rows when a later create fails mid-batch', async () => {
    const service = new KnowledgeService()
    knowledgeItemCreateActiveMock
      .mockReturnValueOnce(createNoteItem('note-1', 'kb-1', null, 'processing'))
      .mockImplementationOnce(() => {
        throw new Error('create failed')
      })

    await expect(
      service.addItems('kb-1', [
        { type: 'note', data: { source: 'note-1', content: 'hello 1' } },
        { type: 'note', data: { source: 'note-2', content: 'hello 2' } }
      ])
    ).rejects.toThrow('create failed')

    // note-2's row was never created, so there is nothing to roll back for it.
    expect(knowledgeItemDeleteMock).toHaveBeenCalledWith('note-1')
    expect(knowledgeItemDeleteMock).not.toHaveBeenCalledWith('note-2')
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('runs best-effort copied-file cleanup and preserves the original addItems error when copying inline', async () => {
    const service = new KnowledgeService()
    knowledgeItemCreateActiveMock.mockImplementationOnce(() => {
      throw new Error('create failed')
    })

    await expect(
      ingestionOf(service).addItems(
        'kb-1',
        [
          {
            type: 'file',
            data: { source: resolvePath('/docs/x.pdf'), path: resolvePath('/docs/x.pdf') as AbsoluteFilePath }
          }
        ],
        undefined,
        { copyInline: true }
      )
    ).rejects.toThrow('create failed')

    // Copied-file cleanup is delegated to the best-effort variant, which swallows its
    // own failures (see pathStorage test), so it cannot mask the create error.
    expect(deleteKnowledgeItemFilesBestEffortMock).toHaveBeenCalledTimes(1)
  })

  it('rejects replace when a source file is unverifiable without cancelling jobs or purging existing items', async () => {
    const service = new KnowledgeService()
    const sourcePath = resolvePath('/docs/guide.md') as AbsoluteFilePath
    const existing = createFileItem('file-existing', 'kb-1', sourcePath, 'completed')
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValue([existing])
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([existing])
    probeKnowledgeSourcePathMock.mockResolvedValueOnce('unverifiable')

    await expect(
      service.addItems('kb-1', [{ type: 'file', data: { source: sourcePath, path: sourcePath } }], 'replace')
    ).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      message: expect.stringContaining('Could not verify the selected replacement source')
    })

    expect(listMock).not.toHaveBeenCalled()
    expect(cancelMock).not.toHaveBeenCalled()
    expect(deleteMaterialsMock).not.toHaveBeenCalled()
    expect(deleteKnowledgeItemFilesBestEffortMock).not.toHaveBeenCalled()
    expect(knowledgeItemCreateActiveMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('keeps existing items intact if a replacement source disappears while active jobs are cancelling', async () => {
    const service = new KnowledgeService()
    const sourcePath = resolvePath('/docs/guide.md') as AbsoluteFilePath
    const existing = createFileItem('file-existing', 'kb-1', sourcePath, 'processing')
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValue([existing])
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([existing])
    listMock.mockResolvedValueOnce([
      { id: 'job-running', type: 'knowledge.index-documents', input: { baseId: 'kb-1', itemId: existing.id } }
    ])
    cancelMock.mockResolvedValueOnce({ outcome: 'cancelled' })
    // Readable on admission, gone by the time the base lock is acquired after cancellation.
    probeKnowledgeSourcePathMock.mockResolvedValueOnce('readable').mockResolvedValueOnce('missing')

    await expect(
      service.addItems('kb-1', [{ type: 'file', data: { source: sourcePath, path: sourcePath } }], 'replace')
    ).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      message: expect.stringContaining('selected source file or folder no longer exists')
    })

    expect(cancelMock).toHaveBeenCalledWith('job-running', 'knowledge-add-replace')
    expect(deleteMaterialsMock).not.toHaveBeenCalled()
    expect(deleteKnowledgeItemFilesBestEffortMock).not.toHaveBeenCalledWith(
      'kb-1',
      expect.arrayContaining([existing]),
      expect.anything()
    )
    expect(knowledgeItemCreateActiveMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('rejects replace before purging when another item in the batch has an unsupported extension', async () => {
    const service = new KnowledgeService()
    const validPath = resolvePath('/docs/guide.md') as AbsoluteFilePath
    const invalidPath = resolvePath('/docs/installer.exe') as AbsoluteFilePath
    const existing = createFileItem('file-existing', 'kb-1', validPath, 'completed')
    knowledgeItemGetRootItemsByBaseIdMock.mockReturnValue([existing])
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([existing])

    await expect(
      service.addItems(
        'kb-1',
        [
          { type: 'file', data: { source: validPath, path: validPath } },
          { type: 'file', data: { source: invalidPath, path: invalidPath } }
        ],
        'replace'
      )
    ).rejects.toThrow('Unsupported knowledge file type')

    expect(listMock).not.toHaveBeenCalled()
    expect(deleteMaterialsMock).not.toHaveBeenCalled()
    expect(deleteKnowledgeItemFilesBestEffortMock).not.toHaveBeenCalled()
    expect(knowledgeItemCreateActiveMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('runs delete marking and enqueue inside one transaction', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem('note-1'))
    enqueueTxMock.mockImplementationOnce(() => {
      throw new Error('enqueue failed')
    })

    await expect(service.deleteItems('kb-1', ['note-1'])).rejects.toThrow('enqueue failed')

    expect(knowledgeItemSetSubtreeStatusTxMock).toHaveBeenCalledWith(expect.anything(), 'kb-1', ['note-1'], 'deleting')
    expect(enqueueTxMock).toHaveBeenCalledTimes(1)
  })

  it('collapses nested delete and reindex inputs to top-level roots', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetOutermostSelectedItemIdsMock.mockReturnValue(['dir-1'])
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([createDirectoryItem('dir-1', null, 'completed')])

    await service.deleteItems('kb-1', ['dir-1', 'note-1'])
    await service.reindexItems('kb-1', ['dir-1', 'note-1'])

    expect(knowledgeItemGetOutermostSelectedItemIdsMock).toHaveBeenNthCalledWith(1, 'kb-1', ['dir-1', 'note-1'])
    expect(knowledgeItemGetOutermostSelectedItemIdsMock).toHaveBeenNthCalledWith(2, 'kb-1', ['dir-1', 'note-1'])

    expect(enqueueTxMock).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      'knowledge.delete-subtree',
      { baseId: 'kb-1', rootItemIds: ['dir-1'] },
      expect.any(Object)
    )
    expect(enqueueMock).toHaveBeenNthCalledWith(
      1,
      'knowledge.reindex-subtree',
      { baseId: 'kb-1', rootItemIds: ['dir-1'] },
      expect.any(Object)
    )
  })

  it('reindexes each selected root in its own job, so deleting one root cannot interrupt the others', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetOutermostSelectedItemIdsMock.mockReturnValue(['note-1', 'note-2'])
    knowledgeItemGetSubtreeItemsMock.mockReturnValue([
      createNoteItem('note-1', 'kb-1', null, 'completed'),
      createNoteItem('note-2', 'kb-1', null, 'completed')
    ])

    await service.reindexItems('kb-1', ['note-1', 'note-2'])

    // Delete cleanup cancels every job whose rootItemIds touch the deleted subtree.
    const reindexJobs = enqueueMock.mock.calls.filter((call) => call[0] === 'knowledge.reindex-subtree')
    expect(reindexJobs.map((call) => call[1])).toEqual([
      { baseId: 'kb-1', rootItemIds: ['note-1'] },
      { baseId: 'kb-1', rootItemIds: ['note-2'] }
    ])
    expect(new Set(reindexJobs.map((call) => call[2].idempotencyKey)).size).toBe(2)
  })

  it('rejects reindex when any selected subtree item is not completed or failed', async () => {
    const service = new KnowledgeService()
    const root = createDirectoryItem('dir-1', null, 'completed')
    const processingChild = createNoteItem('note-1', 'kb-1', 'dir-1', 'processing')
    knowledgeItemGetByIdMock.mockReturnValue(root)
    knowledgeItemGetSubtreeItemsMock.mockImplementation(
      (_baseId: string, _rootIds: string[], options: { includeRoots?: boolean } = {}) =>
        options.includeRoots ? [root, processingChild] : [processingChild]
    )

    await expect(service.reindexItems('kb-1', ['dir-1'])).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Cannot reindex knowledge item until the entire subtree is completed or failed'
    })

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(knowledgeItemSetSubtreeStatusMock).not.toHaveBeenCalled()
  })

  it('rejects reindex of a directory whose source folder no longer exists, without deleting its vectors', async () => {
    const service = new KnowledgeService()
    // A v1-migrated folder: completed, but its original folder path is gone (untrustworthy v1 path)
    // and its child carries a virtual relativePath with no raw/ file behind it.
    const root = createDirectoryItem('dir-1', null, 'completed')
    const migratedChild: KnowledgeItemOf<'file'> = {
      ...createFileItem('file-1', 'kb-1', resolvePath('/legacy/abs/x.md'), 'completed'),
      groupId: 'dir-1',
      data: { source: resolvePath('/legacy/abs/x.md'), relativePath: 'file-1' as PosixRelativeFilePath }
    }
    probeKnowledgeSourcePathMock.mockResolvedValue('missing')
    knowledgeItemGetByIdMock.mockReturnValue(root)
    knowledgeItemGetSubtreeItemsMock.mockImplementation(
      (_baseId: string, _rootIds: string[], options: { includeRoots?: boolean } = {}) =>
        options.includeRoots ? [root, migratedChild] : [migratedChild]
    )

    await expect(service.reindexItems('kb-1', ['dir-1'])).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      message:
        'Cannot reindex a knowledge item whose source file or folder no longer exists; delete it and add it again to rebuild'
    })

    // The reindex-subtree job — which deletes vectors before re-reading — is never enqueued,
    // so the migrated vectors survive.
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(knowledgeItemSetSubtreeStatusMock).not.toHaveBeenCalled()
  })

  it('rejects reindex with a retry hint when a directory source cannot be verified (transient error)', async () => {
    const service = new KnowledgeService()
    const root = createDirectoryItem('dir-1', null, 'completed')
    // A transient/permission error (not ENOENT): the folder may still exist, so the user must be
    // told to retry — never to delete and re-add a source that is probably still there.
    probeKnowledgeSourcePathMock.mockResolvedValue('unverifiable')
    knowledgeItemGetByIdMock.mockReturnValue(root)
    knowledgeItemGetSubtreeItemsMock.mockImplementation(
      (_baseId: string, _rootIds: string[], options: { includeRoots?: boolean } = {}) =>
        options.includeRoots ? [root] : []
    )

    await expect(service.reindexItems('kb-1', ['dir-1'])).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Could not verify the knowledge item source (it may be temporarily unavailable); please try again'
    })

    // No destructive action: the existing vectors are kept and nothing is enqueued.
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(knowledgeItemSetSubtreeStatusMock).not.toHaveBeenCalled()
  })

  it('rejects reindex of a file whose original file no longer exists on disk', async () => {
    const service = new KnowledgeService()
    // Reindex re-copies the user's original over this base's copy, so the original is what must
    // still be there — a readable copy is not enough to re-acquire from.
    const root = createFileItem('file-1', 'kb-1', resolvePath('/docs/gone.pdf'), 'completed')
    probeKnowledgeSourcePathMock.mockResolvedValue('missing')
    probeKnowledgeFileMock.mockResolvedValue('readable')
    knowledgeItemGetByIdMock.mockReturnValue(root)
    knowledgeItemGetSubtreeItemsMock.mockImplementation(
      (_baseId: string, _rootIds: string[], options: { includeRoots?: boolean } = {}) =>
        options.includeRoots ? [root] : []
    )

    await expect(service.reindexItems('kb-1', ['file-1'])).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      message:
        'Cannot reindex a knowledge item whose source file or folder no longer exists; delete it and add it again to rebuild'
    })

    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('rejects a whole reindex batch when one root subtree is still active', async () => {
    const service = new KnowledgeService()
    const completedRoot = createNoteItem('note-1', 'kb-1', null, 'completed')
    const failedRoot = createNoteItem('note-2', 'kb-1', null, 'failed')
    const activeRoot = createNoteItem('note-3', 'kb-1', null, 'embedding')
    knowledgeItemGetByIdMock.mockImplementation((id: string) => {
      return { 'note-1': completedRoot, 'note-2': failedRoot, 'note-3': activeRoot }[id] ?? completedRoot
    })
    knowledgeItemGetSubtreeItemsMock.mockImplementation(
      (_baseId: string, rootIds: string[], options: { includeRoots?: boolean } = {}) => {
        if (!options.includeRoots) {
          return []
        }

        return rootIds.map((id) => ({ 'note-1': completedRoot, 'note-2': failedRoot, 'note-3': activeRoot })[id])
      }
    )

    await expect(service.reindexItems('kb-1', ['note-1', 'note-2', 'note-3'])).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR
    })

    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('rejects runtime operations on failed bases before scheduling work', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(
      createBase({ status: 'failed', error: KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL })
    )

    try {
      await service.addItems('kb-1', [{ type: 'note', data: { source: 'x', content: 'x' } }])
      throw new Error('Expected addItems to fail')
    } catch (error) {
      expectFailedBaseGuard(error, 'addItems')
    }

    try {
      await service.reindexItems('kb-1', ['note-1'])
      throw new Error('Expected reindexItems to fail')
    } catch (error) {
      expectFailedBaseGuard(error, 'reindexItems')
    }
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('previews a file that is still being copied in from its original', () => {
    const service = new KnowledgeService()
    const original = path.resolve('/external/report.pdf')
    knowledgeItemGetByIdMock.mockReturnValue(createFileItem('file-1', 'kb-1', original, 'preparing'))

    expect(service.getFilePath('file-1')).toBe(original)
  })

  it('resolves a file preview to the knowledge-managed source copy', () => {
    const service = new KnowledgeService()
    const item = createFileItem('file-1', 'kb-1', resolvePath('/external/report.pdf'), 'completed')
    knowledgeItemGetByIdMock.mockReturnValue({
      ...item,
      data: {
        ...item.data,
        relativePath: 'stored-report.pdf' as PosixRelativeFilePath,
        indexedRelativePath: 'stored-report.md' as PosixRelativeFilePath
      }
    })

    expect(service.getFilePath('file-1')).toBe(knowledgeDataPath('kb-1', 'raw', 'stored-report.pdf'))
  })

  it('resolves a URL preview to the captured knowledge snapshot', () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValue({
      id: 'url-1',
      baseId: 'kb-1',
      groupId: null,
      type: 'url',
      data: {
        source: 'https://example.com/product-docs',
        url: 'https://example.com/product-docs',
        relativePath: 'Product Docs.md' as PosixRelativeFilePath
      },
      status: 'completed',
      error: null,
      createdAt: '2026-04-08T00:00:00.000Z',
      updatedAt: '2026-04-08T00:00:00.000Z'
    })

    expect(service.getFilePath('url-1')).toBe(knowledgeDataPath('kb-1', 'raw', 'Product Docs.md'))
  })

  it('rejects URL preview path resolution before a snapshot is captured', () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValue({
      id: 'url-1',
      baseId: 'kb-1',
      groupId: null,
      type: 'url',
      data: {
        source: 'https://example.com/product-docs',
        url: 'https://example.com/product-docs'
      },
      status: 'processing',
      error: null,
      createdAt: '2026-04-08T00:00:00.000Z',
      updatedAt: '2026-04-08T00:00:00.000Z'
    })

    expect(() => service.getFilePath('url-1')).toThrow("Knowledge URL item 'url-1' has no captured snapshot to preview")
  })

  it('rejects preview path resolution for unsupported item types', () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem('note-1', 'kb-1', null, 'completed'))

    expect(() => service.getFilePath('note-1')).toThrow(
      "Knowledge item 'note-1' must be a file or URL to preview its source"
    )
  })

  it('rejects preview path resolution for expanded directories with a relative path', () => {
    const service = new KnowledgeService()
    const directory = createDirectoryItem('directory-1', null, 'completed')
    knowledgeItemGetByIdMock.mockReturnValue({
      ...directory,
      data: { ...directory.data, relativePath: 'stored-directory' as PosixRelativeFilePath }
    })

    expect(() => service.getFilePath('directory-1')).toThrow(
      "Knowledge item 'directory-1' must be a file or URL to preview its source"
    )
  })

  it('searches embedding-backed bases with hybrid retrieval and keeps ranking scores', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase())
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, 'kb-1', null, 'completed'))
    storeSearchMock.mockResolvedValueOnce([
      { unitId: 'chunk-1', materialId: NOTE_ITEM_ID, unitIndex: 0, text: 'hello world', score: 0.8 },
      { unitId: 'chunk-2', materialId: NOTE_ITEM_ID, unitIndex: 1, text: 'low score', score: 0.2 }
    ])

    await expect(service.search('kb-1', 'hello')).resolves.toEqual([
      expect.objectContaining({ chunkId: 'chunk-1', itemId: NOTE_ITEM_ID, rank: 1, score: 0.8 }),
      expect.objectContaining({ chunkId: 'chunk-2', itemId: NOTE_ITEM_ID, rank: 2, score: 0.2 })
    ])
    expect(aiEmbedManyMock).toHaveBeenCalledWith({
      uniqueModelId: 'provider::embed',
      values: ['hello'],
      requestOptions: undefined
    })
    expect(storeSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'hybrid', queryEmbedding: [0.1, 0.2, 0.3] })
    )
  })

  it('enriches each hit with its Concept ID (relative path) and display title for deep-read follow-up', async () => {
    const service = new KnowledgeService()
    const FILE_ITEM_ID = 'file-item-1'
    knowledgeBaseGetByIdMock.mockReturnValue(createBase())
    knowledgeItemGetByIdMock.mockReturnValue(
      createFileItem(FILE_ITEM_ID, 'kb-1', resolvePath('/docs/report.pdf'), 'completed')
    )
    storeSearchMock.mockResolvedValueOnce([
      { unitId: 'chunk-1', materialId: FILE_ITEM_ID, unitIndex: 0, text: 'body', score: 0.9 }
    ])

    const [hit] = await service.search('kb-1', 'hello')

    expect(hit).toMatchObject({ conceptId: 'report.pdf', title: 'report.pdf' })
  })

  it('bm25 mode skips the embedding round-trip and dispatches a lexical-only store search', async () => {
    const service = new KnowledgeService()
    // A base without an embedding model always searches in bm25 mode.
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ embeddingModelId: null, dimensions: null }))
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, 'kb-1', null, 'completed'))
    storeSearchMock.mockResolvedValueOnce([
      { unitId: 'c1', materialId: NOTE_ITEM_ID, unitIndex: 0, text: 'hit', score: 3.2 },
      { unitId: 'c2', materialId: NOTE_ITEM_ID, unitIndex: 1, text: 'low', score: 0.1 }
    ])

    const results = await service.search('kb-1', 'hello')

    // No paid embedding call, and the store is told not to expect a query vector.
    expect(aiEmbedManyMock).not.toHaveBeenCalled()
    expect(storeSearchMock).toHaveBeenCalledWith(expect.objectContaining({ mode: 'bm25', queryEmbedding: undefined }))
    expect(results.map((result) => result.chunkId)).toEqual(['c1', 'c2'])
  })

  it('hybrid mode embeds the query and forwards it to the store', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase())
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, 'kb-1', null, 'completed'))
    storeSearchMock.mockResolvedValueOnce([
      { unitId: 'c1', materialId: NOTE_ITEM_ID, unitIndex: 0, text: 'fused hit', score: 0.02 }
    ])

    const results = await service.search('kb-1', 'hello')

    // The query embedding is computed and forwarded (a reversed bm25/non-bm25 branch
    // would forward an undefined embedding and the store would reject hybrid).
    expect(aiEmbedManyMock).toHaveBeenCalledWith({
      uniqueModelId: 'provider::embed',
      values: ['hello'],
      requestOptions: undefined
    })
    expect(storeSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'hybrid', queryEmbedding: [0.1, 0.2, 0.3] })
    )
    expect(results.map((result) => result.chunkId)).toEqual(['c1'])
  })

  it('trims visible search results down to the configured documentCount after over-fetching', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ documentCount: 2 }))
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, 'kb-1', null, 'completed'))
    storeSearchMock.mockResolvedValueOnce([
      { unitId: 'c1', materialId: NOTE_ITEM_ID, unitIndex: 0, text: 'a', score: 0.9 },
      { unitId: 'c2', materialId: NOTE_ITEM_ID, unitIndex: 1, text: 'b', score: 0.8 },
      { unitId: 'c3', materialId: NOTE_ITEM_ID, unitIndex: 2, text: 'c', score: 0.7 }
    ])

    const results = await service.search('kb-1', 'hello')

    expect(results.map((result) => result.chunkId)).toEqual(['c1', 'c2'])
  })

  it('returns up to 10 visible results by default and honors an explicit count of 6', async () => {
    const service = new KnowledgeService()
    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ documentCount: undefined }))
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, 'kb-1', null, 'completed'))
    storeSearchMock.mockResolvedValue(
      Array.from({ length: 12 }, (_, index) => ({
        unitId: `c${index + 1}`,
        materialId: NOTE_ITEM_ID,
        unitIndex: index,
        text: `hit ${index + 1}`,
        score: 1 / (index + 1)
      }))
    )

    await expect(service.search('kb-1', 'hello')).resolves.toHaveLength(10)

    knowledgeBaseGetByIdMock.mockReturnValue(createBase({ documentCount: 6 }))
    await expect(service.search('kb-1', 'hello')).resolves.toHaveLength(6)
  })

  describe('hasAnyBase', () => {
    it('reports true when the base count is non-zero and false when it is zero, via a single-row count', async () => {
      const service = new KnowledgeService()

      knowledgeBaseListMock.mockReturnValueOnce({ items: [], total: 3 })
      expect(service.hasAnyBase()).toBe(true)

      knowledgeBaseListMock.mockReturnValueOnce({ items: [], total: 0 })
      expect(service.hasAnyBase()).toBe(false)

      // Cheap existence check: asks for a single row, never the full list.
    })
  })

  describe('listBasesForDiscovery', () => {
    it('returns one restricted cursor page', () => {
      const firstBase = createBase({ id: 'kb-1', name: 'First' })
      const page = { items: [firstBase], total: 21, nextCursor: 'cursor-2' }
      knowledgeBaseListForDiscoveryMock.mockReturnValue(page)

      const service = new KnowledgeService()

      expect(
        service.listBasesForDiscovery({
          limit: 20,
          cursor: 'cursor-1',
          query: 'notes',
          groupId: 'group-1',
          scope: { kind: 'restricted', baseIds: ['kb-1', 'kb-2'] }
        })
      ).toEqual(page)
      expect(knowledgeBaseListForDiscoveryMock).toHaveBeenCalledWith({
        limit: 20,
        cursor: 'cursor-1',
        query: 'notes',
        groupId: 'group-1',
        restrictedIds: ['kb-1', 'kb-2']
      })
    })

    it('passes unrestricted discovery without an id filter', () => {
      const page = { items: [createBase()], total: 1 }
      knowledgeBaseListForDiscoveryMock.mockReturnValue(page)

      const service = new KnowledgeService()

      expect(service.listBasesForDiscovery({ limit: 20, scope: { kind: 'unrestricted' } })).toEqual(page)
      expect(knowledgeBaseListForDiscoveryMock).toHaveBeenCalledWith({ limit: 20 })
    })
  })

  describe('readConcept', () => {
    const CONCEPT_ID = 'docs/intro.md'

    function arrangeReadable(text: string, itemBaseId = 'kb-1') {
      getMaterialByRelativePathMock.mockResolvedValue({
        materialId: NOTE_ITEM_ID,
        relativePath: CONCEPT_ID
      })
      knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, itemBaseId, null, 'completed'))
      readMaterialContentMock.mockResolvedValue(text)
    }

    it('reads a whole document by its Concept ID, resolving via the store and re-validating the item', async () => {
      const service = new KnowledgeService()
      arrangeReadable('hello world')

      const result = await service.readConcept('kb-1', CONCEPT_ID)

      expect(getMaterialByRelativePathMock).toHaveBeenCalledWith(CONCEPT_ID)
      expect(readMaterialContentMock).toHaveBeenCalledWith(NOTE_ITEM_ID)
      expect(result).toMatchObject({
        conceptId: CONCEPT_ID,
        itemType: 'note',
        totalChars: 11,
        charStart: 0,
        charEnd: 11,
        content: 'hello world',
        truncated: false
      })
    })

    it('returns the requested [charStart, charEnd) slice without marking it truncated', async () => {
      const service = new KnowledgeService()
      arrangeReadable('hello world')

      const result = await service.readConcept('kb-1', CONCEPT_ID, { charStart: 6, charEnd: 11 })

      expect(result).toMatchObject({ charStart: 6, charEnd: 11, content: 'world', truncated: false })
    })

    it('caps an oversized read and flags it truncated so the caller can page on', async () => {
      const service = new KnowledgeService()
      arrangeReadable('x'.repeat(25_000))

      const result = await service.readConcept('kb-1', CONCEPT_ID)

      expect(result.totalChars).toBe(25_000)
      expect(result.charStart).toBe(0)
      expect(result.charEnd).toBe(20_000)
      expect(result.content).toHaveLength(20_000)
      expect(result.truncated).toBe(true)
    })

    it('pages on from the previous charEnd to read the remaining tail, no longer truncated', async () => {
      const service = new KnowledgeService()
      arrangeReadable('x'.repeat(25_000))

      // Continue from where the capped first slice (charEnd 20_000, above) stopped.
      const tail = await service.readConcept('kb-1', CONCEPT_ID, { charStart: 20_000 })

      expect(tail.charStart).toBe(20_000)
      expect(tail.charEnd).toBe(25_000)
      expect(tail.content).toHaveLength(5_000)
      expect(tail.truncated).toBe(false)
    })

    it('does not flag a read that exactly fills the cap as truncated', async () => {
      const service = new KnowledgeService()
      arrangeReadable('x'.repeat(20_000))

      const result = await service.readConcept('kb-1', CONCEPT_ID)

      expect(result.charEnd).toBe(20_000)
      expect(result.content).toHaveLength(20_000)
      expect(result.truncated).toBe(false)
    })

    it('throws NOT_FOUND when the Concept ID resolves to nothing', async () => {
      const service = new KnowledgeService()
      getMaterialByRelativePathMock.mockResolvedValue(null)

      await expect(service.readConcept('kb-1', 'docs/missing.md')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
      expect(readMaterialContentMock).not.toHaveBeenCalled()
    })

    it('throws NOT_FOUND when the resolved material belongs to another base (identity re-check)', async () => {
      const service = new KnowledgeService()
      arrangeReadable('hello world', 'other-base')

      await expect(service.readConcept('kb-1', CONCEPT_ID)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
      expect(readMaterialContentMock).not.toHaveBeenCalled()
    })

    it('throws a distinct "Knowledge concept content" NOT_FOUND when the material has no current content', async () => {
      const service = new KnowledgeService()
      arrangeReadable('placeholder')
      readMaterialContentMock.mockResolvedValue(null)

      // The resource MUST be the content-missing discriminator (not the generic 'Knowledge concept'),
      // so the tool layer steers "retry / re-indexing" rather than "verify the conceptId". This pins the
      // service end of the three-literal coupling that conceptLookupError matches on.
      await expect(service.readConcept('kb-1', CONCEPT_ID)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
        details: { resource: 'Knowledge concept content' }
      })
    })
  })

  describe('grepConcept', () => {
    const CONCEPT_ID = 'docs/intro.md'

    function arrangeReadable(text: string) {
      getMaterialByRelativePathMock.mockResolvedValue({
        materialId: NOTE_ITEM_ID,
        relativePath: CONCEPT_ID
      })
      knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, 'kb-1', null, 'completed'))
      readMaterialContentMock.mockResolvedValue(text)
    }

    describe.skipIf(!hasBundledRipgrep)('with the bundled ripgrep', () => {
      it('returns each match with a 1-based line number, offsets, and a snippet', async () => {
        const service = new KnowledgeService()
        arrangeReadable('line one\nline two match\nline three match')

        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'match' })

        expect(result.totalMatches).toBe(2)
        expect(result.matches.map((m) => m.line)).toEqual([2, 3])
        expect(result.matches[0].snippet).toContain('match')
        expect(
          'line one\nline two match\nline three match'.slice(result.matches[0].charStart, result.matches[0].charEnd)
        ).toBe('match')
      })

      it('reports UTF-16 offsets after multi-byte and astral characters', async () => {
        const service = new KnowledgeService()
        const text = '前言 😀\n中文 cherry studio 😀 studio'
        arrangeReadable(text)

        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'studio' })

        expect(result.matches.map((m) => text.slice(m.charStart, m.charEnd))).toEqual(['studio', 'studio'])
      })

      it('keeps first-line offsets aligned when the text starts with a byte-order mark', async () => {
        const service = new KnowledgeService()
        const text = '﻿studio'
        arrangeReadable(text)

        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'studio' })

        expect(text.slice(result.matches[0].charStart, result.matches[0].charEnd)).toBe('studio')
      })

      it('is case-insensitive by default and case-sensitive when asked', async () => {
        const service = new KnowledgeService()
        arrangeReadable('Foo foo FOO')

        expect((await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'foo' })).totalMatches).toBe(3)
        expect(
          (await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'foo', ignoreCase: false })).totalMatches
        ).toBe(1)
      })

      it('reports the same 1-based line for several matches on one line, with strictly ascending offsets', async () => {
        const service = new KnowledgeService()
        arrangeReadable('intro\nFoo foo FOO')

        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'foo' })

        expect(result.matches.map((m) => m.line)).toEqual([2, 2, 2])
        const starts = result.matches.map((m) => m.charStart)
        expect(starts).toEqual([...starts].sort((a, b) => a - b))
        expect(new Set(starts).size).toBe(starts.length)
      })

      it('caps returned matches at maxMatches while still reporting the full totalMatches', async () => {
        const service = new KnowledgeService()
        arrangeReadable('a a a\na\na')

        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'a', maxMatches: 2 })

        expect(result.totalMatches).toBe(5)
        expect(result.matches).toHaveLength(2)
      })

      it('binds anchors to both CRLF and LF lines without shifting document offsets', async () => {
        const service = new KnowledgeService()
        const text = 'alpha\r\nbeta\r\nbeta\ngamma'
        arrangeReadable(text)

        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: '^beta$' })

        expect(result.totalMatches).toBe(2)
        expect(result.matches.map((match) => match.line)).toEqual([2, 3])
        expect(result.matches.map((match) => text.slice(match.charStart, match.charEnd))).toEqual(['beta', 'beta'])
      })

      it('drops matches past the per-line length cap', async () => {
        const service = new KnowledgeService()
        arrangeReadable('x'.repeat(2100) + 'NEEDLE')

        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'NEEDLE' })

        expect(result.totalMatches).toBe(0)
      })

      it('finishes a catastrophic-backtracking pattern quickly instead of blocking', async () => {
        const service = new KnowledgeService()
        arrangeReadable('a'.repeat(29) + '!')

        const startedAt = Date.now()
        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: '^(\\w+\\s?)*$' })

        expect(result.totalMatches).toBe(0)
        expect(Date.now() - startedAt).toBeLessThan(2000)
      })

      it('still supports look-around and backreferences', async () => {
        const service = new KnowledgeService()
        arrangeReadable('cherry studio, studious, abab')

        expect((await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'stud(?=io\\b)' })).totalMatches).toBe(1)
        expect((await service.grepConcept('kb-1', CONCEPT_ID, { pattern: '(ab)\\1' })).totalMatches).toBe(1)
      })

      it('rejects a backtracking pattern that exhausts the PCRE2 match limit with a validation error', async () => {
        const service = new KnowledgeService()
        arrangeReadable('a'.repeat(40) + '!')

        await expect(service.grepConcept('kb-1', CONCEPT_ID, { pattern: '(?=a)^(\\w+\\s?)*$' })).rejects.toMatchObject({
          code: ErrorCode.VALIDATION_ERROR
        })
      })

      it('throws a validation error for an invalid regular expression', async () => {
        const service = new KnowledgeService()
        arrangeReadable('whatever')

        await expect(service.grepConcept('kb-1', CONCEPT_ID, { pattern: '(' })).rejects.toMatchObject({
          code: ErrorCode.VALIDATION_ERROR
        })
      })
    })

    describe('ripgrep process failures', () => {
      afterEach(() => {
        vi.restoreAllMocks()
      })

      it('rejects a timed-out pattern with a validation error instead of reporting no matches', async () => {
        const service = new KnowledgeService()
        arrangeReadable('whatever')
        vi.spyOn(ripgrepModule, 'runRipgrep').mockResolvedValue({ ok: true, stdout: '', stderr: '', exitCode: null })

        await expect(service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'x' })).rejects.toMatchObject({
          code: ErrorCode.VALIDATION_ERROR
        })
      })

      it('fails when ripgrep cannot start instead of reporting no matches', async () => {
        const service = new KnowledgeService()
        arrangeReadable('whatever')
        vi.spyOn(ripgrepModule, 'runRipgrep').mockResolvedValue({ ok: false, stdout: '', stderr: '', exitCode: null })

        await expect(service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'x' })).rejects.toThrow(/ripgrep/)
      })

      it('converts ripgrep byte offsets to UTF-16 offsets', async () => {
        const service = new KnowledgeService()
        const text = '前言\n中文 😀 studio'
        arrangeReadable(text)
        // Recorded from `rg --json -e studio -` over the same input.
        const matchRecord = JSON.stringify({
          type: 'match',
          data: {
            line_number: 2,
            lines: { text: '中文 😀 studio' },
            submatches: [{ match: { text: 'studio' }, start: 12 }]
          }
        })
        vi.spyOn(ripgrepModule, 'runRipgrep')
          .mockResolvedValueOnce({ ok: true, stdout: '1\n', stderr: '', exitCode: 0 })
          .mockResolvedValueOnce({ ok: true, stdout: `${matchRecord}\n`, stderr: '', exitCode: 0 })

        const result = await service.grepConcept('kb-1', CONCEPT_ID, { pattern: 'studio' })

        expect(result.totalMatches).toBe(1)
        expect(text.slice(result.matches[0].charStart, result.matches[0].charEnd)).toBe('studio')
      })
    })

    it('throws NOT_FOUND when the Concept ID resolves to nothing', async () => {
      const service = new KnowledgeService()
      getMaterialByRelativePathMock.mockResolvedValue(null)

      await expect(service.grepConcept('kb-1', 'docs/missing.md', { pattern: 'x' })).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
    })
  })

  describe('getOrganizationTree', () => {
    it('builds the groupId hierarchy as a pre-order DFS node list with conceptId for completed leaves', async () => {
      const service = new KnowledgeService()
      knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
        createDirectoryItem('docs', null, 'completed'),
        { ...createFileItem('f1', 'kb-1', resolvePath('/src/report.pdf'), 'completed'), groupId: 'docs' },
        createNoteItem('root-note', 'kb-1', null, 'completed')
      ])

      const tree = service.getOrganizationTree('kb-1')

      expect(knowledgeItemGetItemsByBaseIdMock).toHaveBeenCalledWith('kb-1')
      expect(tree).toMatchObject({ baseId: 'kb-1', totalItems: 3, truncated: false })
      expect(tree.nodes).toEqual([
        { depth: 0, title: 'docs', itemType: 'directory', status: 'completed', itemId: 'docs', conceptId: undefined },
        {
          depth: 1,
          title: 'report.pdf',
          itemType: 'file',
          status: 'completed',
          itemId: 'f1',
          conceptId: 'report.pdf'
        },
        {
          depth: 0,
          title: expect.any(String),
          itemType: 'note',
          status: 'completed',
          itemId: 'root-note',
          conceptId: undefined
        }
      ])
    })

    it('omits conceptId for a leaf that is not completed (not readable yet)', async () => {
      const service = new KnowledgeService()
      knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
        createFileItem('f1', 'kb-1', resolvePath('/a.pdf'), 'processing')
      ])

      const tree = service.getOrganizationTree('kb-1')

      expect(tree.nodes[0]).toMatchObject({ depth: 0, itemType: 'file', status: 'processing' })
      expect(tree.nodes[0].conceptId).toBeUndefined()
    })

    it('respects maxDepth, dropping folders deeper than the limit', async () => {
      const service = new KnowledgeService()
      knowledgeItemGetItemsByBaseIdMock.mockReturnValue([
        createDirectoryItem('docs', null, 'completed'),
        createDirectoryItem('sub', 'docs', 'completed'),
        { ...createFileItem('deep', 'kb-1', resolvePath('/deep.pdf'), 'completed'), groupId: 'sub' }
      ])

      const tree = service.getOrganizationTree('kb-1', { maxDepth: 0 })

      // maxDepth 0 keeps only the top level; the nested folder and its file are dropped.
      expect(tree.nodes.map((node) => node.title)).toEqual(['docs'])
      expect(tree.totalItems).toBe(3)
      // maxDepth filtering must NOT set truncated — that flag is reserved for the node-cap (see JSDoc).
      expect(tree.truncated).toBe(false)
    })

    it('caps the node list at KNOWLEDGE_TREE_MAX_NODES and flags truncated', async () => {
      const service = new KnowledgeService()
      // One more root leaf than the cap: every node is at depth 0, so only the cap (not maxDepth) can trim.
      const items = Array.from({ length: KNOWLEDGE_TREE_MAX_NODES + 1 }, (_, idx) =>
        createFileItem(`f${idx}`, 'kb-1', `/doc-${idx}.pdf`, 'completed')
      )
      knowledgeItemGetItemsByBaseIdMock.mockReturnValue(items)

      const tree = service.getOrganizationTree('kb-1')

      expect(tree.truncated).toBe(true)
      expect(tree.nodes).toHaveLength(KNOWLEDGE_TREE_MAX_NODES)
      // totalItems counts every non-deleting item, even those past the cap.
      expect(tree.totalItems).toBe(KNOWLEDGE_TREE_MAX_NODES + 1)
    })
  })

  describe('deleteConcepts', () => {
    const CONCEPT_ID = 'docs/intro.md'

    function arrangeResolvable(itemBaseId = 'kb-1') {
      getMaterialByRelativePathMock.mockImplementation(async (relativePath: string) =>
        relativePath === CONCEPT_ID ? { materialId: NOTE_ITEM_ID, relativePath: CONCEPT_ID } : null
      )
      knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, itemBaseId, null, 'completed'))
    }

    it('resolves a Concept ID to its item and deletes it, reporting it applied', async () => {
      const service = new KnowledgeService()
      arrangeResolvable()

      const result = await service.deleteConcepts('kb-1', [CONCEPT_ID])

      expect(getMaterialByRelativePathMock).toHaveBeenCalledWith(CONCEPT_ID)
      expect(knowledgeItemGetOutermostSelectedItemIdsMock).toHaveBeenCalledWith('kb-1', [NOTE_ITEM_ID])
      expect(knowledgeItemSetSubtreeStatusTxMock).toHaveBeenCalledWith(
        expect.anything(),
        'kb-1',
        [NOTE_ITEM_ID],
        'deleting'
      )
      expect(result).toEqual({ applied: [CONCEPT_ID], notFound: [] })
    })

    it('partitions unresolved Concept IDs into notFound without failing the batch', async () => {
      const service = new KnowledgeService()
      arrangeResolvable()

      const result = await service.deleteConcepts('kb-1', [CONCEPT_ID, 'docs/missing.md'])

      expect(result).toEqual({ applied: [CONCEPT_ID], notFound: ['docs/missing.md'] })
    })

    it('treats a resolved material in another base as notFound (identity re-check)', async () => {
      const service = new KnowledgeService()
      arrangeResolvable('other-base')

      const result = await service.deleteConcepts('kb-1', [CONCEPT_ID])

      expect(result).toEqual({ applied: [], notFound: [CONCEPT_ID] })
      expect(knowledgeItemSetSubtreeStatusTxMock).not.toHaveBeenCalled()
    })

    it('collapses duplicate Concept IDs to a single resolution', async () => {
      const service = new KnowledgeService()
      arrangeResolvable()

      const result = await service.deleteConcepts('kb-1', [CONCEPT_ID, CONCEPT_ID])

      expect(getMaterialByRelativePathMock).toHaveBeenCalledTimes(1)
      expect(result).toEqual({ applied: [CONCEPT_ID], notFound: [] })
    })

    it('is a no-op deletion when nothing resolves', async () => {
      const service = new KnowledgeService()

      const result = await service.deleteConcepts('kb-1', ['docs/missing.md'])

      expect(result).toEqual({ applied: [], notFound: ['docs/missing.md'] })
      expect(enqueueTxMock).not.toHaveBeenCalled()
    })
  })

  describe('refreshConcepts', () => {
    const CONCEPT_ID = 'docs/intro.md'

    function arrangeResolvable(itemBaseId = 'kb-1') {
      getMaterialByRelativePathMock.mockImplementation(async (relativePath: string) =>
        relativePath === CONCEPT_ID ? { materialId: NOTE_ITEM_ID, relativePath: CONCEPT_ID } : null
      )
      knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, itemBaseId, null, 'completed'))
    }

    it('resolves a Concept ID to its item and re-indexes it, reporting it applied', async () => {
      const service = new KnowledgeService()
      arrangeResolvable()

      const result = await service.refreshConcepts('kb-1', [CONCEPT_ID])

      expect(knowledgeItemGetOutermostSelectedItemIdsMock).toHaveBeenCalledWith('kb-1', [NOTE_ITEM_ID])
      expect(enqueueMock.mock.calls.map((call) => call[0])).toContain('knowledge.reindex-subtree')
      expect(result).toEqual({ applied: [CONCEPT_ID], notFound: [] })
    })

    it('partitions unresolved Concept IDs into notFound without failing the batch', async () => {
      const service = new KnowledgeService()
      arrangeResolvable()

      const result = await service.refreshConcepts('kb-1', [CONCEPT_ID, 'docs/missing.md'])

      expect(result).toEqual({ applied: [CONCEPT_ID], notFound: ['docs/missing.md'] })
    })

    it('is a no-op refresh when nothing resolves', async () => {
      const service = new KnowledgeService()

      const result = await service.refreshConcepts('kb-1', ['docs/missing.md'])

      expect(result).toEqual({ applied: [], notFound: ['docs/missing.md'] })
      expect(enqueueMock).not.toHaveBeenCalled()
    })

    it('treats a resolved material in another base as notFound (identity re-check)', async () => {
      const service = new KnowledgeService()
      // The relative path resolves, but the item lives in another base — refresh must not cross the
      // identity boundary (same guard as deleteConcepts; refreshConcepts shares resolveConceptItemIds).
      arrangeResolvable('other-base')

      const result = await service.refreshConcepts('kb-1', [CONCEPT_ID])

      expect(result).toEqual({ applied: [], notFound: [CONCEPT_ID] })
      expect(enqueueMock).not.toHaveBeenCalled()
    })
  })

  it('applies rerank results before assigning ranks', async () => {
    const service = new KnowledgeService()
    const base = createBase({ rerankModelId: 'jina::jina-reranker-v2-base-multilingual' })
    knowledgeBaseGetByIdMock.mockReturnValue(base)
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem(NOTE_ITEM_ID, 'kb-1', null, 'completed'))
    storeSearchMock.mockResolvedValueOnce([
      { unitId: 'chunk-1', materialId: NOTE_ITEM_ID, unitIndex: 0, text: 'vector high rerank low', score: 0.8 },
      { unitId: 'chunk-2', materialId: NOTE_ITEM_ID, unitIndex: 1, text: 'vector low rerank high', score: 0.2 }
    ])
    rerankKnowledgeSearchResultsMock.mockImplementationOnce(async (_base, _query, results) => [
      { ...results[1], score: 0.9, scoreKind: 'relevance', rank: 1 },
      { ...results[0], score: 0.2, scoreKind: 'relevance', rank: 2 }
    ])

    await expect(service.search('kb-1', 'hello')).resolves.toEqual([
      expect.objectContaining({ chunkId: 'chunk-2', rank: 1, score: 0.9 }),
      expect.objectContaining({ chunkId: 'chunk-1', rank: 2, score: 0.2 })
    ])
    expect(rerankKnowledgeSearchResultsMock).toHaveBeenCalledWith(
      base,
      'hello',
      expect.arrayContaining([
        expect.objectContaining({ chunkId: 'chunk-1', score: 0.8 }),
        expect.objectContaining({ chunkId: 'chunk-2', score: 0.2 })
      ])
    )
  })

  it('filters search results for missing or non-completed items', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockImplementation((id: string) => {
      if (id === MISSING_NOTE_ITEM_ID) {
        throw DataApiErrorFactory.notFound('KnowledgeItem', id)
      }
      if (id === DELETING_NOTE_ITEM_ID) {
        return createNoteItem(id, 'kb-1', null, 'deleting')
      }
      if (id === FAILED_NOTE_ITEM_ID) {
        return createNoteItem(id, 'kb-1', null, 'failed')
      }
      if (id === PROCESSING_NOTE_ITEM_ID) {
        return createNoteItem(id, 'kb-1', null, 'processing')
      }
      if (id === EMBEDDING_NOTE_ITEM_ID) {
        return createNoteItem(id, 'kb-1', null, 'embedding')
      }
      return createNoteItem(id, 'kb-1', null, 'completed')
    })
    storeSearchMock.mockResolvedValueOnce([
      { unitId: 'chunk-active', materialId: NOTE_ITEM_ID, unitIndex: 0, text: 'active', score: 0.9 },
      { unitId: 'chunk-deleting', materialId: DELETING_NOTE_ITEM_ID, unitIndex: 0, text: 'deleting', score: 0.8 },
      { unitId: 'chunk-failed', materialId: FAILED_NOTE_ITEM_ID, unitIndex: 0, text: 'failed', score: 0.7 },
      { unitId: 'chunk-processing', materialId: PROCESSING_NOTE_ITEM_ID, unitIndex: 0, text: 'processing', score: 0.6 },
      { unitId: 'chunk-embedding', materialId: EMBEDDING_NOTE_ITEM_ID, unitIndex: 0, text: 'embedding', score: 0.5 },
      { unitId: 'chunk-missing', materialId: MISSING_NOTE_ITEM_ID, unitIndex: 0, text: 'missing', score: 0.4 }
    ])

    await expect(service.search('kb-1', 'hello')).resolves.toEqual([
      expect.objectContaining({ chunkId: 'chunk-active', itemId: NOTE_ITEM_ID, rank: 1, score: 0.9 })
    ])
  })

  it('throws when search query embedding returns no vector', async () => {
    const service = new KnowledgeService()
    aiEmbedManyMock.mockResolvedValueOnce({ embeddings: [[]] })

    await expect(service.search('kb-1', 'hello')).rejects.toThrow(
      "Invalid operation: embed knowledge content - Embedding model returned empty vector at index 0 for knowledge base 'kb-1'"
    )
  })

  it('translates a search failure into a defined error when the store was closed mid-flight', async () => {
    const service = new KnowledgeService()
    getIndexStoreMock.mockReturnValueOnce({
      search: vi.fn().mockRejectedValue(new Error('Knowledge index store driver is closed')),
      listMaterialUnits: listMaterialUnitsMock,
      isClosed: () => true
    })

    await expect(service.search('kb-1', 'hello')).rejects.toMatchObject({
      code: ErrorCode.INVALID_OPERATION,
      message: expect.stringContaining("Knowledge base 'kb-1' index store was closed during search")
    })
  })

  it('rethrows a genuine search failure unchanged when the store is still open', async () => {
    const service = new KnowledgeService()
    const queryError = new Error('disk I/O error')
    getIndexStoreMock.mockReturnValueOnce({
      search: vi.fn().mockRejectedValue(queryError),
      listMaterialUnits: listMaterialUnitsMock,
      isClosed: () => false
    })

    await expect(service.search('kb-1', 'hello')).rejects.toBe(queryError)
  })

  it('lists chunks after checking item ownership', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem('note-1', 'kb-1', null, 'completed'))
    listMaterialUnitsMock.mockReturnValueOnce([
      {
        unitId: 'chunk-1',
        materialId: 'note-1',
        unitType: 'chunk',
        unitIndex: 0,
        title: null,
        charStart: 0,
        charEnd: 10,
        text: 'chunk text'
      }
    ])

    await expect(service.listItemChunks('kb-1', 'note-1')).resolves.toEqual([
      expect.objectContaining({ id: 'chunk-1', itemId: 'note-1', content: 'chunk text' })
    ])
    expect(listMaterialUnitsMock).toHaveBeenCalledWith('note-1')
  })

  it('lists chunks for completed directories without deleting children', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValueOnce(createDirectoryItem('dir-1', null, 'completed'))
    knowledgeItemGetSubtreeItemsMock
      .mockReturnValueOnce([createNoteItem('note-1', 'kb-1', 'dir-1', 'completed')])
      .mockReturnValueOnce([createNoteItem('note-1', 'kb-1', 'dir-1', 'completed')])
    listMaterialUnitsMock.mockReturnValueOnce([
      {
        unitId: 'chunk-1',
        materialId: 'note-1',
        unitType: 'chunk',
        unitIndex: 0,
        title: null,
        charStart: 0,
        charEnd: 10,
        text: 'chunk text'
      }
    ])

    await expect(service.listItemChunks('kb-1', 'dir-1')).resolves.toEqual([
      expect.objectContaining({ id: 'chunk-1', itemId: 'note-1', content: 'chunk text' })
    ])

    expect(listMaterialUnitsMock).toHaveBeenCalledWith('note-1')
  })

  it('rejects listing chunks for completed directories with deleting children', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValueOnce(createDirectoryItem('dir-1', null, 'completed'))
    knowledgeItemGetSubtreeItemsMock.mockReturnValueOnce([createNoteItem('deleting-note', 'kb-1', 'dir-1', 'deleting')])

    await expect(service.listItemChunks('kb-1', 'dir-1')).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Cannot list chunks for a deleting knowledge item'
    })
    expect(listMaterialUnitsMock).not.toHaveBeenCalled()
  })

  it.each(['idle', 'processing', 'reading', 'embedding', 'failed', 'deleting'] as const)(
    'rejects chunk operations for %s leaf items',
    async (status) => {
      const service = new KnowledgeService()
      knowledgeItemGetByIdMock.mockReturnValue(createNoteItem('note-1', 'kb-1', null, status))

      await expect(service.listItemChunks('kb-1', 'note-1')).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Cannot list chunks for a non-completed knowledge item'
      })

      expect(listMaterialUnitsMock).not.toHaveBeenCalled()
    }
  )

  it('translates a listItemChunks failure into a defined error when the store was closed mid-flight', async () => {
    const service = new KnowledgeService()
    knowledgeItemGetByIdMock.mockReturnValue(createNoteItem('note-1', 'kb-1', null, 'completed'))
    getIndexStoreMock.mockReturnValueOnce({
      search: storeSearchMock,
      listMaterialUnits: vi.fn().mockImplementation(() => {
        throw new Error('Knowledge index store driver is closed')
      }),
      isClosed: () => true
    })

    await expect(service.listItemChunks('kb-1', 'note-1')).rejects.toMatchObject({
      code: ErrorCode.INVALID_OPERATION,
      message: expect.stringContaining("Knowledge base 'kb-1' index store was closed during listItemChunks")
    })
  })
})
