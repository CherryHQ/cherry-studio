import { useEffect, useMemo, useState } from 'react'
import useSWRInfinite from 'swr/infinite'

import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import type { ResponseForPath } from '@shared/data/api/paths'
import type {
  AgentTaskRunAttention,
  ListAgentTaskRunsQuery,
  ScheduledTaskEntity
} from '@shared/data/api/schemas/agents'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

const RUNS_PAGE_SIZE = 50
const pendingRefreshes = new Map<string, () => void>()

function coalesceRefresh(key: string, refetch: () => void): void {
  const scheduled = pendingRefreshes.has(key)
  pendingRefreshes.set(key, refetch)
  if (scheduled) return
  queueMicrotask(() => {
    const latest = pendingRefreshes.get(key)
    pendingRefreshes.delete(key)
    latest?.()
  })
}

/** Runs across tasks, or of one task, newest first; `loadMore` appends an offset page. */
export function useTaskRuns(options: {
  filter?: AgentTaskRunFilter
  taskId?: string
  includeRunId?: string
  enabled?: boolean
}) {
  const scope = `${options.filter ?? 'all'}:${options.taskId ?? ''}`
  const [window, setWindow] = useState({ scope, pages: 1 })
  const pageCount = window.scope === scope ? window.pages : 1
  type RunsPage = ResponseForPath<'/agent-task-runs', 'GET'>
  const { data, error, isValidating, mutate, setSize, size } = useSWRInfinite(
    (index: number, previous: RunsPage | null) => {
      if (options.enabled === false || (previous && index * RUNS_PAGE_SIZE >= previous.total)) return null
      return [
        '/agent-task-runs',
        {
          page: index + 1,
          limit: RUNS_PAGE_SIZE,
          ...(options.filter && options.filter !== 'all' ? { filter: options.filter } : {}),
          ...(options.taskId ? { taskId: options.taskId } : {}),
          ...(options.includeRunId ? { includeRunId: options.includeRunId } : {})
        }
      ] as const
    },
    ([path, query]: readonly ['/agent-task-runs', ListAgentTaskRunsQuery]) => dataApiService.get(path, { query }),
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      dedupingInterval: 5000,
      shouldRetryOnError: false,
      keepPreviousData: false,
      revalidateFirstPage: false
    }
  )
  useEffect(() => {
    if (size !== pageCount) void setSize(pageCount)
  }, [setSize, size, pageCount, scope, options.includeRunId])
  // Reading a run's notification, or opening its report conversation, clears its unread flag.
  useDataChange('/agent-task-runs', () => void mutate())
  useDataChange('/notifications', () => void mutate())
  const runs = useMemo(() => {
    const pages = data?.slice(0, pageCount) ?? []
    const ordered = new Map(
      pages.flatMap((page) => page.items.slice(0, RUNS_PAGE_SIZE).map((run) => [run.id, run] as const))
    )
    // The endpoint appends a focused older run beyond the first page's limit.
    for (const run of pages[0]?.items.slice(RUNS_PAGE_SIZE) ?? []) {
      if (!ordered.has(run.id)) ordered.set(run.id, run)
    }
    return [...ordered.values()]
  }, [data, pageCount])
  const total = data?.[0]?.total ?? 0
  return {
    runs,
    total,
    error,
    isLoading: isValidating && (!data || data.length < pageCount),
    refetch: mutate,
    hasMore: runs.length < total,
    loadMore: () => {
      if (error) void mutate()
      else if (!isValidating) setWindow({ scope, pages: pageCount + 1 })
    }
  }
}

/** Unread reports per task and the runs in progress, for the badges on the scheduled tasks page. */
export function useTaskRunAttention(enabled = true) {
  const { data, refetch } = useQuery('/agent-task-runs/attention', { enabled })
  useDataChange('/agent-task-runs/attention', () => {
    if (enabled) coalesceRefresh('/agent-task-runs/attention', () => void refetch())
  })
  useDataChange('/notifications', () => {
    if (enabled) coalesceRefresh('/agent-task-runs/attention', () => void refetch())
  })
  return data
}

/** A conversation's bound task, with its active run (queued or running), if any. */
export type TaskConversation = {
  task: ScheduledTaskEntity
  run?: AgentTaskRunAttention['running'][number]
}

export function isTaskRunRunning(run: TaskConversation['run']): run is { taskId: string; startedAt: string } {
  return Boolean(run?.startedAt)
}

export function isTaskRunQueued(run: TaskConversation['run']): boolean {
  return Boolean(run && !run.startedAt)
}

/** The tasks bound to each conversation, keyed by conversation id; several tasks can bind one conversation. */
export function useBoundTasks(enabled = true): ReadonlyMap<string, readonly ScheduledTaskEntity[]> {
  const { data, refetch } = useQuery('/agent-task-conversations', { enabled })
  useDataChange('/agent-task-conversations', () => {
    if (enabled) coalesceRefresh('/agent-task-conversations', () => void refetch())
  })
  return useMemo(() => {
    const bound = new Map<string, ScheduledTaskEntity[]>()
    for (const task of Array.isArray(data) ? data : []) {
      if (task.reuseSessionId) bound.set(task.reuseSessionId, [...(bound.get(task.reuseSessionId) ?? []), task])
    }
    return bound
  }, [data])
}

/** The bound tasks of each conversation with their runs in progress, keyed by conversation id. */
export function useTaskConversations(enabled = true): ReadonlyMap<string, readonly TaskConversation[]> {
  const boundTasks = useBoundTasks(enabled)
  const attention = useTaskRunAttention(enabled)
  return useMemo(() => {
    const runs = new Map<string, AgentTaskRunAttention['running'][number]>()
    for (const run of Array.isArray(attention?.running) ? attention.running : []) {
      const existing = runs.get(run.taskId)
      if (!existing || (existing.startedAt === null && run.startedAt !== null)) runs.set(run.taskId, run)
    }
    return new Map(
      [...boundTasks].map(([sessionId, tasks]) => [sessionId, tasks.map((task) => ({ task, run: runs.get(task.id) }))])
    )
  }, [attention, boundTasks])
}
