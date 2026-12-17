import { useState } from 'react'

import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

const RUNS_PAGE_SIZE = 50
/** The largest page the endpoint serves. */
const RUNS_MAX_LIMIT = 500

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
export function useTaskRunAttention() {
  const { data, refetch } = useQuery('/agent-task-runs/attention')
  useDataChange('/agent-task-runs/attention', () => void refetch())
  useDataChange('/notifications', () => void refetch())
  return data
}
