import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useInvalidateCache } from '@data/hooks/useDataApi'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import { useKnowledgeItems } from '@renderer/hooks/useKnowledgeItems'
import { DataApiError, DataApiErrorFactory } from '@shared/data/api/errors'
import type { KnowledgeItem } from '@shared/data/types/knowledge'

vi.unmock('@data/hooks/useDataApi')

const BASE_ID = 'base-1'
const ITEM_ID = 'item-1'

const makeItem = (status: KnowledgeItem['status'], overrides: Partial<KnowledgeItem> = {}): KnowledgeItem =>
  ({
    id: ITEM_ID,
    baseId: BASE_ID,
    groupId: null,
    type: 'file',
    data: { source: '/docs/big.html', relativePath: 'big.html' },
    status,
    error: status === 'failed' ? 'indexing_timed_out' : null,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
    ...overrides
  }) as KnowledgeItem

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useKnowledgeItems error recovery', () => {
  it('auto-recovers via onErrorRetry after a retryable TIMEOUT even without a DataChanged event', async () => {
    vi.useFakeTimers()
    let phase: 'embedding' | 'timeout' | 'completed' = 'embedding'

    vi.spyOn(mockDataApiService, 'get').mockImplementation((async () => {
      if (phase === 'timeout') {
        phase = 'completed'
        throw DataApiErrorFactory.timeout('GET /knowledge-bases/base-1/items', 12000)
      }
      return { items: [makeItem(phase)], total: 1, nextCursor: undefined }
    }) as never)

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useKnowledgeItems(BASE_ID), { wrapper: Wrapper })

    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.items[0]?.status).toBe('embedding')

    // Trigger poll that times out once (past dedupingInterval: 5000ms); next retry returns completed.
    phase = 'timeout'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000)
    })
    expect(result.current.error).toBeInstanceOf(DataApiError)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })

    expect(result.current.error).toBeUndefined()
    expect(result.current.items[0]?.status).toBe('completed')
  })

  it('stops retrying immediately on non-retryable DataApiError responses', async () => {
    vi.useFakeTimers()
    const getSpy = vi
      .spyOn(mockDataApiService, 'get')
      .mockRejectedValue(DataApiErrorFactory.notFound('KnowledgeBase', BASE_ID))

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useKnowledgeItems(BASE_ID), { wrapper: Wrapper })

    await act(async () => {
      await Promise.resolve()
    })
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(result.current.error).toBeInstanceOf(DataApiError)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(getSpy).toHaveBeenCalledTimes(1)
  })

  it('retries and recovers when a refresh times out on a terminal snapshot', async () => {
    vi.useFakeTimers()
    let phase: 'completed' | 'timeout' | 'processing' = 'completed'

    vi.spyOn(mockDataApiService, 'get').mockImplementation((async () => {
      if (phase === 'timeout') {
        phase = 'processing'
        throw DataApiErrorFactory.timeout('GET /knowledge-bases/base-1/items', 12000)
      }
      return { items: [makeItem(phase)], total: 1, nextCursor: undefined }
    }) as never)

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useKnowledgeItems(BASE_ID), { wrapper: Wrapper })

    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.items[0]?.status).toBe('completed')

    phase = 'timeout'
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error).toBeInstanceOf(DataApiError)
    expect(result.current.items[0]?.status).toBe('completed')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })

    expect(result.current.error).toBeUndefined()
    expect(result.current.items[0]?.status).toBe('processing')
  })

  it('bounds retries when refreshes keep timing out on a terminal snapshot', async () => {
    vi.useFakeTimers()
    let shouldTimeout = false

    const getSpy = vi.spyOn(mockDataApiService, 'get').mockImplementation((async () => {
      if (shouldTimeout) {
        throw DataApiErrorFactory.timeout('GET /knowledge-bases/base-1/items', 12000)
      }
      return { items: [makeItem('completed')], total: 1, nextCursor: undefined }
    }) as never)

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useKnowledgeItems(BASE_ID), { wrapper: Wrapper })

    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.items[0]?.status).toBe('completed')
    expect(getSpy).toHaveBeenCalledTimes(1)

    shouldTimeout = true
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error).toBeInstanceOf(DataApiError)
    expect(getSpy).toHaveBeenCalledTimes(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50_000)
    })

    // 1 initial mount + 1 refresh + 3 bounded retries
    expect(getSpy).toHaveBeenCalledTimes(5)
  })

  it('preserves SWR deduplication when cache invalidation overlaps a scheduled error retry', async () => {
    vi.useFakeTimers()
    let failNext = true

    const getSpy = vi.spyOn(mockDataApiService, 'get').mockImplementation((async () => {
      if (failNext) {
        failNext = false
        throw DataApiErrorFactory.timeout('GET /knowledge-bases/base-1/items', 12000)
      }
      return { items: [makeItem('completed')], total: 1, nextCursor: undefined }
    }) as never)

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(
      () => ({ items: useKnowledgeItems(BASE_ID), invalidateCache: useInvalidateCache() }),
      {
        wrapper: Wrapper
      }
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(result.current.items.error).toBeInstanceOf(DataApiError)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
      await result.current.invalidateCache([`/knowledge-bases/${BASE_ID}/items`])
    })
    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(result.current.items.items[0]?.status).toBe('completed')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })

    expect(getSpy).toHaveBeenCalledTimes(2)
  })
})
