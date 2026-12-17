import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'

import { useTaskRuns } from '../useTaskRuns'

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
