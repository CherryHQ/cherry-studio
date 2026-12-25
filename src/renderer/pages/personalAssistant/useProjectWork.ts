import { useEffect, useState } from 'react'

import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'

import type { WorkContinuationSearch } from './projectRouteSearch'

export function useProjectWork(workspaceId: string | undefined, workRef: string | undefined) {
  const enabled = workspaceId !== undefined && workRef !== undefined
  const [checked, setChecked] = useState<{ workspaceId: string; workRef: string }>()
  const { data, error, isLoading, isRefreshing, mutate } = useQuery('/pa/works/:id', {
    enabled,
    params: { id: workRef ?? '' },
    query: { workspaceId },
    swrOptions: {
      revalidateOnMount: false,
      keepPreviousData: false,
      onSuccess: () => {
        if (enabled) setChecked({ workspaceId, workRef })
      }
    }
  })
  useEffect(() => {
    if (enabled) void mutate()
  }, [enabled, mutate, workspaceId, workRef])
  useDataChange(enabled ? ['/pa/works', '/pa/works/:id'] : [], () => void mutate())
  const checkedScope = enabled && checked?.workspaceId === workspaceId && checked?.workRef === workRef
  const waiting = enabled && !error && (isLoading || isRefreshing || !checkedScope)
  const checkedWork =
    !error && checkedScope && data?.workspaceId === workspaceId && data?.workRef === workRef ? data : undefined
  return {
    work: waiting ? undefined : checkedWork,
    checkedWork,
    waiting
  }
}

export function useWorkContinuation(continuation: WorkContinuationSearch | undefined, coordinatorWorkspaceId?: string) {
  const { checkedWork, waiting } = useProjectWork(continuation?.workWorkspaceId, continuation?.continueWorkRef)
  const selected =
    checkedWork?.continuation &&
    checkedWork.continuation.coordinatorWorkspaceId === coordinatorWorkspaceId &&
    checkedWork.revision === continuation?.expectedRevision &&
    checkedWork.blocker !== 'unavailable'
      ? checkedWork
      : undefined
  return {
    selected: waiting ? undefined : selected,
    waiting,
    ready: !continuation || !!selected,
    unavailable: !!continuation && !waiting && !selected
  }
}
