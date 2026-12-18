import { useMemo, useState } from 'react'

import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import type { AgentTaskRunAttention, ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

const RUNS_PAGE_SIZE = 50
/** The largest page the endpoint serves. */
const RUNS_MAX_LIMIT = 500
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

/** Runs across tasks, or of one task, newest first; `loadMore` widens the window. */
export function useTaskRuns(options: {
  filter?: AgentTaskRunFilter
  taskId?: string
  includeRunId?: string
  enabled?: boolean
}) {
  const scope = `${options.filter ?? 'all'}:${options.taskId ?? ''}`
  const [page, setPage] = useState({ scope, limit: RUNS_PAGE_SIZE })
  // Another filter or task starts again from the first page.
  const limit = page.scope === scope ? page.limit : RUNS_PAGE_SIZE
  const { data, error, isLoading, refetch } = useQuery('/agent-task-runs', {
    query: {
      limit,
      ...(options.filter && options.filter !== 'all' ? { filter: options.filter } : {}),
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.includeRunId ? { includeRunId: options.includeRunId } : {})
    },
    enabled: options.enabled !== false,
    swrOptions: { keepPreviousData: false }
  })
  // Reading a run's notification, or opening its report conversation, clears its unread flag.
  useDataChange('/agent-task-runs', () => void refetch())
  useDataChange('/notifications', () => void refetch())
  const runs = data?.items ?? []
  return {
    runs,
    total: data?.total ?? 0,
    error,
    isLoading,
    refetch,
    hasMore: !!data && runs.length < data.total && limit < RUNS_MAX_LIMIT,
    loadMore: () => setPage({ scope, limit: Math.min(limit + RUNS_PAGE_SIZE, RUNS_MAX_LIMIT) })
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

/** A conversation's bound task, with the task's run in progress if there is one. */
export type TaskConversation = {
  task: ScheduledTaskEntity
  run?: AgentTaskRunAttention['running'][number]
}

/** Recheck the confirmed tasks before removing the session, which clears its bindings. */
export async function resolveStillBoundTasks(
  sessionId: string,
  candidates: readonly Pick<ScheduledTaskEntity, 'id' | 'agentId'>[]
): Promise<ScheduledTaskEntity[]> {
  if (!candidates.length) return []
  const candidateIds = new Set(candidates.map((task) => task.id))
  const current = await dataApiService.get('/agent-task-conversations')
  if (!Array.isArray(current)) return []
  return current.filter((task) => task.reuseSessionId === sessionId && candidateIds.has(task.id))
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
