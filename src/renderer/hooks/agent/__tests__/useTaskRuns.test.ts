import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'

import { resolveStillBoundTasks, useTaskConversations, useTaskRuns } from '../useTaskRuns'

vi.unmock('@data/hooks/useDataApi')

afterEach(() => vi.restoreAllMocks())

type RunsQuery = { limit: number; taskId?: string; includeRunId?: string }

/** Serves `total` runs per task, holding a request while `hold` returns a promise. */
function serveRuns(total: number, hold?: (query: RunsQuery) => Promise<void> | undefined) {
  const requests: RunsQuery[] = []
  vi.spyOn(dataApiService, 'get').mockImplementation((async (_path: string, options: { query: RunsQuery }) => {
    requests.push(options.query)
    await hold?.(options.query)
    const count = Math.min(options.query.limit, total)
    return { items: Array.from({ length: count }, (_, i) => ({ id: `${options.query.taskId}-${i}` })), total }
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

  // Catches "Show more" staying on screen with nothing left to load past the 500-run window.
  it('stops offering more runs at the 500-run window', async () => {
    serveRuns(800)
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useTaskRuns({}), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.runs).toHaveLength(50))
    for (let loaded = 100; loaded <= 500; loaded += 50) {
      act(() => result.current.loadMore())
      await waitFor(() => expect(result.current.runs).toHaveLength(loaded))
    }

    expect(result.current.hasMore).toBe(false)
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
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ taskId: 'a', limit: 100, includeRunId: 'old-run' }))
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

describe('resolveStillBoundTasks', () => {
  const task = { id: 'daily', agentId: 'agent' }

  it('skips the read without confirmed tasks', async () => {
    const get = vi.spyOn(dataApiService, 'get')
    expect(await resolveStillBoundTasks('old', [])).toEqual([])
    expect(get).not.toHaveBeenCalled()
  })

  it('excludes moved, unbound, removed and newly added tasks by identity', async () => {
    const staying = { ...task, reuseSessionId: 'old' }
    vi.spyOn(dataApiService, 'get').mockResolvedValue([
      staying,
      { ...task, id: 'moved', reuseSessionId: 'other' },
      { ...task, id: 'unbound', reuseSessionId: null },
      { ...staying, id: 'new' }
    ])
    const confirmed = ['daily', 'moved', 'unbound', 'removed'].map((id) => ({ ...task, id }))
    expect(await resolveStillBoundTasks('old', confirmed)).toEqual([staying])
  })

  it('propagates a failed read instead of returning stale candidates', async () => {
    vi.spyOn(dataApiService, 'get').mockRejectedValue(new Error('offline'))
    await expect(resolveStillBoundTasks('old', [task])).rejects.toThrow('offline')
  })
})
