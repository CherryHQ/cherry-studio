import { useCallback } from 'react'

import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import type { LocalRuntimeEntity } from '@shared/data/api/schemas/localRuntimes'

export function useLocalRuntimes(options?: { includeDeleted?: boolean }) {
  const includeDeleted = options?.includeDeleted
  const { data, isLoading, error, refetch } = useQuery('/local-runtimes', {
    query: includeDeleted ? { includeDeleted: true } : undefined
  })
  const handleChange = useCallback(() => {
    void refetch()
  }, [refetch])
  useDataChange('/local-runtimes', handleChange)

  const runtimes: LocalRuntimeEntity[] = data?.items ?? []
  return { runtimes, isLoading, error, refetch }
}
