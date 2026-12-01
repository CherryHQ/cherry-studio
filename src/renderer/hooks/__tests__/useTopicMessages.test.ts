import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { MockUseDataApiUtils, mockUseInfiniteQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Message } from '@shared/data/types/message'

import { useTopicMessages } from '../useTopicMessages'

function createAssistantMessage(id: string, modelId: string, createdAt: string, siblingsGroupId = 1): Message {
  return {
    id,
    topicId: 'topic-1',
    parentId: 'user-1',
    role: 'assistant',
    data: { parts: [] },
    searchableText: '',
    status: 'success',
    siblingsGroupId,
    modelId,
    createdAt,
    updatedAt: createdAt
  }
}

describe('useTopicMessages', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
  })

  it('keeps optimistic parallel replies out of the active history path', () => {
    const firstReply = createAssistantMessage('a1', 'test:model-a', '2026-01-01T00:00:01.000Z')
    const firstUser: Message = { ...firstReply, id: 'user-1', role: 'user', parentId: 'root' }
    const secondUser: Message = { ...firstUser, id: 'user-2', parentId: 'a1' }
    const otherReply: Message = { ...firstReply, id: 'a2-other', parentId: 'user-2', status: 'pending' }
    const activeReply: Message = { ...otherReply, id: 'a2-active', modelId: 'test:model-b' }
    mockUseInfiniteQuery.mockReturnValueOnce({
      pages: [
        {
          items: [firstUser, firstReply, secondUser, otherReply, activeReply].map((message) => ({ message })),
          activeNodeId: activeReply.id,
          assistantId: null,
          rootId: 'root'
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { result } = renderHook(() => useTopicMessages('topic-1', { fetchOnMount: false }))
    expect(result.current.pathMessages.map((message) => message.id)).toEqual(['user-1', 'a1', 'user-2', 'a2-active'])
  })

  it('reads only the changed message on a loaded older page', async () => {
    const mutate = vi.fn().mockResolvedValue(undefined)
    const anchorMessage = {
      id: 'anchor-1',
      topicId: 'topic-1',
      parentId: null,
      role: 'assistant',
      data: { parts: [] },
      searchableText: '',
      status: 'success',
      siblingsGroupId: 0,
      modelId: null,
      messageSnapshot: null,
      stats: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            {
              message: { ...anchorMessage, id: 'recent-anchor' },
              siblingsGroup: []
            }
          ],
          nextCursor: 'older-page',
          activeNodeId: 'recent-anchor'
        },
        {
          items: [
            {
              message: anchorMessage,
              siblingsGroup: []
            }
          ],
          nextCursor: undefined,
          activeNodeId: 'recent-anchor'
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      reset: vi.fn(),
      mutate
    })

    mockDataApiService.get.mockResolvedValueOnce({ ...anchorMessage, status: 'paused' })
    renderHook(() => useTopicMessages('topic-1'))

    act(() => {
      MockUseDataApiUtils.emitDataChange([
        { endpoint: '/topics/:topicId/messages', kind: 'projection', entityIds: ['other-anchor'] }
      ])
    })
    expect(mutate).not.toHaveBeenCalled()

    act(() => {
      MockUseDataApiUtils.emitDataChange([
        { endpoint: '/topics/:topicId/messages', kind: 'projection', entityIds: ['anchor-1'] }
      ])
    })
    await act(async () => {})
    expect(mockDataApiService.get).toHaveBeenCalledWith('/messages/anchor-1')
    expect(mutate).not.toHaveBeenCalled()
  })

  it('keeps tied single-model siblings in ID order when the active reply changes', () => {
    const replies = ['reply-a', 'reply-b', 'reply-c'].map((id) =>
      createAssistantMessage(id, 'provider::model', '2026-01-01T00:00:01.000Z')
    )
    let active = replies[1]
    mockUseInfiniteQuery.mockImplementation(
      () =>
        ({
          pages: [
            {
              items: [{ message: active, siblingsGroup: replies.filter((reply) => reply.id !== active.id).reverse() }],
              activeNodeId: active.id
            }
          ],
          isLoading: false,
          isRefreshing: false,
          hasNext: false,
          loadNext: vi.fn(),
          refresh: vi.fn(),
          reset: vi.fn(),
          mutate: vi.fn()
        }) as never
    )
    const { result, rerender } = renderHook(() => useTopicMessages('topic-1'))

    for (const reply of [replies[1], replies[2], replies[0]]) {
      active = reply
      rerender()
      expect(result.current.uiMessages.map((message) => message.id)).toEqual([active.id])
      expect(result.current.siblingsMap[active.id].map((message) => message.id)).toEqual([
        'reply-a',
        'reply-b',
        'reply-c'
      ])
    }
  })

  it('uses one group classification for multi-model display and single-model navigation', () => {
    const firstModelReply = createAssistantMessage('reply-a-1', 'provider-a::model-a', '2026-01-01T00:00:01.000Z')
    const otherModelReply = createAssistantMessage('reply-b-1', 'provider-b::model-b', '2026-01-01T00:00:02.000Z')
    const secondModelReply = createAssistantMessage('reply-a-2', 'provider-a::model-a', '2026-01-01T00:00:03.000Z')
    const activeRegenerate = createAssistantMessage('reply-c-1', 'provider-c::model-c', '2026-01-01T00:00:04.000Z', 2)
    const offPathRegenerate = createAssistantMessage('reply-c-2', 'provider-c::model-c', '2026-01-01T00:00:05.000Z', 2)
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            { message: firstModelReply, siblingsGroup: [otherModelReply, secondModelReply] },
            { message: activeRegenerate, siblingsGroup: [offPathRegenerate] }
          ],
          nextCursor: undefined,
          activeNodeId: 'reply-c-1'
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      reset: vi.fn(),
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    const { result } = renderHook(() => useTopicMessages('topic-1'))

    expect(result.current.uiMessages.map((message) => message.id)).toEqual([
      'reply-a-1',
      'reply-b-1',
      'reply-a-2',
      'reply-c-1'
    ])
    expect(Object.keys(result.current.siblingsMap).sort()).toEqual(['reply-c-1', 'reply-c-2'])
    expect(result.current.siblingsMap['reply-c-1'].map((message) => message.id)).toEqual(['reply-c-1', 'reply-c-2'])
  })

  it('clears a retained query error and resumes pagination when select-all is retried', async () => {
    // A previous page fetch failed and SWR still holds its error.
    let error: Error | undefined = new Error('page fetch failed')
    const loadNext = vi.fn()
    const mutate = vi.fn(async () => {
      error = undefined
    })
    mockUseInfiniteQuery.mockImplementation(
      () =>
        ({
          pages: [{ items: [], nextCursor: 'cursor', activeNodeId: null }],
          isLoading: false,
          isRefreshing: false,
          error,
          hasNext: true,
          loadNext,
          refresh: vi.fn().mockResolvedValue(undefined),
          reset: vi.fn(),
          mutate
        }) as never
    )

    const { result } = renderHook(() => useTopicMessages('topic-1'))

    await act(async () => {
      result.current.selectAllPagination.start()
      await mutate.mock.results[0].value
    })

    expect(loadNext).toHaveBeenCalledOnce()
  })

  it('distinguishes cross-topic stale pages from same-topic background refreshes via pagesBelongToTopic', () => {
    const topicOneMessage = createAssistantMessage('reply-t1', 'provider::model', '2026-01-01T00:00:01.000Z')
    const topicTwoMessage = {
      ...createAssistantMessage('reply-t2', 'provider::model', '2026-01-01T00:00:02.000Z'),
      topicId: 'topic-2'
    }
    let pages = [{ items: [{ message: topicOneMessage }], activeNodeId: topicOneMessage.id }]
    let isLoading = true
    let isRefreshing = false

    mockUseInfiniteQuery.mockImplementation(
      () =>
        ({
          pages,
          isLoading,
          isRefreshing,
          error: undefined,
          hasNext: false,
          loadNext: vi.fn(),
          refresh: vi.fn(),
          reset: vi.fn(),
          mutate: vi.fn()
        }) as never
    )

    const { result, rerender } = renderHook(({ id }) => useTopicMessages(id), {
      initialProps: { id: 'topic-2' }
    })

    // Pass 1 after switching to topic-2 while SWR still holds topic-1's pages:
    expect(result.current.isStale).toBe(true)
    expect(result.current.pagesBelongToTopic).toBe(false)

    // Background SQLite refresh on topic-2 (`isRefreshing: true`, `isStale: true`, but pages belong to topic-2):
    pages = [{ items: [{ message: topicTwoMessage }], activeNodeId: topicTwoMessage.id }]
    isLoading = false
    isRefreshing = true
    rerender({ id: 'topic-2' })

    expect(result.current.isStale).toBe(true)
    expect(result.current.pagesBelongToTopic).toBe(true)
  })
})
