import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApi, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode, startTransition, Suspense } from 'react'
import { SWRConfig } from 'swr'
import useSWRInfinite from 'swr/infinite'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiError, ErrorCode } from '@shared/data/api/errors'
import type { AgentSessionMessageEntity } from '@shared/data/types/agent'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'

const dataApiMocks = MockUseDataApi

vi.mock('@renderer/data/hooks/useDataApi', async () => (await import('@test-mocks/renderer/useDataApi')).MockUseDataApi)
vi.mock('../useConversationHistoryQuery', async () => ({
  useConversationHistoryQuery: (await import('@test-mocks/renderer/useDataApi')).mockUseInfiniteQuery
}))

const { toAgentSessionUIMessage, useAgentSessionParts } = await import('../useAgentSessionParts')
const { toMessageListItem } = await import('@renderer/components/chat/messages/utils/messageListItem')

function sessionMessageRow(id: string, sessionId = 'session-1'): AgentSessionMessageEntity {
  return {
    id,
    sessionId,
    role: 'user',
    data: { parts: [{ type: 'text', text: id }] },
    searchableText: id,
    status: 'success',
    modelId: null,
    messageSnapshot: null,
    stats: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}

function agentSessionHistoryQueryOptions(sessionId: string) {
  return { params: { sessionId }, query: { deferToolOutputs: true }, limit: 50 } as const
}

function mockAgentSessionPartsDataApi(pages: Array<{ items: AgentSessionMessageEntity[]; nextCursor?: string }> = []) {
  dataApiMocks.useInfiniteQuery.mockReturnValue({
    pages,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    hasNext: false,
    loadNext: vi.fn(),
    refresh: vi.fn(),
    reset: vi.fn(),
    mutate: vi.fn()
  })
  dataApiMocks.useMutation.mockReturnValue({ trigger: vi.fn(), isLoading: false, error: undefined })
}

function mockLiveAgentSessionParts(initialItems: AgentSessionMessageEntity[]) {
  type Pages = Array<{ items: AgentSessionMessageEntity[]; nextCursor?: string }>
  const trigger = vi.fn<(args?: { params: { sessionId: string; messageId: string } }) => Promise<undefined>>(
    async () => undefined
  )
  MockUseDataApiUtils.seedInfiniteQuery(
    '/agent-sessions/:sessionId/messages',
    [{ items: [...initialItems].reverse(), nextCursor: undefined }],
    agentSessionHistoryQueryOptions('session-1')
  )
  MockUseDataApiUtils.mockMutationWithTrigger('DELETE', '/agent-sessions/:sessionId/messages/:messageId', trigger)
  return {
    getIds: (sessionId = 'session-1') =>
      (
        MockUseDataApiUtils.getInfiniteQueryPages(
          '/agent-sessions/:sessionId/messages',
          agentSessionHistoryQueryOptions(sessionId)
        ) ?? []
      )
        .slice()
        .reverse()
        .flatMap((page) => [...page.items].reverse().map((item) => item.id)),
    setItems: (sessionId: string, items: AgentSessionMessageEntity[]) => {
      MockUseDataApiUtils.setInfiniteQueryPages(
        '/agent-sessions/:sessionId/messages',
        [{ items: [...items].reverse(), nextCursor: undefined }] as Pages,
        agentSessionHistoryQueryOptions(sessionId)
      )
    },
    trigger
  }
}

describe('toAgentSessionUIMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    mockAgentSessionPartsDataApi()
  })

  it('projects the flattened agent session message row from data.parts', () => {
    const row = {
      id: 'message-1',
      sessionId: 'session-1',
      role: 'assistant',
      data: {
        parts: [{ type: 'text', text: 'from parts' }],
        importedHistory: { source: 'deepseek', messageId: '2', status: 'FINISHED' }
      },
      searchableText: 'from parts',
      status: 'success',
      modelId: 'anthropic::claude',
      messageSnapshot: {
        id: 'ag1',
        name: 'Agent',
        model: { id: 'claude', name: 'Claude', provider: 'anthropic' }
      },
      stats: { totalTokens: 10 },
      provenance: { source: 'codex', sourceOrder: 2 },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z'
    } as AgentSessionMessageEntity

    expect(toAgentSessionUIMessage(row)).toMatchObject({
      id: 'message-1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'from parts' }],
      metadata: {
        importedHistory: { source: 'deepseek', messageId: '2', status: 'FINISHED' },
        createdAt: '2026-01-01T00:00:00.000Z',
        status: 'success',
        modelId: 'anthropic::claude',
        provenance: { source: 'codex', sourceOrder: 2 },
        messageSnapshot: {
          id: 'ag1',
          name: 'Agent',
          model: { id: 'claude', name: 'Claude', provider: 'anthropic' }
        },
        stats: { totalTokens: 10 }
      }
    })
  })
})

