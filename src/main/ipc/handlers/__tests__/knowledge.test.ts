import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'

import { AiStreamAdmissionError } from '@main/ai/streamManager'
import { DirectoryRebuildBlockedError, KnowledgeReindexPendingError } from '@main/features/knowledge'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import {
  KnowledgeAddItemInputSchema,
  KnowledgeRestoreUrlItemInputSchema,
  UrlItemDataSchema
} from '@shared/data/types/knowledge'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { knowledgeErrorCodes } from '@shared/ipc/errors/knowledge'
import { knowledgeRequestSchemas } from '@shared/ipc/schemas/knowledge'

import { knowledgeHandlers } from '../knowledge'

const knowledgeService = { addItems: vi.fn(), getFilePath: vi.fn(), reindexItems: vi.fn(), search: vi.fn() }
const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
  MockApplicationUtils.setService('KnowledgeService', knowledgeService)
})
afterEach(() => MockApplicationUtils.resetServices())

describe('knowledgeHandlers', () => {
  it.each(['not a valid URL', 'example.com', 'file:///tmp/source.txt', 'javascript:alert(1)'])(
    'rejects the whole batch before ingestion when a URL is invalid: %s',
    async (url) => {
      await expect(
        knowledgeHandlers['knowledge.add_items'](
          {
            baseId: 'base-1',
            items: [
              { type: 'note', data: { source: 'Note', content: 'Do not partially import this note' } },
              { type: 'url', data: { source: url, url } }
            ]
          },
          ctx
        )
      ).rejects.toMatchObject({ code: 'KNOWLEDGE_INVALID_SOURCE_URL' })
      expect(knowledgeService.addItems).not.toHaveBeenCalled()
    }
  )

  it.each(['https://example.com/article?q=test#section', 'http://localhost:3000/article'])(
    'accepts an HTTP URL without fetching it during validation: %s',
    async (url) => {
      const items = [{ type: 'url' as const, data: { source: url, url } }]
      knowledgeService.addItems.mockResolvedValue({ status: 'added' })
      await expect(
        knowledgeHandlers['knowledge.add_items']({ baseId: 'base-1', items, conflictStrategy: 'detect' }, ctx)
      ).resolves.toEqual({ status: 'added' })
      expect(knowledgeService.addItems).toHaveBeenCalledWith('base-1', items, 'detect')
    }
  )

  it('keeps existing invalid URL records readable and eligible for internal restore', () => {
    const data = { source: 'not a valid URL', url: 'not a valid URL' }
    expect(UrlItemDataSchema.parse(data)).toEqual(data)
    expect(KnowledgeRestoreUrlItemInputSchema.parse({ type: 'url', data })).toEqual({ type: 'url', data })
    expect(KnowledgeAddItemInputSchema.safeParse({ type: 'url', data }).success).toBe(false)
  })

  describe('knowledge.reindex_items dispatch', () => {
    const router = new IpcRouter(knowledgeRequestSchemas, knowledgeHandlers)
    const itemIds = Array.from({ length: 101 }, (_, index) => `private-item-${index}`)
    const payload = { baseId: 'base-1', itemIds }

    it('forwards all 101 IDs to the service together', async () => {
      await expect(router.dispatch('knowledge.reindex_items', payload, ctx)).resolves.toBeUndefined()
      expect(knowledgeService.reindexItems).toHaveBeenCalledTimes(1)
      expect(knowledgeService.reindexItems).toHaveBeenCalledWith('base-1', itemIds, { force: undefined })
    })

    it('forwards a forced reindex to the service', async () => {
      await router.dispatch('knowledge.reindex_items', { baseId: 'base-1', itemIds: ['item-1'], force: true }, ctx)
      expect(knowledgeService.reindexItems).toHaveBeenCalledWith('base-1', ['item-1'], { force: true })
    })

    it('maps a pending reindex conflict on force reindex to a domain IPC error without exposing internal IDs', async () => {
      knowledgeService.reindexItems.mockRejectedValueOnce(
        new KnowledgeReindexPendingError("Knowledge base 'private-base-1' already has a reindex in progress")
      )
      const error = await router
        .dispatch('knowledge.reindex_items', { baseId: 'base-1', itemIds: ['item-1'], force: true }, ctx)
        .catch((cause) => cause)

      assert.instanceOf(error, IpcError)
      expect(error).toMatchObject({ code: knowledgeErrorCodes.REINDEX_PENDING })
      expect(error.message).not.toContain('private-base-1')
    })

    it('reports a protected directory among 101 items without exposing its ID', async () => {
      knowledgeService.reindexItems.mockRejectedValueOnce(new DirectoryRebuildBlockedError(itemIds[100]))
      const error = await router.dispatch('knowledge.reindex_items', payload, ctx).catch((cause) => cause)

      assert.instanceOf(error, IpcError)
      expect(error).toMatchObject({ code: knowledgeErrorCodes.DIRECTORY_REBUILD_BLOCKED })
      expect(error.message).not.toContain('private-item-')
    })
  })

  it('reports a protected directory rebuild with recovery guidance and without exposing its id', async () => {
    knowledgeService.reindexItems.mockRejectedValueOnce(new DirectoryRebuildBlockedError('private-item-id'))

    const error = await knowledgeHandlers['knowledge.reindex_items'](
      { baseId: 'base-1', itemIds: ['private-item-id'] },
      ctx
    ).catch((cause) => cause)

    expect(error).toMatchObject({ code: knowledgeErrorCodes.DIRECTORY_REBUILD_BLOCKED })
    expect(error.message).toContain('Open the folder and select individual documents before reindexing')
    expect(error.message).not.toContain('Move them')
    expect(error.message).not.toContain('private-item-id')
  })

  it('get_file_path maps data-layer failures to a stable domain error without leaking the item id', async () => {
    knowledgeService.getFilePath.mockImplementationOnce(() => {
      throw DataApiErrorFactory.notFound('KnowledgeItem', 'private-item-id')
    })

    const error = await knowledgeHandlers['knowledge.get_file_path']({ itemId: 'private-item-id' }, ctx).catch(
      (cause) => cause
    )

    expect(error).toBeInstanceOf(IpcError)
    expect(error).toMatchObject({
      code: knowledgeErrorCodes.SOURCE_PATH_UNAVAILABLE,
      data: { cause: ErrorCode.NOT_FOUND },
      message: 'Knowledge source path is unavailable'
    })
    expect(error.message).not.toContain('private-item-id')
  })

  it('get_file_path maps unavailable snapshot state to the same stable domain error', async () => {
    knowledgeService.getFilePath.mockImplementationOnce(() => {
      throw DataApiErrorFactory.invalidOperation(
        'getFilePath',
        "Knowledge URL item 'private-item-id' has no captured snapshot to preview"
      )
    })

    const error = await knowledgeHandlers['knowledge.get_file_path']({ itemId: 'private-item-id' }, ctx).catch(
      (cause) => cause
    )

    expect(error).toMatchObject({
      code: knowledgeErrorCodes.SOURCE_PATH_UNAVAILABLE,
      data: { cause: ErrorCode.INVALID_OPERATION },
      message: 'Knowledge source path is unavailable'
    })
    expect(error.message).not.toContain('private-item-id')
  })

  it('get_file_path does not relabel unexpected data-layer failures as an unavailable source', async () => {
    const databaseError = DataApiErrorFactory.database(new Error('disk I/O failed'), 'get knowledge item')
    knowledgeService.getFilePath.mockImplementationOnce(() => {
      throw databaseError
    })

    const error = await knowledgeHandlers['knowledge.get_file_path']({ itemId: 'i1' }, ctx).catch((cause) => cause)

    expect(error).toBe(databaseError)
  })

  it('search translates AiStreamAdmissionError(PROVIDER_DISABLED) into AI_STREAM_ADMISSION_REJECTED IpcError', async () => {
    knowledgeService.search.mockRejectedValueOnce(
      new AiStreamAdmissionError(aiStreamAdmissionReasons.PROVIDER_DISABLED, {
        providerId: 'openai',
        modelId: 'openai::text-embedding-3-small'
      })
    )

    const error = await knowledgeHandlers['knowledge.search']({ baseId: 'b1', query: 'hello' }, ctx).catch(
      (cause) => cause
    )

    expect(error).toBeInstanceOf(IpcError)
    expect(error).toMatchObject({
      code: aiErrorCodes.AI_STREAM_ADMISSION_REJECTED,
      message: aiStreamAdmissionReasons.PROVIDER_DISABLED,
      data: {
        reason: aiStreamAdmissionReasons.PROVIDER_DISABLED,
        providerId: 'openai',
        modelId: 'openai::text-embedding-3-small'
      }
    })
  })
})
