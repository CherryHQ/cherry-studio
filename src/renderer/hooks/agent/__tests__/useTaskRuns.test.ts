import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'

import { useTaskConversations, useTaskRuns } from '../useTaskRuns'

vi.unmock('@data/hooks/useDataApi')

afterEach(() => vi.restoreAllMocks())

type RunsQuery = { limit: number; page?: number; taskId?: string; includeRunId?: string }

/** Serves `total` runs per task, holding a request while `hold` returns a promise. */
function serveRuns(total: number, hold?: (query: RunsQuery) => Promise<void> | undefined) {
  const requests: RunsQuery[] = []
  vi.spyOn(dataApiService, 'get').mockImplementation((async (_path: string, options: { query: RunsQuery }) => {
    requests.push(options.query)
    await hold?.(options.query)
    const start = ((options.query.page ?? 1) - 1) * options.query.limit
    const count = Math.max(0, Math.min(options.query.limit, total - start))
    return {
      items: Array.from({ length: count }, (_, i) => ({ id: `${options.query.taskId}-${start + i}` })),
      total,
      page: options.query.page ?? 1
    }
  }) as never)
  return requests
}

describe('useTaskRuns', () => {
  // Catches the previous task's runs showing, and staying after a failed read, under the next task.
  it("shows none of the previous task's runs while the next task's load", async () => {
    let release = () => {}
    serveRuns(3, (query) => (query.taskId === 'b' ? new Promise<void>((resolve) => (release = resolve)) : undefined))
    const { Wrapper } = createSWRTestWrapper()
    const { result, rerender } = renderHook(({ taskId }) => useTaskRuns({ taskId }), {
      wrapper: Wrapper,
      initialProps: { taskId: 'a' }
    })
    await waitFor(() => expect(result.current.runs).toHaveLength(3))

    rerender({ taskId: 'b' })
    expect(result.current.runs).toEqual([])
    act(() => release())
    await waitFor(() => expect(result.current.runs[0]).toEqual({ id: 'b-0' }))
  })

  // Catches a long list's widened window carrying over to the next task.
  it('starts another task at the first page', async () => {
    const requests = serveRuns(200)
    const { Wrapper } = createSWRTestWrapper()
    const { result, rerender } = renderHook(({ taskId }) => useTaskRuns({ taskId }), {
      wrapper: Wrapper,
      initialProps: { taskId: 'a' }
    })
    await waitFor(() => expect(result.current.runs).toHaveLength(50))
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(100))

    rerender({ taskId: 'b' })
    await waitFor(() => expect(result.current.runs[0]).toEqual({ id: 'b-0' }))
    expect(result.current.runs).toHaveLength(50)
    expect(requests.at(-1)).toMatchObject({ taskId: 'b', limit: 50 })
  })

  // Catches the 501st audit entry becoming unreachable.
  it('loads every run beyond the endpoint page limit', async () => {
    const requests = serveRuns(501)
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useTaskRuns({}), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.runs).toHaveLength(50))
    for (let loaded = 100; loaded <= 500; loaded += 50) {
      act(() => result.current.loadMore())
      await waitFor(() => expect(result.current.runs).toHaveLength(loaded))
    }

    expect(result.current.hasMore).toBe(true)
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(501))
    expect(new Set(result.current.runs.map((run) => run.id)).size).toBe(501)
    expect(result.current.runs.at(-1)).toEqual({ id: 'undefined-500' })
    expect(result.current.hasMore).toBe(false)
    expect(requests.map((query) => query.page)).toEqual(Array.from({ length: 11 }, (_, i) => i + 1))
    expect(requests.every((query) => query.limit <= 500)).toBe(true)
  })

  it('keeps loaded runs and retries a failed later page', async () => {
    let fail = true
    serveRuns(51, async (query) => {
      if (query.page === 2 && fail) throw new Error('Temporarily unavailable')
    })
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useTaskRuns({}), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.runs).toHaveLength(50))
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.error?.message).toBe('Temporarily unavailable'))
    expect(result.current.runs).toHaveLength(50)
    expect(result.current.hasMore).toBe(true)
    fail = false
    await act(async () => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(51))
    expect(result.current.error).toBeUndefined()
    expect(result.current.hasMore).toBe(false)
  })

  it('refreshes all loaded pages when a new run shifts the page boundary', async () => {
    let newest = 100
    vi.spyOn(dataApiService, 'get').mockImplementation((async (_path: string, { query }: { query: RunsQuery }) => {
      const start = ((query.page ?? 1) - 1) * query.limit
      return {
        items: Array.from({ length: Math.min(query.limit, newest - start) }, (_, i) => ({ id: newest - start - i })),
        total: newest,
        page: query.page
      }
    }) as never)
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useTaskRuns({}), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.runs).toHaveLength(50))
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(100))
    newest = 101
    await act(async () => {
      await result.current.refetch()
    })
    expect(result.current.runs.map((run) => run.id)).toEqual(Array.from({ length: 100 }, (_, i) => 101 - i))
    expect(result.current.hasMore).toBe(true)
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(101))
    expect(result.current.runs.at(-1)?.id).toBe(1)
  })

  it('defers a new focus until the expanded history is restored', async () => {
    let release: (() => void) | undefined
    vi.spyOn(dataApiService, 'get').mockImplementation((async (_path: string, { query }: { query: RunsQuery }) => {
      if (query.includeRunId === '124' && query.page === 2) {
        await new Promise<void>((resolve) => (release = resolve))
      }
      const items = Array.from({ length: 50 }, (_, i) => ({ id: String((query.page! - 1) * 50 + i) }))
      if (query.page === 1 && query.includeRunId) items.push({ id: query.includeRunId })
      return { items, total: 150, page: query.page }
    }) as never)
    const { Wrapper } = createSWRTestWrapper()
    const { result, rerender } = renderHook(({ includeRunId }) => useTaskRuns({ taskId: 'a', includeRunId }), {
      wrapper: Wrapper,
      initialProps: { includeRunId: '124' }
    })
    await waitFor(() => expect(result.current.runs).toHaveLength(51))
    rerender({ includeRunId: '125' })
    await waitFor(() => expect(result.current.runs.at(-1)?.id).toBe('125'))
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(101))
    expect(result.current.runs.map((run) => run.id)).toEqual([
      ...Array.from({ length: 100 }, (_, i) => String(i)),
      '125'
    ])
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(150))
    expect(result.current.runs[125]?.id).toBe('125')
    rerender({ includeRunId: '124' })
    await waitFor(() => expect(release).toBeDefined())
    // The row scrolls into view on mount. Inserting more pages above it would push it out of view.
    expect(result.current.runs.some((run) => run.id === '124')).toBe(false)
    act(() => release?.())
    await waitFor(() => expect(result.current.runs).toHaveLength(150))
    expect(result.current.runs.map((run) => run.id)).toEqual(Array.from({ length: 150 }, (_, i) => String(i)))
    expect(result.current.hasMore).toBe(false)
  })

  it('refreshes a previously visited task even within the deduplication interval', async () => {
    let newest = 1
    vi.spyOn(dataApiService, 'get').mockImplementation((async (_path: string, { query }: { query: RunsQuery }) => ({
      items: [{ id: `${query.taskId}-${newest}` }],
      total: 1,
      page: 1
    })) as never)
    const { Wrapper } = createSWRTestWrapper()
    const { result, rerender } = renderHook(({ taskId }) => useTaskRuns({ taskId }), {
      wrapper: Wrapper,
      initialProps: { taskId: 'a' }
    })
    await waitFor(() => expect(result.current.runs[0]?.id).toBe('a-1'))
    rerender({ taskId: 'b' })
    await waitFor(() => expect(result.current.runs[0]?.id).toBe('b-1'))
    newest = 2
    rerender({ taskId: 'a' })
    await waitFor(() => expect(result.current.runs[0]?.id).toBe('a-2'))
  })

  it.each(['insert while away', 'insert while active', 'mark read'])(
    'refreshes hidden pages after %s',
    async (state) => {
      let newest = 100
      let unread = true
      vi.spyOn(dataApiService, 'get').mockImplementation((async (_path: string, { query }: { query: RunsQuery }) => {
        const start = ((query.page ?? 1) - 1) * query.limit
        return {
          items: Array.from({ length: Math.min(query.limit, newest - start) }, (_, i) => ({
            id: newest - start - i,
            unread
          })),
          total: newest,
          page: query.page
        }
      }) as never)
      const { Wrapper } = createSWRTestWrapper()
      const { result, rerender } = renderHook(({ taskId }) => useTaskRuns({ taskId }), {
        wrapper: Wrapper,
        initialProps: { taskId: 'a' }
      })
      await waitFor(() => expect(result.current.runs).toHaveLength(50))
      act(() => result.current.loadMore())
      await waitFor(() => expect(result.current.runs).toHaveLength(100))
      rerender({ taskId: 'b' })
      await waitFor(() => expect(result.current.runs).toHaveLength(50))
      act(() => result.current.loadMore())
      await waitFor(() => expect(result.current.runs).toHaveLength(100))
      if (state === 'insert while away') newest = 101
      rerender({ taskId: 'a' })
      await waitFor(() => expect(result.current.runs).toHaveLength(50))
      if (state !== 'insert while away') {
        if (state === 'mark read') unread = false
        else newest = 101
        await act(async () => {
          await result.current.refetch()
        })
      }
      await waitFor(() => expect(result.current.runs[0]?.id).toBe(newest))
      act(() => result.current.loadMore())
      await waitFor(() => expect(result.current.runs).toHaveLength(100))
      if (state === 'mark read') {
        expect(result.current.runs.at(-1)?.unread).toBe(false)
        return
      }
      expect(result.current.runs.map((run) => run.id)).toEqual(Array.from({ length: 100 }, (_, i) => 101 - i))
      act(() => result.current.loadMore())
      await waitFor(() => expect(result.current.runs).toHaveLength(101))
      expect(result.current.runs.at(-1)?.id).toBe(1)
      expect(result.current.hasMore).toBe(false)
    }
  )

  it('reports loading while an existing page refreshes', async () => {
    let release: (() => void) | undefined
    let refreshing = false
    serveRuns(100, () =>
      refreshing
        ? new Promise<void>((resolve) => {
            release = resolve
          })
        : undefined
    )
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useTaskRuns({}), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.runs).toHaveLength(50))
    refreshing = true
    let refresh: Promise<unknown> | undefined
    act(() => {
      refresh = result.current.refetch()
    })
    await waitFor(() => expect(release).toBeDefined())
    expect(result.current.isLoading).toBe(true)
    refreshing = false
    await act(async () => {
      release?.()
      await refresh
    })
    expect(result.current.isLoading).toBe(false)
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(100))
  })

  it('forwards includeRunId without resetting pagination', async () => {
    const requests = serveRuns(200)
    const { Wrapper } = createSWRTestWrapper()
    const { result, rerender } = renderHook(
      ({ taskId, includeRunId }: { taskId?: string; includeRunId?: string }) => useTaskRuns({ taskId, includeRunId }),
      { wrapper: Wrapper, initialProps: { taskId: 'a', includeRunId: undefined as string | undefined } }
    )
    await waitFor(() => expect(result.current.runs).toHaveLength(50))
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.runs).toHaveLength(100))

    rerender({ taskId: 'a', includeRunId: 'old-run' })
    await waitFor(() =>
      expect(requests.at(-1)).toMatchObject({ taskId: 'a', page: 2, limit: 50, includeRunId: 'old-run' })
    )
  })
})

