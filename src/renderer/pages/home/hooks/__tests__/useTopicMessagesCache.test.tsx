import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Topic } from '@renderer/types/topic'
import type { BranchMessagesResponse, Message as SharedMessage } from '@shared/data/types/message'

const { invalidateCache } = vi.hoisted(() => ({
  invalidateCache: vi.fn(async () => {})
}))

vi.mock('@data/hooks/useDataApi', async () => {
  const mod = await import('@test-mocks/renderer/useDataApi')
  return {
    ...mod.MockUseDataApi,
    useInvalidateCache: () => invalidateCache
  }
})
vi.mock('@data/DataApiService', () => ({ dataApiService: { get: vi.fn(), patch: vi.fn() } }))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
vi.mock('@renderer/services/messageUiStateCache', () => ({
  invalidateCachedMessageUiStates: vi.fn()
}))

import { useChatWriteActions } from '../useChatWriteActions'
import { useTopicMessagesCache } from '../useTopicMessagesCache'

function makeMessage(id: string, topicId: string, parentId: string | null = 'vroot'): SharedMessage {
  return {
    id,
    topicId,
    parentId,
    role: 'user',
    data: { parts: [{ type: 'text', text: id }] },
    searchableText: id,
    status: 'success',
    siblingsGroupId: 0,
    modelId: null,
    messageSnapshot: null,
    stats: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}

function makeBranchPages(topicId: string, messageId: string): BranchMessagesResponse[] {
  return [
    {
      items: [{ message: makeMessage(messageId, topicId) }],
      nextCursor: undefined,
      activeNodeId: messageId,
      assistantId: null,
      rootId: 'vroot'
    }
  ]
}

describe('useTopicMessagesCache — originating topic binding across warm topic switches', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUseDataApiUtils.resetMocks()
  })

  it('keeps delayed startNewContext refresh and reservation bound to topic A after switching to topic B', async () => {
    let pagesA: BranchMessagesResponse[] | undefined = makeBranchPages('A', 'msg-A')
    let pagesB: BranchMessagesResponse[] | undefined = makeBranchPages('B', 'msg-B')

    const writeCacheA = vi.fn(
      async (updater: (pages: BranchMessagesResponse[] | undefined) => BranchMessagesResponse[] | undefined) => {
        pagesA = updater(pagesA)
        return pagesA
      }
    )
    const writeCacheB = vi.fn(
      async (updater: (pages: BranchMessagesResponse[] | undefined) => BranchMessagesResponse[] | undefined) => {
        pagesB = updater(pagesB)
        return pagesB
      }
    )
    const mutateA = vi.fn(async () => pagesA)
    const mutateB = vi.fn(async () => pagesB)

    let resolveCreate!: (message: SharedMessage) => void
    const createTrigger = vi.fn(
      () =>
        new Promise<SharedMessage>((resolve) => {
          resolveCreate = resolve
        })
    )
    MockUseDataApiUtils.mockMutationWithTrigger('POST', '/topics/:topicId/messages', createTrigger as never)

    const { result, rerender } = renderHook(
      ({ topicId, activeNodeId, writeCache, mutate }) => {
        const cache = useTopicMessagesCache({
          topicId,
          mutate,
          writeCache: writeCache as never
        })
        return useChatWriteActions({
          topic: { id: topicId } as Topic,
          uiMessages: [
            {
              id: activeNodeId,
              role: 'user',
              parts: [{ type: 'text', text: activeNodeId }],
              metadata: { parentId: 'vroot', status: 'success' }
            }
          ],
          activeNodeId,
          regenerate: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
          refresh: vi.fn(async () => {}),
          cache,
          seedReservedMessages: vi.fn(async () => {}),
          scrollToBottom: vi.fn(),
          startNewContextBlocked: false
        })
      },
      {
        initialProps: {
          topicId: 'A',
          activeNodeId: 'msg-A',
          writeCache: writeCacheA,
          mutate: mutateA
        }
      }
    )

    let pendingStart!: Promise<void>
    act(() => {
      pendingStart = result.current.actions.startNewContext()
    })

    // Warm topic switch from A to B while A's mutation is still in flight.
    rerender({
      topicId: 'B',
      activeNodeId: 'msg-B',
      writeCache: writeCacheB,
      mutate: mutateB
    })

    await act(async () => {
      resolveCreate({
        ...makeMessage('boundary-A', 'A', 'msg-A'),
        data: { parts: [{ type: 'data-clear', data: {} }] }
      })
      await pendingStart
    })

    expect(invalidateCache).toHaveBeenCalledWith(['/topics/A/messages', '/topics/A/tree'])
    expect(invalidateCache).not.toHaveBeenCalledWith(['/topics/B/messages', '/topics/B/tree'])
    expect(writeCacheB).not.toHaveBeenCalled()
    expect(pagesB?.[0].items.map((item) => item.message.id)).toEqual(['msg-B'])
    expect(pagesB?.[0].activeNodeId).toBe('msg-B')

    expect(writeCacheA).toHaveBeenCalledOnce()
    expect(pagesA?.[0].items.map((item) => ({ id: item.message.id, topicId: item.message.topicId }))).toEqual([
      { id: 'msg-A', topicId: 'A' },
      { id: 'boundary-A', topicId: 'A' }
    ])
    expect(pagesA?.[0].activeNodeId).toBe('boundary-A')
  })

  it('rolls back only originating topic A when a delayed mutation rejects after switching to topic B', async () => {
    const writeCacheA = vi.fn(async () => undefined)
    const writeCacheB = vi.fn(async () => undefined)
    const mutateA = vi.fn(async () => undefined)
    const mutateB = vi.fn(async () => undefined)

    let rejectCreate!: (error: Error) => void
    const createTrigger = vi.fn(
      () =>
        new Promise<SharedMessage>((_, reject) => {
          rejectCreate = reject
        })
    )
    MockUseDataApiUtils.mockMutationWithTrigger('POST', '/topics/:topicId/messages', createTrigger as never)

    const { result, rerender } = renderHook(
      ({ topicId, activeNodeId, writeCache, mutate }) => {
        const cache = useTopicMessagesCache({
          topicId,
          mutate,
          writeCache
        })
        return useChatWriteActions({
          topic: { id: topicId } as Topic,
          uiMessages: [
            {
              id: activeNodeId,
              role: 'user',
              parts: [{ type: 'text', text: activeNodeId }],
              metadata: { parentId: 'vroot', status: 'success' }
            }
          ],
          activeNodeId,
          regenerate: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
          refresh: vi.fn(async () => {}),
          cache,
          seedReservedMessages: vi.fn(async () => {}),
          scrollToBottom: vi.fn(),
          startNewContextBlocked: false
        })
      },
      {
        initialProps: {
          topicId: 'A',
          activeNodeId: 'msg-A',
          writeCache: writeCacheA,
          mutate: mutateA
        }
      }
    )

    let pendingStart!: Promise<void>
    act(() => {
      pendingStart = result.current.actions.startNewContext()
    })

    rerender({
      topicId: 'B',
      activeNodeId: 'msg-B',
      writeCache: writeCacheB,
      mutate: mutateB
    })

    const error = new Error('create failed')
    await act(async () => {
      rejectCreate(error)
      await expect(pendingStart).rejects.toBe(error)
    })

    expect(invalidateCache).toHaveBeenCalledWith(['/topics/A/messages', '/topics/A/tree'])
    expect(invalidateCache).not.toHaveBeenCalledWith(['/topics/B/messages', '/topics/B/tree'])
    expect(writeCacheB).not.toHaveBeenCalled()
    expect(mutateB).not.toHaveBeenCalled()
  })
})
