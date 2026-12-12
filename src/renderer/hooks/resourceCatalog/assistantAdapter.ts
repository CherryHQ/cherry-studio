import { useCallback } from 'react'

import { useQuery } from '@data/hooks/useDataApi'
import { ASSISTANTS_MAX_LIMIT } from '@shared/data/api/schemas/assistants'
import type { Assistant } from '@shared/data/types/assistant'

import type { ResourceAdapter, ResourceListQuery, ResourceListResult } from './types'

/**
 * Minimal list hook kept while PromptSettings resolves legacy assistant prompt bindings.
 */
function useAssistantList(query?: ResourceListQuery): ResourceListResult<Assistant> {
  const { data, isLoading, isRefreshing, error, refetch } = useQuery('/assistants', {
    enabled: query?.enabled !== false,
    query: {
      limit: query?.limit ?? ASSISTANTS_MAX_LIMIT,
      ...(query?.search ? { search: query.search } : {}),
      ...(query?.groupId ? { groupId: query.groupId } : {})
    }
  })

  const items = data?.items ?? []
  const stableRefetch = useCallback(() => refetch(), [refetch])

  return {
    data: items,
    isLoading,
    isRefreshing,
    error,
    refetch: stableRefetch
  }
}

export const assistantAdapter: ResourceAdapter<Assistant> = {
  resource: 'assistant',
  useList: useAssistantList
}
