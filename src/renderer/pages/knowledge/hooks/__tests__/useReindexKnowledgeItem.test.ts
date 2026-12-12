import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { createSWRTestWrapper } from '@data/hooks/__tests__/testUtils'
import type * as DataApiHooks from '@data/hooks/useDataApi'
import { useKnowledgeItems, useReindexKnowledgeItem } from '@renderer/hooks/useKnowledgeItems'
import { createDirectoryItem, createNoteItem } from '@renderer/pages/knowledge/panels/dataSource/__tests__/testUtils'

const mockUseInvalidateCache = vi.fn()
const mockInvalidateCache = vi.fn()
const mockIpcRequest = vi.fn()
let loggerErrorSpy: ReturnType<typeof vi.spyOn>

vi.mock('@data/hooks/useDataApi', async (importOriginal) => {
  const actual = await importOriginal<typeof DataApiHooks>()
  return {
    ...actual,
    useInvalidateCache: () => {
      const invalidateCache = actual.useInvalidateCache()
      return mockUseInvalidateCache() ?? invalidateCache
    }
  }
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (...args: unknown[]) => mockIpcRequest(...args)
  }
}))

describe('useReindexKnowledgeItem', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    loggerErrorSpy = vi.spyOn(mockRendererLoggerService, 'error').mockImplementation(() => {})
    mockUseInvalidateCache.mockReturnValue(mockInvalidateCache)
    mockInvalidateCache.mockResolvedValue(undefined)
    mockIpcRequest.mockResolvedValue(undefined)
  })

  it('reindexes one knowledge item through orchestration IPC and refreshes the list', async () => {
    const item = createNoteItem({ id: 'note-1', content: '会议纪要' })
    const { result } = renderHook(() => useReindexKnowledgeItem('base-1'))

    await act(async () => {
      await expect(result.current.reindexItem(item)).resolves.toBeUndefined()
    })

    expect(mockIpcRequest).toHaveBeenCalledWith('knowledge.reindex_items', { baseId: 'base-1', itemIds: ['note-1'] })
    expect(mockInvalidateCache).toHaveBeenCalledWith(['/knowledge-bases/base-1/items', '/knowledge-bases'])
    expect(mockIpcRequest.mock.invocationCallOrder[0]).toBeLessThan(mockInvalidateCache.mock.invocationCallOrder[0])
    expect(result.current.error).toBeUndefined()
    expect(result.current.isReindexing).toBe(false)
  })

  it('reindexes multiple knowledge items through one orchestration IPC request and one cache refresh', async () => {
    const { result } = renderHook(() => useReindexKnowledgeItem('base-1'))

    await act(async () => {
      await expect(result.current.reindexItems(['note-1', 'note-2'])).resolves.toBeUndefined()
    })

    expect(mockIpcRequest).toHaveBeenCalledTimes(1)
    expect(mockIpcRequest).toHaveBeenCalledWith('knowledge.reindex_items', {
      baseId: 'base-1',
      itemIds: ['note-1', 'note-2']
    })
    expect(mockInvalidateCache).toHaveBeenCalledTimes(1)
    expect(mockInvalidateCache).toHaveBeenCalledWith(['/knowledge-bases/base-1/items', '/knowledge-bases'])
  })

  it('splits more than 100 items into valid orchestration batches and refreshes once', async () => {
    const itemIds = Array.from({ length: 101 }, (_, index) => `note-${index + 1}`)
    const { result } = renderHook(() => useReindexKnowledgeItem('base-1'))

    await act(async () => {
      await expect(result.current.reindexItems(itemIds)).resolves.toBeUndefined()
    })

    expect(mockIpcRequest).toHaveBeenCalledTimes(2)
    expect(mockIpcRequest).toHaveBeenNthCalledWith(1, 'knowledge.reindex_items', {
      baseId: 'base-1',
      itemIds: itemIds.slice(0, 100)
    })
    expect(mockIpcRequest).toHaveBeenNthCalledWith(2, 'knowledge.reindex_items', {
      baseId: 'base-1',
      itemIds: itemIds.slice(100)
    })
    expect(mockInvalidateCache).toHaveBeenCalledTimes(1)
    expect(mockIpcRequest.mock.invocationCallOrder[1]).toBeLessThan(mockInvalidateCache.mock.invocationCallOrder[0])
  })

  it('keeps reindex rejected, refreshes items, and exposes inline error when orchestration rejects', async () => {
    const reindexError = new Error('reindex failed')
    const item = createNoteItem({ id: 'note-1', content: '会议纪要' })
    mockIpcRequest.mockRejectedValueOnce(reindexError)
    const { result } = renderHook(() => useReindexKnowledgeItem('base-1'))

    await act(async () => {
      await expect(result.current.reindexItem(item)).rejects.toBe(reindexError)
    })

    expect(mockInvalidateCache).toHaveBeenCalledWith(['/knowledge-bases/base-1/items', '/knowledge-bases'])
    expect(mockIpcRequest.mock.invocationCallOrder[0]).toBeLessThan(mockInvalidateCache.mock.invocationCallOrder[0])
    expect(result.current.error).toBe(reindexError)
    expect(result.current.isReindexing).toBe(false)
    expect(loggerErrorSpy).toHaveBeenCalledWith('Failed to reindex knowledge source', reindexError, {
      baseId: 'base-1',
      itemIds: ['note-1']
    })
  })

  it.each([false, true])(
    'awaits the visible refresh and keeps the IPC rejection (refresh fails: %s)',
    async (fails) => {
      const reindexError = new Error('reindex failed')
      const refreshError = new Error('visible list refresh failed')
      const cache = Promise.withResolvers<void>()
      const visible = Promise.withResolvers<void>()
      const refreshVisibleItems = vi.fn(() => visible.promise)
      const observedRejection = vi.fn()
      mockIpcRequest.mockRejectedValueOnce(reindexError)
      mockInvalidateCache.mockReturnValueOnce(cache.promise)
      const { result } = renderHook(() => useReindexKnowledgeItem('base-1', refreshVisibleItems))

      let finished: Promise<void> | undefined
      await act(async () => {
        finished = result.current.reindexItems(['dir-1']).catch(observedRejection)
      })
      expect(refreshVisibleItems).not.toHaveBeenCalled()

      await act(async () => {
        cache.resolve()
      })
      expect(refreshVisibleItems).toHaveBeenCalledOnce()
      expect(observedRejection).not.toHaveBeenCalled()
      expect(result.current.isReindexing).toBe(true)

      await act(async () => {
        if (fails) visible.reject(refreshError)
        else visible.resolve()
        await finished
      })
      expect(observedRejection).toHaveBeenCalledExactlyOnceWith(reindexError)
      expect(result.current.error).toBe(reindexError)
      expect(result.current.isReindexing).toBe(false)
    }
  )

  it('refreshes the failed folder on the second loaded page of a settled list', async () => {
    mockUseInvalidateCache.mockReturnValue(undefined)
    const firstPageItem = createNoteItem({ id: 'first-page-note', status: 'completed' })
    const folder = createDirectoryItem({ id: 'second-page-folder' })
    const blocked = createDirectoryItem({ id: folder.id, status: 'failed', error: 'directory_rebuild_blocked' })
    const reindexError = new Error('folder contains independently added documents')
    let persistedFolder = folder
    const fetchItems = vi
      .spyOn(dataApiService, 'get')
      .mockImplementation(async (_path, options) =>
        options?.query && 'cursor' in options.query
          ? { items: [persistedFolder], nextCursor: null, total: 2 }
          : { items: [firstPageItem], nextCursor: 'page-2', total: 2 }
      )
    mockIpcRequest.mockImplementation(async () => {
      persistedFolder = blocked
      throw reindexError
    })

    try {
      const { Wrapper } = createSWRTestWrapper()
      const { result } = renderHook(
        () => {
          const list = useKnowledgeItems('base-1')
          const invalidateOnly = useReindexKnowledgeItem('base-1')
          const reindex = useReindexKnowledgeItem('base-1', list.refresh)
          return { list, invalidateOnly, reindex }
        },
        { wrapper: Wrapper }
      )
      await waitFor(() => expect(result.current.list.items).toEqual([firstPageItem]))
      act(() => result.current.list.loadMore())
      await waitFor(() => expect(result.current.list.items).toEqual([firstPageItem, folder]))

      await act(async () => {
        await expect(result.current.invalidateOnly.reindexItem(folder)).rejects.toBe(reindexError)
      })
      expect(result.current.list.items[1]).toMatchObject({ id: folder.id, status: 'completed', error: null })

      await act(async () => {
        await expect(result.current.reindex.reindexItem(folder)).rejects.toBe(reindexError)
      })
      expect(result.current.list.items[1]).toMatchObject({
        id: folder.id,
        status: 'failed',
        error: 'directory_rebuild_blocked'
      })
    } finally {
      fetchItems.mockReset()
    }
  })
})