describe('toAgentSessionUIMessage scheduled run reports', () => {
  // Catches a forked report copy losing its marker on the way from the row to the message list.
  it('derives the report snapshot of a forked copy from its data part', () => {
    const scheduledRunReport = { taskId: 'task-1', runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z' }
    const row = sessionMessageRow('report-copy')
    row.data = {
      ...row.data,
      parts: [createScheduledRunReportPart({ ...scheduledRunReport, report: 'PR #12 needs your review.' })]
    }

    const item = toMessageListItem(toAgentSessionUIMessage(row), { topicId: 'session-1' })

    expect(item).toMatchObject({ delivery: undefined, scheduledRunReport })
  })
})

describe('useAgentSessionParts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    mockAgentSessionPartsDataApi()
  })

  it('preserves loaded history and stops automatic pagination after a read error', () => {
    const pages = [{ items: [sessionMessageRow('loaded-message')], nextCursor: 'older-page' }]
    const loadNext = vi.fn()
    const query = {
      pages,
      isLoading: false,
      isRefreshing: false,
      error: undefined as Error | undefined,
      hasNext: true,
      loadNext,
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    }
    dataApiMocks.useInfiniteQuery.mockImplementation(() => query)
    const { result, rerender } = renderHook(() => useAgentSessionParts('session-1'))
    const loadedMessages = result.current.messages

    act(() => result.current.selectAllPagination.start())
    expect(result.current.selectAllPagination.isLoading).toBe(true)
    expect(loadNext).toHaveBeenCalledTimes(1)

    query.isLoading = true
    rerender()
    expect(result.current.isLoading).toBe(true)
    act(() => {
      result.current.loadOlder()
    })
    expect(loadNext).toHaveBeenCalledTimes(1)
    query.isLoading = false
    query.isRefreshing = true
    rerender()
    let accepted = true
    act(() => {
      accepted = result.current.loadOlder()
    })
    expect(accepted).toBe(false)
    expect(loadNext).toHaveBeenCalledTimes(1)
    const readError = new DataApiError(ErrorCode.INVALID_OPERATION, 'Budget exceeded', 400)
    query.error = readError
    query.isRefreshing = false
    rerender()

    expect(result.current.error).toBe(readError)
    expect(result.current.isLoading).toBe(false)
    expect(result.current.messages).toEqual(loadedMessages)
    expect(result.current.messages[0].parts).toEqual([{ type: 'text', text: 'loaded-message' }])
    expect(result.current.hasOlder).toBe(true)
    expect(query.pages[0].nextCursor).toBe('older-page')
    expect(result.current.selectAllPagination.isLoading).toBe(false)
    act(() => {
      accepted = result.current.loadOlder()
      result.current.loadOlder()
    })
    rerender()
    expect(accepted).toBe(false)
    expect(loadNext).toHaveBeenCalledTimes(1)

    expect(query.mutate).not.toHaveBeenCalled()
    query.error = new DataApiError(ErrorCode.TIMEOUT, 'Timeout', 504)
    rerender()
    act(() => {
      accepted = result.current.loadOlder()
    })
    expect(accepted).toBe(true)
    expect(query.mutate).toHaveBeenCalledExactlyOnceWith()
    expect(loadNext).toHaveBeenCalledTimes(1)

    query.error = undefined
    rerender()
    expect(result.current.error).toBeUndefined()
    expect(loadNext).toHaveBeenCalledTimes(1)
    act(() => {
      accepted = result.current.loadOlder()
    })
    expect(accepted).toBe(true)
    expect(loadNext).toHaveBeenCalledTimes(2)
  })

  it('returns false from loadOlder while disabled or loading', () => {
    const loadNext = vi.fn()
    const mutate = vi.fn()
    dataApiMocks.useInfiniteQuery.mockReturnValue({
      pages: [{ items: [sessionMessageRow('msg-1')], nextCursor: 'older' }],
      isLoading: true,
      isRefreshing: false,
      error: undefined,
      hasNext: true,
      loadNext,
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate
    })
    const { result, rerender } = renderHook(({ enabled }) => useAgentSessionParts('session-1', { enabled }), {
      initialProps: { enabled: true }
    })
    expect(result.current.loadOlder()).toBe(false)

    dataApiMocks.useInfiniteQuery.mockReturnValue({
      pages: [{ items: [sessionMessageRow('msg-1')], nextCursor: 'older' }],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: true,
      loadNext,
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate
    })
    rerender({ enabled: false })
    expect(result.current.loadOlder()).toBe(false)
    expect(loadNext).not.toHaveBeenCalled()
    expect(mutate).not.toHaveBeenCalled()
  })

  it('resets page size when switching branches after an oversized older-page failure', async () => {
    type Page = { items: AgentSessionMessageEntity[]; nextCursor?: string }
    let activeBranch: 'A' | 'B' = 'A'
    const budgetError = new DataApiError(ErrorCode.INVALID_OPERATION, 'Budget exceeded', 400)
    const branchTrigger = vi.fn(async () => {
      activeBranch = 'B'
    })
    dataApiMocks.useMutation.mockImplementation((method: string, path: string) => {
      if (method === 'PUT' && path === '/agent-sessions/:sessionId/branch') {
        return { trigger: branchTrigger, isLoading: false, error: undefined }
      }
      return { trigger: vi.fn(), isLoading: false, error: undefined }
    })
    dataApiMocks.useInfiniteQuery.mockImplementation((_path, options) => {
      const swr = useSWRInfinite<Page>(
        (index, previousPageData) => {
          if (previousPageData && !previousPageData.nextCursor) return null
          return ['agent-session-messages', index === 0 ? null : previousPageData?.nextCursor]
        },
        async ([, cursor]) => {
          if (cursor === 'shared-ancestor') throw budgetError
          return {
            items: [sessionMessageRow(activeBranch === 'A' ? 'branch-a-head' : 'branch-b-head')],
            nextCursor: 'shared-ancestor'
          }
        },
        {
          parallel: false,
          revalidateFirstPage: options?.swrOptions?.revalidateFirstPage,
          shouldRetryOnError: false,
          dedupingInterval: 0
        }
      )
      const pages = swr.data ?? []
      const hasNext = Boolean(pages.at(-1)?.nextCursor)
      return {
        pages,
        isLoading: swr.isLoading,
        isRefreshing: swr.isValidating,
        error: swr.error,
        hasNext,
        loadNext: () => {
          if (hasNext) void swr.setSize((s) => s + 1)
        },
        refresh: vi.fn(),
        reset: () => swr.setSize(1),
        mutate: swr.mutate
      }
    })

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(SWRConfig, { value: { provider: () => new Map() } }, children)
    const { result } = renderHook(() => useAgentSessionParts('session-1'), { wrapper })

    try {
      await vi.waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['branch-a-head']))
      expect(result.current.error).toBeUndefined()

      act(() => {
        result.current.loadOlder()
      })
      await vi.waitFor(() => expect(result.current.error).toBe(budgetError))
      expect(result.current.messages.map((m) => m.id)).toEqual(['branch-a-head'])

      await act(async () => {
        await result.current.setActiveBranch('branch-b-head')
      })

      await vi.waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['branch-b-head']))
      expect(result.current.error).toBeUndefined()
      expect(branchTrigger).toHaveBeenCalledWith({
        params: { sessionId: 'session-1' },
        body: { messageId: 'branch-b-head' }
      })
    } finally {
      mockAgentSessionPartsDataApi()
    }
  })

  it('revalidates page 1 when switching branches during load-all mode', async () => {
    type Page = { items: AgentSessionMessageEntity[]; nextCursor?: string }
    let activeBranch: 'A' | 'B' = 'A'
    let releasePage2: ((page: Page) => void) | undefined
    let page2Requests = 0
    const branchTrigger = vi.fn(async () => {
      activeBranch = 'B'
    })
    dataApiMocks.useMutation.mockImplementation((method: string, path: string) => {
      if (method === 'PUT' && path === '/agent-sessions/:sessionId/branch') {
        return { trigger: branchTrigger, isLoading: false, error: undefined }
      }
      return { trigger: vi.fn(), isLoading: false, error: undefined }
    })
    dataApiMocks.useInfiniteQuery.mockImplementation((_path, options) => {
      const swr = useSWRInfinite<Page>(
        (index, previousPageData) => {
          if (previousPageData && !previousPageData.nextCursor) return null
          return ['agent-session-messages-loadall', index === 0 ? null : previousPageData?.nextCursor]
        },
        async ([, cursor]) => {
          if (cursor === 'shared-ancestor') {
            page2Requests += 1
            if (page2Requests === 1) {
              return new Promise<Page>((resolve) => {
                releasePage2 = resolve
              })
            }
            return { items: [sessionMessageRow('older-shared')], nextCursor: undefined }
          }
          return {
            items: [sessionMessageRow(activeBranch === 'A' ? 'branch-a-head' : 'branch-b-head')],
            nextCursor: 'shared-ancestor'
          }
        },
        {
          parallel: false,
          revalidateFirstPage: options?.swrOptions?.revalidateFirstPage,
          shouldRetryOnError: false,
          dedupingInterval: 0
        }
      )
      const pages = swr.data ?? []
      const hasNext = Boolean(pages.at(-1)?.nextCursor)
      return {
        pages,
        isLoading: swr.isLoading,
        isRefreshing: swr.isValidating,
        error: swr.error,
        hasNext,
        loadNext: () => {
          if (hasNext) void swr.setSize((s) => s + 1)
        },
        refresh: vi.fn(),
        reset: () => swr.setSize(1),
        mutate: swr.mutate
      }
    })

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(SWRConfig, { value: { provider: () => new Map() } }, children)
    const { result } = renderHook(() => useAgentSessionParts('session-1'), { wrapper })

    try {
      await vi.waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['branch-a-head']))

      act(() => {
        result.current.selectAllPagination.start()
      })
      await vi.waitFor(() => expect(releasePage2).toBeDefined())
      expect(result.current.selectAllPagination.isLoading).toBe(true)

      let switching!: Promise<void>
      act(() => {
        switching = result.current.setActiveBranch('branch-b-head')
      })
      await act(async () => {
        releasePage2?.({ items: [sessionMessageRow('older-shared')], nextCursor: undefined })
        await switching
      })

      await vi.waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['branch-b-head']))
      expect(result.current.selectAllPagination.isLoading).toBe(false)
    } finally {
      mockAgentSessionPartsDataApi()
    }
  })

  it('preserves loaded multi-page context when switching branches in healthy state', async () => {
    type Page = { items: AgentSessionMessageEntity[]; nextCursor?: string }
    let activeBranch: 'A' | 'B' = 'A'
    const resetSpy = vi.fn()
    const branchTrigger = vi.fn(async () => {
      activeBranch = 'B'
    })
    dataApiMocks.useMutation.mockImplementation((method: string, path: string) => {
      if (method === 'PUT' && path === '/agent-sessions/:sessionId/branch') {
        return { trigger: branchTrigger, isLoading: false, error: undefined }
      }
      return { trigger: vi.fn(), isLoading: false, error: undefined }
    })
    dataApiMocks.useInfiniteQuery.mockImplementation((_path, options) => {
      const swr = useSWRInfinite<Page>(
        (index, previousPageData) => {
          if (previousPageData && !previousPageData.nextCursor) return null
          return ['agent-session-messages-healthy-branch', index === 0 ? null : previousPageData?.nextCursor]
        },
        async ([, cursor]) => {
          if (cursor === 'page-2') {
            return {
              items: [sessionMessageRow(activeBranch === 'A' ? 'branch-a-sibling' : 'branch-b-sibling')],
              nextCursor: undefined
            }
          }
          return {
            items: [sessionMessageRow(activeBranch === 'A' ? 'branch-a-new' : 'branch-b-new')],
            nextCursor: 'page-2'
          }
        },
        {
          parallel: false,
          revalidateFirstPage: options?.swrOptions?.revalidateFirstPage,
          shouldRetryOnError: false,
          dedupingInterval: 0
        }
      )
      const pages = swr.data ?? []
      const hasNext = Boolean(pages.at(-1)?.nextCursor)
      return {
        pages,
        isLoading: swr.isLoading,
        isRefreshing: swr.isValidating,
        error: swr.error,
        hasNext,
        loadNext: () => {
          if (hasNext) void swr.setSize((s) => s + 1)
        },
        refresh: vi.fn(),
        reset: () => {
          resetSpy()
          return swr.setSize(1)
        },
        mutate: swr.mutate
      }
    })

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(SWRConfig, { value: { provider: () => new Map() } }, children)
    const { result } = renderHook(() => useAgentSessionParts('session-1'), { wrapper })

    try {
      await vi.waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['branch-a-new']))

      act(() => {
        result.current.loadOlder()
      })
      await vi.waitFor(() =>
        expect(result.current.messages.map((m) => m.id)).toEqual(['branch-a-sibling', 'branch-a-new'])
      )
      expect(result.current.error).toBeUndefined()

      await act(async () => {
        await result.current.setActiveBranch('branch-b-sibling')
      })

      await vi.waitFor(() =>
        expect(result.current.messages.map((m) => m.id)).toEqual(['branch-b-sibling', 'branch-b-new'])
      )
      expect(resetSpy).not.toHaveBeenCalled()
      expect(branchTrigger).toHaveBeenCalledWith({
        params: { sessionId: 'session-1' },
        body: { messageId: 'branch-b-sibling' }
      })
    } finally {
      mockAgentSessionPartsDataApi()
    }
  })

  it('keeps the selected branch when reservations for another branch arrive late', async () => {
    const selected = { ...sessionMessageRow('selected-user'), siblings: ['old-user', 'selected-user'] }
    mockLiveAgentSessionParts([selected])
    const { result } = renderHook(() => useAgentSessionParts('session-1'))
    await act(() => result.current.revalidate())
    expect(result.current.messages.map((message) => message.id)).toEqual(['selected-user'])
    expect(result.current.getMessageSiblings('selected-user')).toEqual({
      group: [{ id: 'old-user' }, { id: 'selected-user' }],
      activeIndex: 1
    })
  })

  it('keeps a newer reply when revalidation has already replaced the edited tail', async () => {
    mockLiveAgentSessionParts([
      sessionMessageRow('earlier-user'),
      sessionMessageRow('new-user'),
      {
        ...sessionMessageRow('new-answer'),
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'Already streaming' }] }
      }
    ])
    const { result } = renderHook(() => useAgentSessionParts('session-1'))
    await act(() => result.current.revalidate())
    expect(result.current.messages.map((message) => message.id)).toEqual(['earlier-user', 'new-user', 'new-answer'])
    expect(result.current.messages[2].parts).toEqual([{ type: 'text', text: 'Already streaming' }])
  })

  it('updates message content after revalidation', () => {
    const originalRow = {
      id: 'message-1',
      sessionId: 'session-1',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'original' }] },
      searchableText: 'original',
      status: 'success',
      modelId: null,
      messageSnapshot: null,
      stats: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z'
    } as AgentSessionMessageEntity
    mockAgentSessionPartsDataApi([{ items: [originalRow] }])

    const { result, rerender } = renderHook(() => useAgentSessionParts('session-1'))
    const revalidatedRow = {
      ...originalRow,
      data: { parts: [{ type: 'text', text: 'original' }] }
    } as AgentSessionMessageEntity
    mockAgentSessionPartsDataApi([{ items: [revalidatedRow] }])
    rerender()

    const updatedRow = {
      ...revalidatedRow,
      data: { parts: [{ type: 'text', text: 'updated' }] },
      updatedAt: '2026-01-01T00:00:02.000Z'
    } as AgentSessionMessageEntity
    mockAgentSessionPartsDataApi([{ items: [updatedRow] }])
    rerender()
    expect(result.current.messages[0].parts).toEqual([{ type: 'text', text: 'updated' }])
  })

  it('does not let a stale session refresh replace the current session projection cache', async () => {
    const rowFor = (sessionId: string, text: string): AgentSessionMessageEntity => ({
      id: `message-${sessionId}`,
      sessionId,
      role: 'assistant',
      data: { parts: [{ type: 'text', text }] },
      searchableText: text,
      status: 'success',
      modelId: null,
      messageSnapshot: null,
      stats: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z'
    })
    const sessionOneRow = rowFor('session-1', 'one')
    const sessionTwoRow = rowFor('session-2', 'two')
    let resolveSessionOneRefresh!: (pages: Array<{ items: AgentSessionMessageEntity[] }>) => void
    const sessionOneMutate = vi.fn(
      () =>
        new Promise<Array<{ items: AgentSessionMessageEntity[] }>>((resolve) => {
          resolveSessionOneRefresh = resolve
        })
    )
    const sessionTwoMutate = vi.fn()
    dataApiMocks.useInfiniteQuery.mockImplementation((_path, config) => {
      const sessionId = (config as { params?: { sessionId?: string } } | undefined)?.params?.sessionId
      const isSessionOne = sessionId === 'session-1'
      return {
        pages: [{ items: [isSessionOne ? sessionOneRow : sessionTwoRow] }],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: isSessionOne ? sessionOneMutate : sessionTwoMutate,
        reset: vi.fn(),
        mutate: vi.fn()
      }
    })

    const { result, rerender } = renderHook(({ sessionId }) => useAgentSessionParts(sessionId), {
      initialProps: { sessionId: 'session-1' }
    })
    let staleRefresh!: Promise<unknown>
    act(() => {
      staleRefresh = result.current.refresh()
    })

    rerender({ sessionId: 'session-2' })

    await act(async () => {
      resolveSessionOneRefresh([{ items: [rowFor('session-1', 'refreshed one')] }])
      await staleRefresh
    })
    rerender({ sessionId: 'session-2' })
    expect(result.current.messages[0].id).toBe('message-session-2')
  })

  it('labels a runtime-started message from the live turn-origin cache', () => {
    // The persisted row carries nothing that explains the turn; the badge reads the session cache.
    const row = {
      id: 'message-1',
      sessionId: 'session-1',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'Round work' }] },
      searchableText: '',
      status: 'success',
      modelId: null,
      messageSnapshot: null,
      stats: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    } as AgentSessionMessageEntity
    mockAgentSessionPartsDataApi([{ items: [row] }])
    MockUseCacheUtils.setSharedCacheValue('agent.session.turn_origin.session-1.message-1', {
      kind: 'goal-round',
      round: 2
    })

    const { result } = renderHook(() => useAgentSessionParts('session-1'))

    expect(result.current.messages[0].metadata?.turnOrigin).toEqual({ kind: 'goal-round', round: 2 })
  })

  it('replaces a settled message after source retraction without retaining its old body', () => {
    const row = sessionMessageRow('message-1')
    row.role = 'assistant'
    const other = sessionMessageRow('message-2')
    mockAgentSessionPartsDataApi([{ items: [other, row] }])
    const { result, rerender } = renderHook(() => useAgentSessionParts('session-1'))
    const unchanged = result.current.messages[1]
    const updated = { ...row, updatedAt: '2026-01-01T00:00:01.000Z', data: { parts: [] } }
    mockAgentSessionPartsDataApi([{ items: [other, updated] }])
    rerender()
    expect(result.current.messages[0].parts).toEqual([])
    expect(result.current.persistedPartsByMessageId[row.id]).toEqual([])
    expect(result.current.messages[1]).toBe(unchanged)
  })

  it('drops a successfully deleted message from the visible infinite list without remounting', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-keep'), sessionMessageRow('message-delete')])
    const { result } = renderHook(() => useAgentSessionParts('session-1'))

    expect(result.current.messages.map((message) => message.id)).toEqual(['message-keep', 'message-delete'])

    await act(async () => {
      await result.current.deleteMessage('message-delete')
    })

    expect(live.trigger).toHaveBeenCalledOnce()
    expect(live.trigger).toHaveBeenCalledWith({
      params: { sessionId: 'session-1', messageId: 'message-delete' }
    })
    expect(live.getIds()).toEqual(['message-keep'])
    expect(result.current.messages.map((message) => message.id)).toEqual(['message-keep'])
  })

  it('keeps the row in the visible list when DELETE fails', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1')])
    live.trigger.mockRejectedValueOnce(new Error('delete failed'))
    const { result, rerender } = renderHook(() => useAgentSessionParts('session-1'))

    await expect(
      act(async () => {
        await result.current.deleteMessage('message-1')
      })
    ).rejects.toThrow('delete failed')
    rerender()

    expect(live.trigger).toHaveBeenCalledOnce()
    expect(live.getIds()).toEqual(['message-1'])
    expect(result.current.messages.map((message) => message.id)).toEqual(['message-1'])
  })

  it('does not send another DELETE for an id already removed from the local list', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1'), sessionMessageRow('message-2')])
    const { result, rerender } = renderHook(() => useAgentSessionParts('session-1'))

    await act(async () => {
      await result.current.deleteMessage('message-1')
    })
    rerender()
    await act(async () => {
      await result.current.deleteMessage('message-1')
    })

    expect(live.trigger).toHaveBeenCalledOnce()
    expect(live.getIds()).toEqual(['message-2'])
  })

  it('allows a recreated message to be deleted after leaving and returning to its session', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1')])
    live.setItems('session-2', [sessionMessageRow('message-2', 'session-2')])
    const { result, rerender } = renderHook(({ sessionId }) => useAgentSessionParts(sessionId), {
      initialProps: { sessionId: 'session-1' }
    })

    await act(async () => {
      await result.current.deleteMessage('message-1')
    })
    rerender({ sessionId: 'session-2' })
    live.setItems('session-1', [sessionMessageRow('message-1')])
    rerender({ sessionId: 'session-1' })
    await act(async () => {
      await result.current.deleteMessage('message-1')
    })

    expect(live.trigger).toHaveBeenCalledTimes(2)
    expect(live.trigger).toHaveBeenLastCalledWith({
      params: { sessionId: 'session-1', messageId: 'message-1' }
    })
  })

  it('preserves committed deletion state when an alternate session render is interrupted', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1')])
    live.setItems('session-2', [sessionMessageRow('message-2', 'session-2')])
    const never = new Promise<never>(() => undefined)
    const SuspenseWrapper = ({ children }: { children: ReactNode }) =>
      createElement(Suspense, { fallback: null }, children)
    const { result, rerender } = renderHook(
      ({ sessionId, shouldSuspend }) => {
        const parts = useAgentSessionParts(sessionId)
        if (shouldSuspend) throw never
        return parts
      },
      {
        wrapper: SuspenseWrapper,
        initialProps: { sessionId: 'session-1', shouldSuspend: false }
      }
    )

    await act(async () => {
      await result.current.deleteMessage('message-1')
    })
    act(() => {
      startTransition(() => rerender({ sessionId: 'session-2', shouldSuspend: true }))
    })
    act(() => {
      live.setItems('session-1', [sessionMessageRow('message-1')])
    })
    rerender({ sessionId: 'session-1', shouldSuspend: false })

    await act(async () => {
      await result.current.deleteMessage('message-1')
    })

    expect(live.trigger).toHaveBeenCalledOnce()
    expect(live.getIds('session-1')).toEqual([])
  })

  it('does not send a second DELETE while the first request is in flight', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1')])
    let resolveDelete!: () => void
    live.trigger.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = () => resolve(undefined)
        })
    )
    const { result } = renderHook(() => useAgentSessionParts('session-1'))

    let firstDelete!: Promise<void>
    let duplicateDelete!: Promise<void>
    act(() => {
      firstDelete = result.current.deleteMessage('message-1')
      duplicateDelete = result.current.deleteMessage('message-1')
    })
    expect(live.trigger).toHaveBeenCalledOnce()
    await act(async () => {
      resolveDelete()
      await Promise.all([firstDelete, duplicateDelete])
    })

    expect(live.getIds()).toEqual([])
  })

  it('shares an in-flight DELETE failure with duplicate callers', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1')])
    let rejectDelete!: (error: Error) => void
    live.trigger.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectDelete = reject
        })
    )
    const { result } = renderHook(() => useAgentSessionParts('session-1'))

    let firstDelete!: Promise<void>
    let duplicateDelete!: Promise<void>
    act(() => {
      firstDelete = result.current.deleteMessage('message-1')
      duplicateDelete = result.current.deleteMessage('message-1')
    })

    let outcomes!: PromiseSettledResult<void>[]
    await act(async () => {
      rejectDelete(new Error('delete failed'))
      outcomes = await Promise.allSettled([firstDelete, duplicateDelete])
    })

    expect(outcomes).toEqual([
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: 'delete failed' }) }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: 'delete failed' }) })
    ])
    expect(live.trigger).toHaveBeenCalledOnce()
    expect(live.getIds()).toEqual(['message-1'])
  })

  it('keeps concurrent DELETE outcomes isolated across different message ids', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1'), sessionMessageRow('message-2')])
    let rejectFirstDelete!: (error: Error) => void
    live.trigger
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirstDelete = reject
          })
      )
      .mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => useAgentSessionParts('session-1'))

    let firstDelete!: Promise<void>
    let secondDelete!: Promise<void>
    act(() => {
      firstDelete = result.current.deleteMessage('message-1')
      secondDelete = result.current.deleteMessage('message-2')
    })
    expect(live.trigger).toHaveBeenCalledOnce()

    let outcomes!: PromiseSettledResult<void>[]
    await act(async () => {
      rejectFirstDelete(new Error('first delete failed'))
      outcomes = await Promise.allSettled([firstDelete, secondDelete])
    })

    expect(outcomes).toEqual([
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ message: 'first delete failed' })
      }),
      expect.objectContaining({ status: 'fulfilled' })
    ])
    expect(live.trigger).toHaveBeenCalledTimes(2)
    expect(live.getIds()).toEqual(['message-1'])
  })

  it('refreshes the initiating session when a queued delete runs after selection changes', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1'), sessionMessageRow('message-2')])
    live.setItems('session-2', [sessionMessageRow('message-3', 'session-2')])
    let resolveFirstDelete!: () => void
    live.trigger
      .mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            resolveFirstDelete = () => resolve(undefined)
          })
      )
      .mockResolvedValueOnce(undefined)
    const { result, rerender } = renderHook(({ sessionId }) => useAgentSessionParts(sessionId), {
      initialProps: { sessionId: 'session-1' }
    })

    let firstDelete!: Promise<void>
    let queuedDelete!: Promise<void>
    act(() => {
      firstDelete = result.current.deleteMessage('message-1')
      queuedDelete = result.current.deleteMessage('message-2')
    })
    rerender({ sessionId: 'session-2' })

    await act(async () => {
      resolveFirstDelete()
      await Promise.all([firstDelete, queuedDelete])
    })

    const queuedArgs = live.trigger.mock.calls[1]?.[0]
    const latestRefresh = dataApiMocks.useMutation.mock.calls.findLast(([method]) => method === 'DELETE')?.[2]
      ?.refresh as ((context: { args: typeof queuedArgs; result: undefined }) => string[]) | undefined
    const refreshedPaths =
      typeof latestRefresh === 'function' ? latestRefresh({ args: queuedArgs, result: undefined }) : latestRefresh
    expect(refreshedPaths).toEqual(['/agent-sessions/session-1/messages'])
  })

  it('does not let a pending delete from another session block the current session', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1')])
    live.setItems('session-2', [sessionMessageRow('message-2', 'session-2')])
    let resolveSessionOneDelete!: () => void
    live.trigger
      .mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            resolveSessionOneDelete = () => resolve(undefined)
          })
      )
      .mockResolvedValueOnce(undefined)
    const { result, rerender } = renderHook(({ sessionId }) => useAgentSessionParts(sessionId), {
      initialProps: { sessionId: 'session-1' }
    })

    let sessionOneDelete!: Promise<void>
    act(() => {
      sessionOneDelete = result.current.deleteMessage('message-1')
    })
    rerender({ sessionId: 'session-2' })
    let sessionTwoDelete!: Promise<void>
    act(() => {
      sessionTwoDelete = result.current.deleteMessage('message-2')
    })
    const sessionTwoDeleteStartedBeforeSessionOneSettled = live.trigger.mock.calls.length === 2

    await act(async () => {
      resolveSessionOneDelete()
      await Promise.all([sessionOneDelete, sessionTwoDelete])
    })

    expect(sessionTwoDeleteStartedBeforeSessionOneSettled).toBe(true)
    expect(live.getIds('session-1')).toEqual([])
    expect(live.getIds('session-2')).toEqual([])
  })

  it('applies a late DELETE success to the session where deletion began', async () => {
    const live = mockLiveAgentSessionParts([sessionMessageRow('message-1')])
    live.setItems('session-2', [sessionMessageRow('message-2', 'session-2')])
    let resolveDelete!: () => void
    live.trigger.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveDelete = () => resolve(undefined)
        })
    )

    const { result, rerender } = renderHook(({ sessionId }) => useAgentSessionParts(sessionId), {
      initialProps: { sessionId: 'session-1' }
    })
    let pendingDelete!: Promise<void>
    act(() => {
      pendingDelete = result.current.deleteMessage('message-1')
    })

    rerender({ sessionId: 'session-2' })
    await act(async () => {
      resolveDelete()
      await pendingDelete
    })

    expect(live.getIds('session-1')).toEqual([])
    expect(live.getIds('session-2')).toEqual(['message-2'])
  })
})