describe('useTaskConversations', () => {
  it('prefers an active run over a queued run and coalesces multiple subscribers on data change', async () => {
    const task = {
      id: 'daily',
      agentId: 'agent',
      name: 'Daily report',
      prompt: 'Report',
      trigger: { kind: 'cron', expr: '0 9 * * *' },
      timeoutMinutes: 10,
      workspace: { type: 'system' },
      reuseSession: true,
      reuseSessionId: 'conv-1',
      nextRun: '2026-12-17T09:00:00Z',
      enabled: true,
      status: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z'
    }
    const attention = {
      unread: [],
      running: [
        { taskId: 'daily', startedAt: null },
        { taskId: 'daily', startedAt: '2026-12-16T09:55:00Z' }
      ]
    }
    const getCalls: string[] = []
    vi.spyOn(dataApiService, 'get').mockImplementation((async (path: string) => {
      getCalls.push(path)
      if (path === '/agent-task-conversations') return [task, { ...task, id: 'weekly', name: 'Weekly report' }]
      if (path === '/agent-task-runs/attention') return attention
      return undefined
    }) as never)

    const listeners = new Map<string, Set<(effects: DataApiDataChangeEffect[]) => void>>()
    vi.spyOn(dataApiService, 'onDataChanged').mockImplementation(((endpoints, cb) => {
      for (const endpoint of endpoints) {
        const set = listeners.get(endpoint) ?? new Set()
        set.add(cb)
        listeners.set(endpoint, set)
      }
      return () => {
        for (const endpoint of endpoints) listeners.get(endpoint)?.delete(cb)
      }
    }) as never)

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(
      () => ({ first: useTaskConversations(), second: useTaskConversations(), disabled: useTaskConversations(false) }),
      { wrapper: Wrapper }
    )

    await waitFor(() => {
      expect(result.current.first.get('conv-1')?.map(({ task: item }) => item.id)).toEqual(['daily', 'weekly'])
      expect(result.current.first.get('conv-1')?.[0]?.run).toEqual({
        taskId: 'daily',
        startedAt: '2026-12-16T09:55:00Z'
      })
    })
    expect(result.current.disabled.size).toBe(0)

    getCalls.length = 0
    await act(async () => {
      const effect: DataApiDataChangeEffect = { endpoint: '/agent-task-runs/attention' }
      for (const cb of listeners.get('/agent-task-runs/attention') ?? []) cb([effect])
      await Promise.resolve()
    })

    expect(getCalls.filter((path) => path === '/agent-task-runs/attention')).toHaveLength(1)
  })
})
