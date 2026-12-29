import { useRef } from 'react'
import useSWR from 'swr'

import { useDataChange } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import type { AgentDelegationListItem } from '@shared/ai/agentSessionDelivery'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'

const EMPTY_DELEGATIONS: AgentDelegationListItem[] = []

export function useSessionDelegations(sessionId?: string | null) {
  const { data, isLoading, mutate } = useSWR(
    sessionId ? ['agent-session-delegations', sessionId] : null,
    () => ipcApi.request('ai.agent.delegation.list', { originSessionId: sessionId! }),
    {
      refreshInterval: (items) => (Array.isArray(items) && items.some((item) => !item.terminal) ? 1500 : 0),
      shouldRetryOnError: false
    }
  )

  const delegations = Array.isArray(data) ? data : EMPTY_DELEGATIONS
  const relevantIdsRef = useRef<Set<string>>(new Set())
  relevantIdsRef.current = new Set(sessionId ? [sessionId, ...delegations.map((item) => item.targetSessionId)] : [])

  const handleDataChange = (effects: readonly DataApiDataChangeEffect[]) => {
    if (!sessionId) return
    const relevantIds = relevantIdsRef.current
    if (effects.some((effect) => !effect.entityIds || effect.entityIds.some((id) => relevantIds.has(id)))) {
      void mutate()
    }
  }

  useDataChange('/agent-sessions', handleDataChange)
  useDataChange('/agent-sessions/:sessionId', handleDataChange)

  return {
    delegations,
    isLoading,
    mutate
  }
}
