import { act, renderHook, waitFor } from '@testing-library/react'
import { unstable_serialize } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'

import { createSWRTestWrapper as makeWrapper } from '../../data/hooks/__tests__/testUtils'

vi.unmock('@data/hooks/useDataApi')

import { useConversationHistoryQuery } from '../useConversationHistoryQuery'

describe('useConversationHistoryQuery', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('rejects parallel loading for cursor-paginated conversation history', () => {
    if ((false as boolean) === true) {
      void useConversationHistoryQuery('/agent-sessions/:sessionId/messages', {
        params: { sessionId: 'session-1' },
        // @ts-expect-error - each page key depends on the previous page cursor
        swrOptions: { parallel: true }
      })
    }
  })

  it('keeps cached history readable but rejects a failed read used for live-reply handoff', async () => {
    const page = { items: [], nextCursor: undefined, activeNodeId: null }
    const get = vi.spyOn(dataApiService, 'get').mockResolvedValue(page)
    const { Wrapper } = makeWrapper()
    const { result } = renderHook(
      () =>
        useConversationHistoryQuery('/agent-sessions/:sessionId/messages', {
          params: { sessionId: 'session-1' },
          swrOptions: { shouldRetryOnError: false }
        }),
      { wrapper: Wrapper }
    )
    await waitFor(() => expect(result.current.pages).toEqual([page]))
    get.mockRejectedValue(new Error('history unavailable'))
    await act(async () => {
      await expect(result.current.refresh({ throwOnError: true })).rejects.toThrow('history unavailable')
    })
    expect(result.current.pages).toEqual([page])
    get.mockResolvedValue(page)
    await act(async () => {
      await expect(result.current.refresh({ throwOnError: true })).resolves.toEqual([page])
    })
  })

  it('removes a cursor page cache entry after revalidation replaces that cursor', async () => {
    let firstPageCursor = 'cursor-1'
    vi.spyOn(dataApiService, 'get').mockImplementation((async (
      _path: string,
      options: { query?: { cursor?: string } } = {}
    ) => {
      if (!options.query?.cursor) {
        return { items: [], nextCursor: firstPageCursor, activeNodeId: null }
      }
      return { items: [], nextCursor: undefined, activeNodeId: null }
    }) as never)

    const path = '/agent-sessions/session-1/messages'
    const { Wrapper, cache } = makeWrapper()
    const { result, unmount } = renderHook(
      () =>
        useConversationHistoryQuery('/agent-sessions/:sessionId/messages', {
          params: { sessionId: 'session-1' },
          swrOptions: { dedupingInterval: 0 }
        }),
      { wrapper: Wrapper }
    )

    await waitFor(() => expect(result.current.pages).toHaveLength(1))
    act(() => result.current.loadNext())
    await waitFor(() => expect(result.current.pages).toHaveLength(2))

    const firstCursorPageKey = unstable_serialize([path, { cursor: 'cursor-1', limit: 10 }])
    expect(cache.has(firstCursorPageKey)).toBe(true)

    firstPageCursor = 'cursor-2'
    await act(async () => {
      await result.current.mutate()
    })

    const nextCursorPageKey = unstable_serialize([path, { cursor: 'cursor-2', limit: 10 }])
    await waitFor(() => {
      expect(cache.has(firstCursorPageKey)).toBe(false)
      expect(cache.has(nextCursorPageKey)).toBe(true)
    })

    vi.useFakeTimers()
    unmount()
    vi.clearAllTimers()
  })
})
